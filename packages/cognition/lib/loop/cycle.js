// S3 最小循环：perceive → recall → appraise → decide → act → outcome → learn。
import { readEvolved } from '../self/persona-evolve.js';
// decide 可注入（测试/以后接模型）；默认只对认证用户的消息做确定性回执。
// act 不发送，只把意图交出去；tool-result 带 correlationId 回来才算闭环。

import { randomUUID } from 'node:crypto';
import { recallMemories, emptyRecall, cuesFromRecall } from '../memory/recall.js';
import { recallForIntent } from '../memory/recall-router.js';
import { queryHistory } from '../memory/history-query.js';
import { recallP4 } from '../memory/recall-p4.js';
import { addMemory, upsertObservationSource } from '../memory/write.js';
import { encodeEvent } from '../memory/encode.js';
import { appendEpisode, collectOpenLoops, recentEpisodes } from '../memory/episodes.js';
import { INTENT_TYPES } from '../ports/contract.js';
import { applyCareOutcome, careAllowed, topicOverlap, CARE_WINDOW_MS } from '../self/learning.js';
import { fastHabit, habitKey, recordHabitOutcome } from '../self/habits.js';
import { decayDrives, driveSummary, observeEvent, observeOutcome, topicsFromText } from '../self/drives.js';
import { settle } from '../self/mood.js';
import { careEvent, feedbackEvent, resultEvent, sendEvent, timeoutEvent } from '../self/mood-events.js';
import { timeSlot } from '../decide/presence.js';
import { actionSignature, recentDuplicate, rememberAction } from '../decide/safety.js';
import { classifyDelayedFeedback, feedbackKey, textHash } from '../self/social-feedback.js';
import { activeTraits, deriveTraits } from '../self/traits.js';
import { activeSpeakHabits, speakContextsFor } from '../self/speak-habits.js';
import { appendDormantTraits } from '../state/dormant-traits.js';
import { SENT_LEDGER_MAX } from '../state/schema.js';
import { dayKey } from '../state/paths.js';
import { readOwnerLists } from '../owner/owner-lists.js';
import { buildCatalog, findTool } from '../capability/catalog.js';
import { searchCatalog } from '../capability/search.js';
import { recordUsage } from '../capability/skills.js';
import { canonicalToolName } from '../capability/tool-aliases.js';

export const LOOP_STAGES = Object.freeze([
  'perceive',
  'recall',
  'appraise',
  'decide',
  'act',
  'outcome',
  'learn'
]);

export const DEFAULT_FALLBACK_TEXT = '嗯，我在。';

// 同一轮的多条回执（talkAndDo 会回来 send + invoke 两条）在这个窗口内只续一次。
const CONTINUATION_DEDUPE_MS = 5_000;

// 她发起 invoke 之后多久没回执，算一次“不确定”（情绪事件 timeout，10 分钟）。
const INVOKE_TIMEOUT_MS = 10 * 60_000;

// 待回执行动上限：超过时明确拒绝新行动，不静默截断旧关联。
export const PENDING_LIMIT = 256;

// 从"这一轮为什么醒"里取检索词（B3）：reason 是她自己的话，origin 带上工具/对象。
export function wakeQueryOf(event) {
  const payload = event?.payload ?? {};
  // 2026-12-01：区分"字段不存在（旧事件兼容）"与"明确没有线索（跳过检索）"。
  if (Object.prototype.hasOwnProperty.call(payload, 'recallCue')) {
    const cue = typeof payload.recallCue === 'string' ? payload.recallCue.trim() : '';
    return cue.slice(0, 200);
  }
  const parts = [];
  const reason = typeof payload.reason === 'string' ? payload.reason.trim() : '';
  if (reason) parts.push(reason);
  const origin = payload.origin;
  if (origin && typeof origin === 'object') {
    if (typeof origin.tool === 'string' && origin.tool) parts.push(origin.tool);
    if (typeof origin.target === 'string' && origin.target) parts.push(origin.target);
  }
  return parts.join(' ').trim().slice(0, 200);
}

export function queryOf(event, memories = [], now = event?.at) {
  if (event?.type === 'owner-message' || event?.type === 'owner-feedback') {
    const text = event?.payload?.text;
    if (typeof text === 'string') return text.slice(0, 300);
  }
  // 到点追问时也必须带上那条记忆，否则模型只能空手开口。
  if (event?.type === 'tick') {
    const due = findDueMemory(memories, now);
    if (due) return `${due.title ?? ''} ${due.content ?? ''}`.trim().slice(0, 200);
    // 不是到期旧事（工具结果续接 / 内在触发 / 她自己开的回合）：用"为什么醒"当检索词。
    return wakeQueryOf(event);
  }
  if (event?.type === 'self-turn') return wakeQueryOf(event);
  return '';
}

// 检索词的来源：用来回答"这次为什么没召回"——是没给词，还是给了但没命中。
//   B3 之后动作回合也有词了：到期旧事记 due，"为什么醒"记 wake-reason。
export function querySourceOf(event, memories = [], now = event?.at) {
  const type = event?.type;
  if (type === 'owner-message' || type === 'owner-feedback') {
    const text = event?.payload?.text;
    return typeof text === 'string' && text.trim() ? 'owner-text' : 'none';
  }
  if (type === 'tick') {
    if (findDueMemory(memories, now)) return 'due';
    return wakeQueryOf(event) ? 'wake-reason' : 'none';
  }
  if (type === 'self-turn') return wakeQueryOf(event) ? 'wake-reason' : 'none';
  return 'none';
}

// 到点、未被追问、未被替代的最早一条；tick 的召回、默认策略和习惯都用它。
export function findDueMemory(memories, now = Date.now()) {
  if (!Array.isArray(memories)) return null;
  return (
    memories
      .filter(
        row =>
          row &&
          !row.archivedAt &&
          !row.supersededBy &&
          !row.followUpAskedAt &&
          typeof row.followUpAt === 'number' &&
          row.followUpAt <= now
      )
      .sort((a, b) => a.followUpAt - b.followUpAt)[0] ?? null
  );
}

/** 空返回的原因码：优选用 payload.result.reason（例如 ASR_MODEL_MISSING）。 */
function emptyResultCode(payload, intent, observations) {
  if (intent?.type !== 'invoke' || observations > 0) return null;
  const result = payload?.result && typeof payload.result === 'object' ? payload.result : null;
  const code = result?.reason ?? payload?.reason ?? null;
  return typeof code === 'string' && code.trim() ? code.trim().slice(0, 40) : null;
}

/** 空返回的原因说明：优先用人话 message，其次原因码。 */
function emptyResultMessage(payload) {
  const result = payload?.result && typeof payload.result === 'object' ? payload.result : null;
  const message = result?.message ?? payload?.message ?? null;
  if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 120);
  const code = result?.reason ?? payload?.reason ?? null;
  return typeof code === 'string' && code.trim() ? code.trim().slice(0, 40) : '没有返回内容';
}

/**
 * 找最近一次"已发出"的 send 行动，供延迟社交反馈挂证据。
 *
 * 2026-11-30（P1）之后发送不再写长期记忆，所以首选运行态 `sentLedger`；
 * 迁移期或旧状态里还留着 action 记忆，作为回退分支保留，保证跨版本行为连续。
 *
 * @returns {{actionId:string, topics:string[], at:number, fromLedger:boolean}|null}
 */
export function latestSendAction(memory, cutoff = 0) {
  const ledger = (Array.isArray(memory?.sentLedger) ? memory.sentLedger : [])
    .filter(row => row && typeof row.actionId === 'string' && Number(row.at) >= cutoff)
    .sort((a, b) => Number(b.at) - Number(a.at));
  if (ledger.length > 0) {
    const row = ledger[0];
    return {
      actionId: row.actionId,
      topics: Array.isArray(row.topics) ? row.topics : [],
      at: Number(row.at),
      fromLedger: true
    };
  }
  const legacy = (Array.isArray(memory?.memories) ? memory.memories : [])
    .filter(
      row =>
        row?.kind === 'action' &&
        row?.source?.intentType === 'send' &&
        typeof row?.source?.actionId === 'string' &&
        Number(row.occurredAt) >= cutoff
    )
    .sort((a, b) => Number(b.occurredAt) - Number(a.occurredAt));
  if (legacy.length === 0) return null;
  const row = legacy[0];
  return {
    actionId: row.source.actionId,
    topics: Array.isArray(row.source.topics) ? row.source.topics : [],
    at: Number(row.occurredAt),
    fromLedger: false
  };
}

export function followUpText(due) {
  const tag = (due?.tags ?? []).find(item => item !== '日程');
  return tag ? `${tag}的事，后来怎么样了？` : `上次说的${due?.title ?? '那件事'}，后来怎么样了？`;
}

// 内核只发出自己能说清楚的意图；不自洽的意图在 act 前就被挡住，不交给总线。
export const FEEDBACK_TYPES = Object.freeze([
  'execution-success',
  'read',
  'reply',
  'explicit-positive',
  'explicit-negative',
  'unknown'
]);

// R7：反馈只认证据。工具回执里的 ok 只证明执行成功；已读/回复也不等于认可。
function feedbackOf(payload, ok) {
  const declared = typeof payload?.feedback === 'string'
    ? payload.feedback
    : payload?.feedback?.type ?? payload?.feedbackType ?? null;
  if (FEEDBACK_TYPES.includes(declared)) return declared;
  if (!ok) return 'unknown';
  if (payload?.read === true || payload?.readAt != null) return 'read';
  if (payload?.reply === true || payload?.replied === true) return 'reply';
  if (payload?.sentiment === 'positive' || payload?.rating === 'positive') return 'explicit-positive';
  if (payload?.sentiment === 'negative' || payload?.rating === 'negative') return 'explicit-negative';
  return 'execution-success';
}

/**
 * 从一次决定里取出模型真正引用过的记忆 id。
 *
 * 决定的形状有两种：单个 intent，或 intents 数组（talkAndDo）。send/invoke/self-turn/wake
 * 都把 memoryIds 放在 intent 上同一层，所以只认这一处；去重后保持顺序。
 */
export function citedMemoryIds(decision) {
  const list = [];
  const push = value => {
    if (!Array.isArray(value)) return;
    for (const id of value) {
      const text = typeof id === 'string' ? id.trim() : '';
      if (text && !list.includes(text)) list.push(text);
    }
  };
  push(decision?.intent?.memoryIds);
  for (const intent of Array.isArray(decision?.intents) ? decision.intents : []) {
    push(intent?.memoryIds);
  }
  return list;
}

function intentProblem(intent, event) {  if (!INTENT_TYPES.includes(intent?.type)) return 'intent-type-unknown';
  if (intent.type === 'send') {
    if (typeof intent.text !== 'string' || intent.text.trim() === '') return 'send-text-empty';
    if (intent.replyTo != null && typeof intent.replyTo !== 'string') return 'send-reply-to-invalid';
  }
  if (intent.type === 'wake') {
    if (!Number.isFinite(intent.wakeAt) || intent.wakeAt <= event.at) return 'wake-time-not-future';
  }
  if (intent.type === 'invoke') {
    if (typeof intent.tool !== 'string' || intent.tool === '') return 'invoke-tool-missing';
    if (!intent.args || typeof intent.args !== 'object' || Array.isArray(intent.args)) {
      return 'invoke-args-invalid';
    }
  }
  return null;
}

// 她约了"过一会儿再想这件事"：把理由写成一条带 followUpAt 的计划记忆。
// wake 到点触发 tick 时，findDue 会把它当成"到期旧事"交回给她；
// 处理过后由 followUpAskedAt 标记，不会反复触发。
// 同一件事还没办完，她又排了一次 → 更新那条，而不是再开一条。
// 判"同一件"用正文的二字组相似度（自然语言下最稳的近似判据）。
const PLAN_DEDUPE_SIMILARITY = 0.5;
const planBigrams = value => {
  const t = String(value ?? '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '');
  const set = new Set();
  for (let i = 0; i + 1 < t.length; i += 1) set.add(t.slice(i, i + 2));
  return set;
};
const planSimilarity = (a, b) => {
  const ga = planBigrams(a);
  const gb = planBigrams(b);
  if (ga.size === 0 || gb.size === 0) return 0;
  let both = 0;
  for (const g of ga) if (gb.has(g)) both += 1;
  return both / (ga.size + gb.size - both);
};

/** 有同类未完成的计划就更新它；返回被更新的行，没有则返回 null。 */
export function upsertSelfPlan(memory, plan, { now = Date.now() } = {}) {
  if (!plan) return null;
  const reason = String(plan.content ?? '');
  const rows = Array.isArray(memory?.memories) ? memory.memories : [];
  let best = null;
  let bestScore = 0;
  for (const row of rows) {
    if (!row || row.archivedAt || row.supersededBy) continue;
    if (row?.source?.selfPlan !== true) continue;
    if (row.followUpAskedAt) continue;
    const score = planSimilarity(reason, row.content);
    if (score > bestScore) { bestScore = score; best = row; }
  }
  if (!best || bestScore < PLAN_DEDUPE_SIMILARITY) return null;
  best.content = reason.slice(0, 500);
  best.title = plan.title;
  best.followUpAt = plan.followUpAt;
  best.updatedAt = new Date(now).toISOString();
  best.planMergedCount = Number(best.planMergedCount || 1) + 1;
  return { row: best, similarity: Number(bestScore.toFixed(2)), count: best.planMergedCount };
}

export function planMemoryInput(intent, event) {
  if (!intent || intent.type !== 'wake') return null;
  if (!Number.isFinite(intent.wakeAt)) return null;
  const reason = String(intent.reason ?? '').trim();
  const title = reason === '' ? '想做的事' : reason.slice(0, 60);
  return {
    kind: 'fact',
    layer: 'episodic',
    title: `计划：${title}`,
    content: (reason === '' ? '（没有写理由）' : reason).slice(0, 500),
    tags: ['计划', '自己约的'],
    importance: 3,
    source: { level: 'self-plan', selfPlan: true, eventId: event?.id ?? null },
    followUpAt: intent.wakeAt,
    occurredAt: intent.at
  };
}

function resultSummary(payload) {
  if (payload?.error) return `失败：${String(payload.error.message ?? payload.error.code ?? 'unknown').slice(0, 160)}`;
  const value = payload?.result;
  if (value === undefined) return '已执行';
  // 只留人话：整份 JSON 会把结果台账冲成调试垃圾（历史 action 记忆里就有这个噪声）。
  if (value && typeof value === 'object') {
    if (value.ok === false) {
      const reason = value.error?.message ?? value.reason ?? value.error?.code ?? '未说明原因';
      return `失败：${String(reason).slice(0, 160)}`;
    }
    if (Array.isArray(value.items)) return `返回 ${value.items.length} 条`;
    if (value.ok === true) {
      if (typeof value.count === 'number') return `完成（${value.count} 条）`;
      if (typeof value.author === 'string' || typeof value.title === 'string') return '已取回内容';
      return '已完成';
    }
  }
  if (typeof value === 'string') return value.slice(0, 120);
  return '已执行';
}

// P2：动作记忆的写法——写人话，不写工具回执和技术原因码。
//   title   ：一眼看出"用了什么工具、成没成"
//   content ：一句人话；连续失败时带次数
function actionMemoryWording({ intent, toolName, ok, observations, reasonCode, payload, mergeTarget, count = 1, ownerLabel = '用户' }) {
  const type = intent?.type ?? 'invoke';
  const owner = String(ownerLabel ?? '').trim() || '用户';
  const times = count > 1 ? ` ${count} 次` : '';
  if (type === 'send') {
    return {
      title: '发送消息',
      content: `我对${owner}说：${String(intent?.text ?? '').slice(0, 500)}\n发送结果：${resultSummary(payload)}`
    };
  }
  if (type === 'wake') {
    const at = Number(payload?.result?.at);
    const when = Number.isFinite(at) ? new Date(at).toLocaleTimeString('zh-CN', { hour12: false }).slice(0, 5) : '稍后';
    return { title: '安排提醒', content: `我给自己排了个提醒：${when} 再看看` };
  }
  const label = toolName ?? '一个工具';

  // 有明确"做了什么"的工具，写一句人话，而不是"拿到了 N 条内容"。
  const result = payload?.result && typeof payload.result === 'object' ? payload.result : null;
  if (type === 'invoke' && ok && result) {
    if (toolName === 'diary.write') {
      const day = String(result.day ?? '');
      const id = String(result.id ?? '');
      return { title: '写日记', content: `我把日记写进去了${day ? `（${day}` : '（'}日记编号 ${id || '未知'}）`.replace('（日记', '（日记') };
    }
    if (toolName === 'diary.read') {
      return { title: '读日记', content: `我翻了自己写的日记${result.id ? `（${result.id}）` : ''}` };
    }
    if (toolName === 'diary.list') {
      const n = Array.isArray(result) ? result.length : null;
      return { title: '看日记列表', content: `我看了看自己写过哪些日记${n !== null ? `（${n} 篇）` : ''}` };
    }
    if (toolName === 'alarm.set' && result.alarm) {
      return { title: '设闹钟', content: `我设了个闹钟：${result.alarm.time ?? ''} ${result.alarm.label ?? ''}`.trim() };
    }
    if (toolName === 'alarm.remove') {
      return { title: '删闹钟', content: '我删掉了一个闹钟' };
    }
  }
  if (!ok) {
    return {
      title: `${label} 失败`,
      content: `我用 ${label} 失败了${times ? `${times}` : ''}：${emptyResultMessage(payload)}${mergeTarget ? `（${mergeTarget}）` : ''}`
    };
  }
  if (observations === 0) {
    const reason = reasonCode ? emptyResultMessage(payload) : '没有带回内容';
    return {
      title: `${label} 没有反应`,
      content: `我用 ${label} 试了${times ? `${times}` : ''}，没有反应：${reason}${mergeTarget ? `（${mergeTarget}）` : ''}`
    };
  }
  return {
    title: `用 ${label} 做事`,
    content: `我用 ${label} 拿到了 ${observations} 条内容${mergeTarget ? `（${mergeTarget}）` : ''}`
  };
}

// 出站台账：她说了什么、调了什么工具，各记一行，带精确时刻。
async function recordSpeechOut(store, event, intent, clock = () => Date.now()) {
  const text = String(intent?.text ?? '').trim();
  if (!text || typeof store?.appendExperience !== 'function') return;
  await store.appendExperience({
    id: `speech-${intent?.intentId ?? `${event?.id ?? 'e'}-${randomUUID()}`}`,
    type: 'speech-out',
    direction: 'out',
    at: Number.isFinite(intent?.at) ? intent.at : clock(),
    actor: { kind: 'self' },
    payload: { text: text.slice(0, 2000), replyTo: intent?.replyTo ?? null, correlationId: intent?.correlationId ?? null }
  });
}

async function recordToolCall(store, event, intent, clock = () => Date.now()) {
  if (typeof store?.appendExperience !== 'function') return;
  await store.appendExperience({
    id: `tool-call-${intent?.intentId ?? `${event?.id ?? 'e'}-${randomUUID()}`}`,
    type: 'tool-call',
    direction: 'out',
    at: Number.isFinite(intent?.at) ? intent.at : clock(),
    actor: { kind: 'self' },
    payload: {
      tool: String(intent?.tool ?? intent?.name ?? ''),
      args: intent?.args ?? null,
      correlationId: intent?.correlationId ?? null
    }
  });
}

async function recordSpeechBlocked(store, event, reason, clock = () => Date.now()) {
  if (typeof store?.appendExperience !== 'function') return;
  const at = clock();
  await store.appendExperience({
    id: `speech-blocked-${event?.id ?? 'e'}-${at}`,
    type: 'speech-blocked',
    direction: 'out',
    at,
    actor: { kind: 'self' },
    payload: { reason: String(reason ?? '').slice(0, 200), forEventId: event?.id ?? null }
  });
}

// invoke 成功的回执是一条“观察”，不是“行动记录”：行动已在活动流水里。
function observationItems(payload) {
  const result = payload?.result;
  const unwrapped =
    result && typeof result === 'object' && !Array.isArray(result) && result.result && typeof result.result === 'object'
      ? result.result
      : result;
  const source = payload?.items ? { items: payload.items } : unwrapped;
  if (!source) return [];
  if (Array.isArray(source)) return source.slice(0, 5);
  if (Array.isArray(source.items)) return source.items.slice(0, 5);
  return [source];
}

function observationItemsPresent(payload) {
  const result = payload?.result;
  let value = result;
  if (typeof result === 'string') {
    try { value = JSON.parse(result); } catch { return false; }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (value.ok === false) return false;
    if (value.result && typeof value.result === 'object' && value.result.ok === false) return false;
  }
  const items = observationItems(payload);
  return items.some(item => item && (item.title || item.excerpt || item.desc));
}

function observationInput(payload, event, correlationId, intent = null) {
  const items = observationItems(payload);
  const first = items[0] ?? {};
  const title = String(first.title ?? payload?.title ?? '一次浏览').slice(0, 80);
  // 单条结果（字幕、视频详情）给足正文；多条的列表（搜索结果/热门）每条留短摘要。
  const perItem = items.length === 1 ? 800 : 120;
  const body = items
    .map(item => `${String(item.title ?? '').slice(0, 80)}：${String(item.excerpt ?? item.desc ?? '').slice(0, perItem)}`)
    .join('\n')
    .slice(0, 1200);
  const tags = [...new Set(items.flatMap(item => (Array.isArray(item.tags) ? item.tags : [])))]
    .filter(tag => typeof tag === 'string')
    .slice(0, 4);
  return {
    kind: 'observation',
    layer: 'episodic',
    title,
    content: body === '' ? '（没有描述，只有标题）' : body,
    tags: [...tags, '视频'],
    importance: 3,
    source: {
      level: 'observation',
      channel: 'tool',
      messageId: correlationId,
      correlationId,
      ...observationSourceMeta(payload, intent, event.at)
    },
    occurredAt: event.at
  };
}

// 观察的来源键与阅读进度：只有"针对同一个 bvid 的读取"才合并。
// discover（搜索列表）不参与合并——搜到的列表不是"看过某个东西"。
const OBSERVATION_MERGE_TOOLS = /bili\.(audience|watch)$/;
export function observationSourceMeta(payload, intent = null, atMs = 0) {
  const tool = String(intent?.tool ?? payload?.tool ?? '');
  const args = intent?.args && typeof intent.args === 'object' ? intent.args : {};
  const bvid = String(args.bvid ?? '').match(/BV[0-9A-Za-z]{10}/)?.[0] ?? '';
  const result = payload?.result && typeof payload.result === 'object' ? payload.result : {};
  const nextFrom = Number(result?.nextFrom);
  const meta = {};
  if (tool) meta.tool = tool;
  if (!OBSERVATION_MERGE_TOOLS.test(tool) || !bvid) return meta;
  meta.key = `bvid:${bvid}`;
  const from = Number.isFinite(Number(args.from)) ? Number(args.from) : 0;
  // "看完没"按工具各自返回的语义取：字幕看 truncated，watch 看 done（窗口读到片尾）。
  const done = tool.endsWith('.subtitles')
    ? result?.truncated === false
    : (tool.endsWith('.watch') ? result?.done === true : true);
  meta.progress = {
    tool,
    from,
    ...(Number.isFinite(nextFrom) ? { to: nextFrom, nextFrom } : {}),
    done,
    lastAt: Number(atMs) || 0
  };
  return meta;
}

// 已提交的长期理解：只作决策背景，不进入事实层。
function recentInsights(memory, { limit = 3 } = {}) {
  const rows = Array.isArray(memory?.memories) ? memory.memories : [];
  return rows
    .filter(row => row && row.kind === 'insight' && row.status !== 'staged' && !row.archivedAt && !row.supersededBy)
    .sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0))
    .slice(0, limit)
    .map(row => ({ id: row.id, title: row.title, content: row.content }));
}

// 日记固定块（2026-11-29）：给"今天"和"昨天"的日记正文，各自全篇（每天上限 2000 字）。
// 与写日记那一轮的 diaryMaterial 不重复：那一轮会跳过这里。
// 日记不是事实来源，只能当她自己的"自述背景"，不能反过来当证据。
export const DIARY_FIXED_MAX_PER_DAY = 2000;
export async function recentDiary(store, { now = Date.now(), maxCharsPerDay = DIARY_FIXED_MAX_PER_DAY } = {}) {
  if (!store?.listDiaries || !store?.readDiary) return [];
  const today = dayKey(now);
  const yesterday = dayKey(now - 86_400_000);
  try {
    const pendingDay = store.memory?.journal?.pending?.day ?? null;
    const rows = (await store.listDiaries()).filter(row => row && !row.archived && row.day !== pendingDay);
    const picked = [];
    for (const target of [today, yesterday]) {
      const sameDay = rows
        .filter(row => (row.day ?? row.date) === target)
        .sort((a, b) => toMs(a.updatedAt) - toMs(b.updatedAt));
      if (sameDay.length === 0) continue;
      const parts = [];
      let chars = 0;
      const ids = [];
      for (const row of sameDay) {
        let body = null;
        try { body = await store.readDiary(row.id); } catch { body = null; }
        if (typeof body !== 'string' || !body.trim()) continue;
        if (chars >= maxCharsPerDay) break;
        const room = maxCharsPerDay - chars;
        const slice = body.slice(0, room);
        parts.push(slice);
        chars += slice.length;
        ids.push(row.id);
      }
      if (parts.length === 0) continue;
      picked.push({
        day: target,
        label: target === today ? '今天' : '昨天',
        ids,
        idsCount: ids.length,
        chars,
        truncated: chars >= maxCharsPerDay,
        content: parts.join('\n')
      });
    }
    // 今天在前、昨天在后
    return picked;
  } catch {
    return [];
  }
}

// P3：动作回合的"手头状态"。只收集事实，不在这里决定要不要给——
// 具体给哪几块由决策层按"这一轮可用工具"过滤（做什么注入什么）。
//   alarms        现有闹钟（她能看到自己排过什么，避免重复登记）
//   diary         今天这篇日记的 id / 字数 / 最后写入时间（null = 今天还没写）
//   watching      还没看完的视频（工具 + 读到哪）
//   recentActions 最近 5 步动作（同工具同对象已合并，带尝试次数）
export async function snapshotRoundState(store, event, timeZone = '') {
  const out = {};
  const at = Number(event?.at) || Date.now();

  try {
    if (typeof store.readAlarms === 'function') {
      const state = await store.readAlarms();
      const items = Array.isArray(state?.items) ? state.items : [];
      if (items.length > 0) {
        out.alarms = items.slice(0, 10).map(item => ({ time: String(item.time ?? ''), label: String(item.label ?? '') }));
        out.alarmCount = items.length;
      }
    }
  } catch { /* 读不到闹钟不影响决策 */ }

  try {
    if (typeof store.listDiaries === 'function') {
      const today = dayKey(at);
      const rows = (await store.listDiaries()).filter(row => row && !row.archived);
      const row = rows.find(item => item.day === today) ?? null;
      if (row) {
        const body = typeof store.readDiary === 'function' ? await store.readDiary(row.id) : null;
        out.diary = { id: row.id, chars: typeof body === 'string' ? body.length : null, at: Number(row.updatedAt) || null };
      } else {
        out.diary = null;
      }
    }
  } catch { /* 日记状态读不到不影响决策 */ }

  try {
    const observations = (store.memory?.memories ?? [])
      .filter(row => row?.source?.level === 'observation' && row?.progress && row.progress.done !== true)
      .sort((a, b) => (Number(b.progress?.lastAt) || 0) - (Number(a.progress?.lastAt) || 0));
    const watching = observations[0];
    if (watching) {
      out.watching = {
        title: String(watching.title ?? '').slice(0, 40),
        tool: String(watching.progress?.tool ?? ''),
        nextFrom: Number.isFinite(Number(watching.progress?.nextFrom)) ? Number(watching.progress.nextFrom) : null
      };
    }
  } catch { /* 观看进度读不到不影响决策 */ }

  try {
    const acts = (store.memory?.memories ?? [])
      .filter(row => row?.source?.level === 'action-result')
      .sort((a, b) => (Number(b.occurredAt) || 0) - (Number(a.occurredAt) || 0));
    const seen = new Set();
    const picked = [];
    for (const row of acts) {
      const key = [row.source?.tool ?? '', row.source?.target ?? '', row.source?.ok === true ? 'ok' : 'fail', row.source?.reasonCode ?? ''].join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      picked.push({
        tool: row.source?.tool ?? null,
        target: row.source?.target ?? null,
        ok: row.source?.ok === true,
        count: Number(row.source?.repeatCount) || 1,
        at: Number(row.occurredAt) || null
      });
      if (picked.length >= 5) break;
    }
    if (picked.length > 0) out.recentActions = picked;
  } catch { /* 动作流水读不到不影响决策 */ }

  return out;
}

// P3：写日记那一轮的素材。只在她"真的要写日记"时才有值：
//   a) 这一轮是被"写日记"的闹钟叫醒的；或
//   b) 她刚调过 diary.write（同一轮继续接着写）。
// 素材窗口是"上一篇日记写入时间 → 现在"，严格连续，不设条数上限；
// 另外附前两篇日记全文、按衰减召回的相关记忆（字符阀 3000）、今天是否写过。
export const DIARY_MATERIAL_RECALL_CHARS = 3000;
const toMs = value => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const parsed = Date.parse(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : 0;
};

export async function snapshotDiaryMaterial(store, event, { now = Date.now(), timeZone = '' } = {}) {
  // 触发判定
  const reason = String(event?.payload?.reason ?? '');
  const alarmHit = reason.includes('日记');
  const memory = store?.memory ?? {};
  const recentWrite = (memory.memories ?? []).some(row =>
    row?.source?.level === 'action-result'
    && row?.source?.tool === 'diary.write'
    && Number(row?.occurredAt ?? 0) >= now - 15 * 60_000
  );
  if (!alarmHit && !recentWrite) return null;

  const today = dayKey(now);
  let diaries = [];
  try {
    diaries = (await store.listDiaries()).filter(row => row && !row.archived);
  } catch { diaries = []; }

  // 窗口起点：**昨天写的最后一篇日记**的写入时间（不是"最近一篇"）。
  // 为什么：如果今天早上已经写过一篇，从"最近一篇"起算就会把今天早上的事漏掉；
  // 而你要的是"昨天最后一篇 → 现在"的连续区间，允许包含今天已写过的内容。
  const DAY_MS_LOCAL = 86_400_000;
  const yesterdayKey = dayKey(now - DAY_MS_LOCAL);
  const beforeToday = diaries.filter(row => String(row.day ?? '') < today);
  const pastTimes = beforeToday.map(row => toMs(row.updatedAt)).filter(Boolean);
  const lastAt = pastTimes.length > 0 ? Math.max(...pastTimes) : now - 2 * DAY_MS_LOCAL;
  const from = Math.min(lastAt, now);

  // 今天的日记状态
  const todayRow = diaries.find(row => row.day === today) ?? null;
  let todayWritten = null;
  if (todayRow) {
    let chars = null;
    try {
      const body = await store.readDiary(todayRow.id);
      chars = typeof body === 'string' ? body.length : null;
    } catch { chars = null; }
    todayWritten = { id: todayRow.id, chars, at: toMs(todayRow.updatedAt) || null };
  }

  // 前两天日记：昨天和前天，各有几篇就给几篇，**全文注入、不卡字符上限**（不是"最近两篇"）
  const dayBeforeKey = dayKey(now - 2 * DAY_MS_LOCAL);
  const prevRows = diaries
    .filter(row => row.day === yesterdayKey || row.day === dayBeforeKey)
    .sort((a, b) => toMs(b.updatedAt) - toMs(a.updatedAt));
  const previousDiaries = [];
  for (const row of prevRows) {
    try {
      const body = await store.readDiary(row.id);
      if (typeof body === 'string' && body.trim()) {
        previousDiaries.push({ id: row.id, day: row.day, text: body });
      }
    } catch { /* 读不到就跳过 */ }
  }

  // 窗口内的记录：对话 / 她说的话 / 沉默 / 工具动作 / 经历卡 / 新记忆
  const records = [];
  const push = (at, kind, text) => {
    const value = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!value) return;
    records.push({ at: Number(at) || 0, kind, text: value.slice(0, 160) });
  };
  for (const row of memory.episodes ?? []) {
    if ((Number(row?.at) || 0) < from) continue;
    if (row.kind === 'turn') push(row.at, '对话', `${row.userText || '（她主动开口）'} / ${row.selfText || '（没有回复）'}`);
    else if (row.kind === 'decision') push(row.at, '沉默', row.content || row.title);
  }
  for (const row of memory.memories ?? []) {
    const at = Number(row?.occurredAt) || 0;
    if (at < from) continue;
    if (row.source?.level === 'action-result') {
      if (row.source?.tool === 'diary.write') continue;
      push(at, '动作', row.content || row.title);
    } else if (row.source?.level === 'silence') {
      push(at, '沉默', row.content || row.title);
    } else if (row.kind === 'fact' && row.layer !== 'preference') {
      push(at, '记事', `${row.title}：${String(row.content ?? '').slice(0, 100)}`);
    }
  }
  records.sort((a, b) => a.at - b.at);

  // 衰减召回：用窗口里的话题当检索词；字符阀 3000，超出的只报"还有 N 条"。
  // 写日记过程中她可以反复用 history.query 继续翻（不重新注入、不重跑本流程）。
  const query = records.map(item => item.text).join(' ').slice(0, 400);
  let recallItems = [];
  let recallRemaining = 0;
  if (query) {
    try {
      const got = recallMemories(memory, { query, now, limit: 12 });
      const items = Array.isArray(got?.items) ? got.items : [];
      let used = 0;
      for (const item of items) {
        const line = `${item.title ?? ''}：${String(item.excerpt ?? item.content ?? '').slice(0, 200)}`;
        if (used + line.length > DIARY_MATERIAL_RECALL_CHARS && recallItems.length > 0) {
          recallRemaining += 1;
          continue;
        }
        used += line.length;
        recallItems.push({ id: item.id, line });
      }
    } catch { recallItems = []; }
  }

  return {
    from,
    to: now,
    todayWritten,
    previousDiaries,
    records: records.slice(0, 400),
    recordsTotal: records.length,
    recall: recallItems,
    recallRemaining,
    // 给她的提示：被接掉的往事可以自己继续查，不用重新走一遍写日记流程。
    recallHint: recallRemaining > 0
      ? `另有 ${recallRemaining} 条相关往事没展开，写的过程中可以调 history.query 继续查`
      : null,
    chars: records.reduce((sum, item) => sum + item.text.length + 20, 0)
  };
}

// P3：动作回合的"联想召回"——用她手头的事、正在看的东西、最近一次动作当检索词，
// 跟主召回分开算，预算 1000 字符；其中挑一条相关度最低的标 weak，给她一点发散空间。
export const ASSOCIATE_RECALL_CHARS = 1000;
export async function associateRecall(store, event, recall, { now = Date.now() } = {}) {
  if (!event || (event.type !== 'tick' && event.type !== 'self-turn')) return null;
  const memories = store?.memory?.memories ?? [];
  const parts = [];

  try {
    for (const loop of collectOpenLoops(store.memory, { now, limit: 3 })) {
      const value = String(loop.content || loop.title || '').trim();
      if (value) parts.push(value);
    }
  } catch { /* 读不到计划不影响 */ }

  try {
    const watching = memories
      .filter(row => row?.source?.level === 'observation' && row?.progress && row.progress.done !== true)
      .sort((a, b) => (Number(b.progress?.lastAt) || 0) - (Number(a.progress?.lastAt) || 0))[0];
    if (watching?.title) parts.push(String(watching.title));
  } catch { /* 读不到观看进度不影响 */ }

  try {
    const lastAct = memories
      .filter(row => row?.source?.level === 'action-result')
      .sort((a, b) => (Number(b.occurredAt) || 0) - (Number(a.occurredAt) || 0))[0];
    if (lastAct?.content) parts.push(String(lastAct.content));
  } catch { /* 读不到动作流水不影响 */ }

  // 日记固定块也参与联想：她昨天/今天写过的东西，能牵出相关的往事。
  try {
    const diaries = await (typeof store.listDiaries === 'function' ? store.listDiaries() : Promise.resolve([]));
    const today = dayKey(now);
    const yesterday = dayKey(now - 86_400_000);
    const recent = (Array.isArray(diaries) ? diaries : [])
      .filter(row => row && !row.archived && (row.day === today || row.day === yesterday))
      .sort((a, b) => toMs(b.updatedAt) - toMs(a.updatedAt))
      .slice(0, 2);
    for (const row of recent) {
      try {
        const body = await store.readDiary(row.id);
        if (typeof body === 'string' && body.trim()) parts.push(body.slice(0, 120));
      } catch { /* 读不到日记不影响 */ }
    }
  } catch { /* 没有日记不影响联想 */ }

  const query = parts.join(' ').trim().slice(0, 240);
  if (!query) return null;

  let got = null;
  try {
    got = recallMemories(memories, query, { now, drives: store.behavior });
  } catch { return null; }
  const seen = new Set((Array.isArray(recall?.items) ? recall.items : []).map(item => item.id));
  const items = [];
  let used = 0;
  for (const item of Array.isArray(got?.items) ? got.items : []) {
    if (!item || seen.has(item.id)) continue;
    const line = `${String(item.title ?? '')}：${String(item.excerpt ?? item.content ?? '').slice(0, 120)}`;
    if (items.length > 0 && used + line.length > ASSOCIATE_RECALL_CHARS) break;
    used += line.length;
    items.push({ id: item.id, line, score: Number(item.score) || 0 });
  }
  if (items.length === 0) return null;

  // 最弱的那条当"探索项"：只在条数够时标，避免把唯一一条说成"只是沾边"。
  let weakId = null;
  if (items.length >= 3) {
    weakId = items.slice().sort((a, b) => a.score - b.score)[0].id;
  }
  return {
    query,
    chars: used,
    items: items.map(item => ({ text: item.line, weak: item.id === weakId }))
  };
}

// 把一次“用户消息 → 我的回复 → 回执”压成一张经历卡；experience 仍是原文真源。
function turnEpisodeOf(entry, event, payload) {
  if (entry.intent.type !== 'send') return null;
  return {
    id: `ep-${entry.event.id}`,
    kind: 'turn',
    at: entry.event.at,
    startedAt: entry.event.at,
    endedAt: event.at,
    userText: entry.event.type === 'owner-message' ? String(entry.event.payload?.text ?? '') : '',
    selfText: String(entry.intent.text ?? ''),
    outcome: { ok: payload?.ok === true, messageId: payload?.messageId ?? null },
    eventIds: [entry.event.id, event.id]
  };
}

export function createCycle({
  store,
  clock = () => Date.now(),
  decide = defaultDecide,
  onIntent = null,
  // 内在触发用：把自触发事件压回内核队列（不经过计时器与总线）。
  enqueue = null,
  // 自触发事件没有总线 payload 时，用它补一份当前能力目录（搜索/describe/使用印象需要）。
  capabilitiesProvider = null,
  capacity = 5000,
  timeZone = '',
  fallbackText = DEFAULT_FALLBACK_TEXT,
  extractor = null,
  // 浏览提炼：把 observation 压成可召回短句（仍写同一个 memory.json）。
  distiller = null,
  reflection = null,
  journal = null,
  association = null,
  personality = false,
  recallMode = 'legacy',
  recallRouter = false,
  memoryBridge = null,
  memoryMode = 'legacy',
  proactiveOwner = null,
  focusProvider = null,
  logger = console
} = {}) {
  if (!store) throw new Error('createCycle: 缺少 store');
  const pending = new Map();
  let hydratePromise = null;
  // 连续自触发回合的计数（只用于记录，不拦截）；外部回合会重置。
  let selfChain = 0;
  // 同一轮只续一次：键是这一轮的事件 id。
  const continuationMarks = new Map();

  function hydratePending() {
    if (!hydratePromise) {
      hydratePromise = (async () => {
        const rows = Array.isArray(store.memory?.pendingActions) ? store.memory.pendingActions : [];
        for (const row of rows) {
          if (!row || typeof row.correlationId !== 'string') continue;
          if (!pending.has(row.correlationId)) pending.set(row.correlationId, row);
        }
        // 内存视图只是尾部缓存；待回执行动以 append-only 日志为准。
        if (typeof store.readPendingActions === 'function') {
          try {
            const persisted = await store.readPendingActions();
            for (const row of persisted) {
              if (!row || typeof row.correlationId !== 'string') continue;
              if (!pending.has(row.correlationId)) pending.set(row.correlationId, row);
            }
          } catch (error) {
            logger?.warn?.('[cognition] 待回执行动日志读取失败', { error: error?.message });
          }
        }
      })();
    }
    return hydratePromise;
  }

  async function run(event) {
    await hydratePending();
    // 只有新的外部回合才重置自激计数；回执属于同一串，不能清零。
    const isSelfTurn = event.type === 'self-turn' || (event.type === 'tick' && event.payload?.source === 'self');
    if (!isSelfTurn && event.type !== 'tool-result') selfChain = 0;
    const trace = {
      id: `trace-${randomUUID()}`,
      eventId: event.id,
      at: event.at,
      stages: {}
    };

    if (proactiveOwner === 'a' && (event.type === 'tick' || event.type === 'self-turn')) {
      trace.stages.proactive = { skipped: 'a-owner' };
      return { trace, intent: null, skipped: 'a-owner' };
    }

    if (event.type === 'tool-result') return runOutcome(event, trace);

    // R8：惰性节律衰减；同一时间戳重复调用是 no-op。
    // V-A-E 时间结算也在这里做：没有事件时只推进自然平复与精力恢复。
    // 顺便扫描“回执超时”：她发起 invoke 后 10 分钟没有回执，算一次不确定（cause=unknown）。
    // 事件 id 固定为 timeout:<correlationId>，重复扫描不会重复计。
    await store.saveBehavior(behavior => {
      decayDrives(behavior, event.at);
      const timeouts = [];
      for (const [correlationId, entry] of pending) {
        if (entry?.intent?.type !== 'invoke') continue;
        const createdAt = Number(entry.createdAt ?? 0);
        if (!Number.isFinite(createdAt) || event.at - createdAt < INVOKE_TIMEOUT_MS) continue;
        const ev = timeoutEvent({ correlationId, at: event.at });
        if (ev) timeouts.push(ev);
      }
      behavior.affect = settle(behavior.affect, { now: event.at, events: timeouts }).affect;
    });

    trace.stages.perceive = { type: event.type, actor: event.actor?.kind ?? 'unknown' };
    // B0：工具结果排出来的后续回合要能和"闹钟到点"分开，否则动作回合的召回率算不出来。
    if (event.type === 'tick' && typeof event.payload?.source === 'string') {
      trace.stages.perceive.source = event.payload.source;
    }
    const originOfEvent = event.payload?.origin;
    if (originOfEvent && typeof originOfEvent === 'object') {
      trace.stages.perceive.origin = {
        correlationId: typeof originOfEvent.correlationId === 'string' ? originOfEvent.correlationId : null,
        tool: typeof originOfEvent.tool === 'string' ? originOfEvent.tool : null,
        ok: originOfEvent.ok === true
      };
    }
    const care = await resolveCare(event);
    if (care.length > 0) trace.stages.perceive.care = care;
    const encoded = memoryMode === 'b'
      ? { created: [], corrected: [] }
      : encodeEvent(event, { state: store.memory, now: event.at, timeZone, capacity });
    if (encoded.created.length > 0 || encoded.corrected.length > 0) {
      await store.saveMemory(() => undefined);
      trace.stages.perceive.encoded = encoded.created.length;
      trace.stages.perceive.corrected = encoded.corrected.length;
    }
    if (association && encoded.created.length >= 2) {
      const linked = await association.recordExperience({
        episodeId: event.id,
        memoryIds: encoded.created.map(row => row.id),
        at: event.at
      });
      if (linked?.ok) trace.stages.perceive.association = 'co-experience';
    }
    const query = queryOf(event, store.memory.memories, event.at);
    const qSource = querySourceOf(event, store.memory.memories, event.at);
    const contextText = recallMode === 'p4'
      ? recentEpisodes(store.memory, { k: 4 })
        .map(row => String(row.userText ?? '').trim())
        .filter(Boolean)
        .slice(-3)
        .join(' ')
      : '';
    const bRouter = memoryMode === 'b' && recallRouter
      ? recallForIntent([], query, { now: event.at, drives: store.behavior, intent: event?.payload?.recallIntent })
      : null;
    const recall =
      query === '' || memoryMode === 'b'
        ? (bRouter?.mode === 'verbatim' ? bRouter : emptyRecall())
        : recallMode === 'p4'
          ? (recallRouter
            ? recallForIntent(store.memory.memories, query, {
                now: event.at,
                drives: store.behavior,
                intent: event?.payload?.recallIntent
              })
            : recallP4(store.memory.memories, query, { now: event.at, drives: store.behavior, contextText }))
          : recallMemories(store.memory.memories, query, { now: event.at, drives: store.behavior });
    // 批次 1：把 B 里导入的长期记忆并进普通对话召回（只读，不改旧 memory.json）。
    if (memoryBridge && typeof memoryBridge.recall === 'function' && query) {
      const bItems = memoryBridge.recall(query, { now: event.at, limit: 3 });
      if (bItems.length) {
        recall.items = [...(recall.items ?? []), ...bItems];
        recall.bMemory = bItems.length;
      }
    }
    // 原话类问题：不注入记忆，直接去经历层查这条原话并逐字读回。
    if (recallRouter && recall?.mode === 'verbatim') {
      try {
        // 排除当前这条提问本身，只在"更早的记录"里找原话。
        const source = memoryBridge ? memoryBridge.records() : await store.readExperience();
        const records = source.filter(
          record => String(record?.event?.id ?? '') !== String(event.id ?? '')
            && Number(record?.event?.at) < Number(event.at)
        );
        const keyword = recall.plan?.query?.keyword ?? query;
        const found = queryHistory(records, { keyword, limit: 3, scope: 'chat' }, { now: event.at });
        const ref = found.result?.items?.[0]?.ref;
        const read = ref ? queryHistory(records, { ref }, { now: event.at }).result : null;
        recall.history = {
          keyword,
          found: found.result?.items ?? [],
          verbatim: read?.ok === true ? read.item : null,
          ...(read && read.ok !== true ? { error: read.error?.code ?? null } : {})
        };
      } catch (error) {
        recall.history = { keyword: recall.plan?.query?.keyword ?? query, error: 'history-query-failed' };
      }
    }
    // K-1 召回审计：每次执行的召回留一行（有上限，不无限增长）。
    // 用途：算僵尸率（活跃且长期零次出现）/ 引用率 / 槽位填充率。
    if (query !== '' && Array.isArray(recall?.items)) {
      try {
        await store.saveMemory(memory => {
          const runs = Array.isArray(memory.recallRuns) ? memory.recallRuns : [];
          runs.push({
            at: event.at,
            mode: recall.mode ?? 'legacy',
            q: String(query).slice(0, 80),
            n: recall.items.length,
            chars: recall.items.reduce((sum, item) => sum + JSON.stringify(item).length, 0),
            ids: recall.items.map(item => item.id)
          });
          memory.recallRuns = runs.slice(-300);
        });
      } catch { /* 审计失败不影响召回 */ }
    }
    trace.stages.recall = {
      executed: query !== '',
      qSource,
      qChars: query.length,
      mode: recall?.mode ?? 'legacy',
      items: recall.items.length,
      truncated: recall.truncated,
      topics: Object.keys(recall.topicHits ?? {}).length,
      ...(recall?.mode === 'p4' ? { usedContext: recall.usedContext, poolSize: recall.poolSize, excluded: recall.excluded } : {})
    };
    if (association && recallMode === 'p4' && query !== '') {
      const baseIds = new Set(recall.items.map(item => item.id));
      const expanded = association.expand({
        memories: store.memory.memories,
        seedIds: recall.items.map(item => item.id),
        baseIds,
        now: event.at
      });
      if (expanded.items.length > 0) {
        recall.items = recall.items.concat(expanded.items);
        recall.truncated = true;
      }
      trace.stages.recall.association = {
        reason: expanded.reason,
        seeds: expanded.seeds?.length ?? 0,
        reached: expanded.reached ?? 0,
        added: expanded.items.length,
        gatedOut: expanded.gatedOut ?? 0
      };
    }
    // 被动注入只记"进过上下文"，不记"被使用"：否则被注入自己就把条目刷年轻，形成热点自我强化。
    if (association) {
      const injected = typeof association.markInjected === 'function'
        ? association.markInjected(recall.items.map(item => item.id), event.id, event.at)
        : 0;
      if (injected > 0) await store.saveMemory(() => undefined);
    }

    const cues = cuesFromRecall(recall);
    const affect = { ...store.behavior.affect };
    const isOwnerTurn = event.type === 'owner-message' || event.type === 'owner-feedback';
    const ownerText = isOwnerTurn ? String(event.payload?.text ?? '') : '';
    // 兴趣话题优先取用户原话里的内容词；召回标签只补“非通用”的，避免把
    // 承诺/行为/对话这类结构标签误当成话题。
    const genericTags = new Set(['承诺', '请求', '情绪', '行为', '对话', '日程', '偏好', '用户', '称呼', '问句', '寒暄']);
    const nonGenericTopics = cues.topics
      .map(item => item.topic)
      .filter(topic => !String(topic).split(/[,，]/).some(part => genericTags.has(part.trim())));
    const activeTopics = isOwnerTurn
      ? [...new Set([...topicsFromText(ownerText, { limit: 4 }), ...nonGenericTopics])].slice(0, 6)
      : [];
    if (isOwnerTurn) {
      await store.saveBehavior(behavior => {
        observeEvent(behavior, {
          topics: activeTopics,
          question: /[？?]|吗|呢/.test(ownerText),
          now: event.at
        });
      });
      const delayed = await applyDelayedFeedback(event, ownerText);
      if (delayed) trace.stages.perceive.delayedFeedback = delayed;
    }
    const drives = driveSummary(store.behavior);
    trace.stages.appraise = {
      drivers: cues.drivers.length,
      topics: activeTopics.length,
      energy: affect.energy,
      drives
    };

    if (personality) {
      const evolved = deriveTraits({
        memories: store.memory.memories,
        episodes: store.memory.episodes,
        personality: store.behavior.personality,
        now: event.at
      });
      if (evolved.changes.length > 0) {
        await store.saveBehavior(behavior => {
          behavior.personality = evolved.personality;
        });
        // 超出活跃池被挤出的条目沉底，不删除（以前是 slice(-24) 直接吃掉）。
        if (Array.isArray(evolved.evicted) && evolved.evicted.length > 0 && store.root) {
          try {
            await appendDormantTraits(store.root, evolved.evicted);
          } catch (error) {
            logger?.warn?.('[cognition] 倾向沉底失败', { error: error?.message });
          }
        }
        await store.appendActivity({
          at: clock(),
          eventId: event.id,
          kind: 'trait-updated',
          changes: evolved.changes,
          ...(Array.isArray(evolved.evicted) && evolved.evicted.length > 0
            ? { dormant: evolved.evicted.map(item => item.label) }
            : {})
        });
        await store.appendPersonalityRevision?.({
          at: clock(),
          eventId: event.id,
          revision: evolved.personality.revision,
          changes: evolved.changes,
          items: evolved.personality.items
        });
      }
      trace.stages.appraise.personality = evolved.changes;
    }
    const due = event.type === 'tick' ? findDueMemory(store.memory.memories, event.at) : null;
    // 话题相关优先：把当前对话/兴趣/到期旧事的主题给倾向选择器，再按置信补足。
    const traitTopics = [
      ...(Array.isArray(cues?.topics) ? cues.topics : []),
      ...(Array.isArray(drives?.interests) ? drives.interests.map(row => row?.topic ?? row) : []),
      ...(Array.isArray(due?.tags) ? due.tags : [])
    ].filter(topic => typeof topic === 'string' && topic.trim().length >= 2);
    const traits = personality ? activeTraits(store.behavior.personality, { topics: traitTopics }) : [];
    const speakHabits = activeSpeakHabits(store.self, {
      contexts: speakContextsFor({ event, affect }),
      limit: 5
    });

    let decision;
    {
      const diary = await recentDiary(store, { limit: 2 });
      const pendingSearch = (Array.isArray(store.memory.pendingSearch?.results) ? store.memory.pendingSearch.results : [])
        .map(row => (typeof row === 'string'
          ? canonicalToolName(row)
          : { ...row, ...(row?.tool ? { tool: canonicalToolName(row.tool) } : {}) }));
      // 下一步该用的工具（搜完视频后把 bili.audience 摆到手边，避免"搜到了却不知道拿它看"）
      const nextTools = (Array.isArray(store.memory.nextToolHints) ? store.memory.nextToolHints : [])
        .map(row => (typeof row === 'string' ? canonicalToolName(row) : row));
      const skills = typeof store.readSkills === 'function' ? await store.readSkills() : null;
      // P3：把"手头状态"整理好一起交给决策层（它会按可用工具过滤）。
      const roundState = await snapshotRoundState(store, event, timeZone);
      // P3：动作回合的联想召回（和主召回分开，预算 1000）。
      const associated = await associateRecall(store, event, recall, { now: event.at });
      // P3：写日记那一轮，额外准备"当日素材"（只在真的要写日记时有值）。
      const diaryMaterial = await snapshotDiaryMaterial(store, event, { now: event.at, timeZone });
      // 约定与偏好：她自己维护的两份清单，每轮主动注入（不走检索）。
      let ownerLists = null;
      try {
        const lists = readOwnerLists(store.root);
        ownerLists = {
          rules: lists.rules.items.map(row => String(row.text ?? '')).filter(Boolean),
          preferences: lists.preferences.items.map(row => String(row.text ?? '')).filter(Boolean)
        };
      } catch { ownerLists = null; }
      decision = await decide({
        event,
        recall,
        cues,
        affect,
        drives,
        self: store.self,
        focus: (typeof focusProvider === 'function' ? focusProvider() : store.memory?.focus) ?? null,
        memories: memoryMode === 'b' && typeof memoryBridge?.recentObservations === 'function'
          ? [...memoryBridge.recentObservations({ limit: 5 }), ...store.memory.memories]
          : store.memory.memories,
        activities: store.memory.activity,
        episodes: store.memory.episodes,
        recent: recentEpisodes(store.memory, { k: 12 }),
        openLoops: collectOpenLoops(store.memory, { now: event.at }),
        insights: recentInsights(store.memory, { now: event.at }),
        diary,
        traits,
        speakHabits,
        now: event.at,
        timeZone,
        fallbackText,
        due,
        skills,
        pendingSearch,
        nextTools,
        roundState,
        diaryMaterial,
        ownerLists,
        evolvedPersona: await readEvolved(store.root).then(s => s.entries).catch(() => []),
        associatedRecall: associated
      });
      // 搜索结果/下一步工具只活一轮：这一轮用完就清掉。
      if (pendingSearch.length > 0 || nextTools.length > 0) {
        await store.saveMemory(memory => {
          delete memory.pendingSearch;
          delete memory.nextToolHints;
        });
      }
    }
    trace.stages.decide = trace.stages.decide ?? {
      intentType: decision?.intent?.type ?? null,
      reason: decision?.reason ?? null,
      source: decision?.source ?? 'default',
      action: decision?.action ?? null,
      input: decision?.input ?? null,
      ...(Array.isArray(decision?.ignoredMemoryIds) && decision.ignoredMemoryIds.length > 0
        ? { ignoredMemoryIds: decision.ignoredMemoryIds }
        : {})
    };
    if (Array.isArray(decision?.ignoredMemoryIds) && decision.ignoredMemoryIds.length > 0) {
      await store.appendActivity({
        at: clock(),
        eventId: event.id,
        kind: 'memory-id-ignored',
        memoryIds: decision.ignoredMemoryIds
      });
    }
    // 只有模型明确引用（memoryIds）才算"被使用"：recallCount / lastRecalledAt 只由真实使用驱动。
    if (association && typeof association.markUsed === 'function') {
      const cited = citedMemoryIds(decision);
      if (cited.length > 0) {
        const used = association.markUsed(cited, event.id, event.at);
        if (used > 0) await store.saveMemory(() => undefined);
        trace.stages.recall.cited = cited.length;
      }
    }
    if (decision?.activity) {
      await store.appendActivity({
        at: clock(),
        eventId: event.id,
        ...decision.activity
      });
    }

    // 能力发现：search / describe 只查目录、不执行工具。
    // 结果放进 pendingSearch（只活一轮），再压一轮续跑，让她下一轮看到"手边工具"。
    if (decision?.action === 'search' || decision?.action === 'describe') {
      const catalog = catalogFor(event);
      const nowAt = clock();
      let pending = null;
      if (decision.action === 'search') {
        const result = searchCatalog(catalog, { query: decision.query });
        pending = { kind: 'search', query: decision.query, results: result.items, at: nowAt };
        await store.appendActivity({
          at: nowAt, eventId: event.id, kind: 'capability-search',
          query: decision.query, hits: result.items.length
        });
      } else {
        const found = findTool(catalog, decision.name);
        pending = {
          kind: 'describe', name: decision.name, at: nowAt,
          results: found
            ? [{ tool: found.tool, summary: found.description.slice(0, 60), domain: found.domain, executable: found.executable }]
            : []
        };
        await store.appendActivity({
          at: nowAt, eventId: event.id, kind: 'capability-describe',
          name: decision.name, found: Boolean(found)
        });
      }
      await store.saveMemory(memory => { memory.pendingSearch = pending; });
      // 2026-11-30 修：搜索/查参数的回合原来直接 return，不落经历卡，
      // 于是用户那句话从没进过 episodes，也永远抽不成记忆。
      if (event.type === 'owner-message' || event.type === 'tick') {
        const searchCard = appendEpisode(store.memory, {
          id: `ep-dec-${event.id}`,
          kind: 'decision',
          at: event.at,
          userText: event.type === 'owner-message' ? String(event.payload?.text ?? '') : '',
          content: `先${decision.action === 'search' ? '搜工具' : '查参数'}：${String(decision.reason ?? '').slice(0, 180)}`,
          eventIds: [event.id]
        });
        await store.saveMemory(() => undefined);
        if (searchCard) reflection?.enqueue?.(searchCard);
      }
      const followEvent = {
        id: `self-${event.id}-${randomUUID()}`,
        type: 'tick',
        at: clock(),
        actor: { kind: 'system' },
        payload: {
          source: 'self',
          allowBrowse: true,
          reason: decision.action === 'search' ? '搜完了，看看手边有没有合适的工具' : '参数查到了，看看要不要用',
          // 把"为什么搜"原样带过去；否则后续回合会忘记用户到底问了什么。
          ...(event.type === 'owner-message'
            ? { trigger: { kind: 'owner-message', text: String(event.payload?.text ?? '').slice(0, 500) } }
            : {}),
          ...(capabilitiesOf(event) ? { capabilities: capabilitiesOf(event) } : {})
        }
      };
      if (typeof enqueue === 'function') {
        await enqueue(followEvent);
        await store.appendActivity({
          at: clock(), eventId: event.id, kind: 'capability-follow-up',
          selfEventId: followEvent.id, via: decision.action
        });
        trace.stages.act = { selfTurn: true, selfEventId: followEvent.id, via: decision.action };
      } else {
        trace.stages.act = { selfTurn: false, reason: 'no-enqueue' };
      }
      return { trace, intent: null };
    }

    // 内在触发：她自己开一轮。不产生 wake、不经过计时器与总线，
    // 直接把一个自触发事件压回队列；自触发回合不再开放 initiate（见 allowedActionsFor）。
    if (decision?.intent?.type === 'self-turn') {
      const selfEvent = {
        id: `self-${event.id}-${randomUUID()}`,
        type: 'self-turn',
        at: clock(),
        actor: { kind: 'system' },
        payload: {
          source: 'self',
          reason: String(decision.reason ?? '').slice(0, 200),
          ...(capabilitiesOf(event) ? { capabilities: capabilitiesOf(event) } : {})
        }
      };
      if (typeof enqueue === 'function') {
        await enqueue(selfEvent);
        await store.appendActivity({
          at: clock(),
          eventId: event.id,
          kind: 'self-turn-queued',
          selfEventId: selfEvent.id
        });
        trace.stages.act = { selfTurn: true, selfEventId: selfEvent.id };
      } else {
        await store.appendActivity({ at: clock(), eventId: event.id, kind: 'self-turn-unavailable' });
        trace.stages.act = { selfTurn: false, reason: 'no-enqueue' };
      }
      return { trace, intent: null };
    }

    // 边说边做：先把 send 发出去，再按单意图路径处理 invoke。
    if (Array.isArray(decision?.intents) && decision.intents.length > 0) {
      const [first, ...rest] = decision.intents;
      if (first?.type === 'send' && typeof onIntent === 'function') {
        // 每个意图要有自己的 correlationId：同一轮里 send + invoke 若共用 event.id，
        // 先到的 send 回执会把 pending 里的键删掉，后到的 invoke 回执就成了"无主"，
        // 浏览结果会被整包丢掉。
        const sendIntentId = `intent-${randomUUID()}`;
        const sendIntent = {
          ...first,
          intentId: sendIntentId,
          correlationId: first.correlationId || sendIntentId,
          at: clock()
        };
        const sendProblem = intentProblem(sendIntent, event);
        if (!sendProblem) {
          await store.appendActivity({
            at: clock(),
            eventId: event.id,
            kind: 'outbound-before-do',
            text: String(sendIntent.text ?? '').slice(0, 120)
          });
          await onIntent(sendIntent);
          await recordSpeechOut(store, event, sendIntent, clock);
          // send 的回执也要登记，否则每轮都会多一条"无主回执"噪声。
          const sendEntry = {
            actionId: `act-${sendIntent.intentId}`,
            correlationId: sendIntent.correlationId,
            intent: sendIntent,
            event: {
              id: event.id,
              type: event.type,
              at: event.at,
              actor: event.actor ?? null,
              payload: { text: event.payload?.text ?? '' }
            },
            status: 'pending',
            createdAt: sendIntent.at
          };
          pending.set(sendIntent.correlationId, sendEntry);
          await store.saveMemory(memory => {
            const list = Array.isArray(memory.pendingActions) ? memory.pendingActions : (memory.pendingActions = []);
            memory.pendingActions = list.filter(row => row?.correlationId !== sendIntent.correlationId).concat([sendEntry]);
          });
        } else {
          await store.appendActivity({
            at: clock(),
            eventId: event.id,
            kind: 'intent-invalid',
            intentType: sendIntent.type,
            reason: sendProblem
          });
        }
      }
      decision = { ...decision, intent: rest[0] ?? null, intents: undefined };
      if (!decision.intent) return { trace, intent: null };
    }

    if (!decision?.intent) {
      if (event.type === 'owner-message' || event.type === 'tick') {
        const decisionCard = appendEpisode(store.memory, {
          id: `ep-dec-${event.id}`,
          kind: 'decision',
          at: event.at,
          userText: event.type === 'owner-message' ? String(event.payload?.text ?? '') : '',
          content: decision?.reason ?? 'no-intent',
          eventIds: [event.id]
        });
        await store.saveMemory(() => undefined);
        // 她"选择不说话"的理由，也是倾向证据。
        if (decisionCard) reflection?.enqueue?.(decisionCard);
      }
      await store.appendActivity({
        at: clock(),
        kind: 'decision-none',
        eventId: event.id,
        reason: decision?.reason ?? 'no-intent'
      });
      // 沉默也留一行台账：回答“那天为什么一句话没说”。
      await recordSpeechBlocked(store, event, decision?.reason ?? 'no-intent', clock);
      // P1（2026-11-30）：沉默不再写长期记忆。
      // 原因已经落在 decision episode（appendEpisode 在上方）与 speech-blocked 台账里，
      // 而 92 条沉默记忆实测 recallCount 全为 0、injectCount 一条没有——留着只占召回池。
      return { trace, intent: null };
    }

    const intentId = `intent-${randomUUID()}`;
    const intent = {
      ...decision.intent,
      intentId,
      // 用意图自己的 id 做关联键，避免同一轮多个意图互相覆盖/误删。
      correlationId: decision.intent.correlationId || intentId,
      at: clock()
    };
    const problem = intentProblem(intent, event);
    if (problem) {
      await store.appendActivity({
        at: intent.at,
        kind: 'intent-invalid',
        eventId: event.id,
        intentType: intent.type ?? null,
        reason: problem
      });
      trace.stages.act = { invalid: true, reason: problem };
      return { trace, intent: null };
    }
    // 她自己约的 wake：先把"要做什么"落成计划记忆，醒来时 due 会把它带回来。
    if (intent.type === 'wake') {
      // delay 上限：最多 7 个还没消费的唤醒；到顶就先不排，记一笔。
      const pendingWakes = store.memory.memories.filter(
        row => row?.source?.selfPlan === true && Number(row.followUpAt) > intent.at && !row.supersededBy
      ).length;
      if (pendingWakes >= 7) {
        await store.appendActivity({
          at: intent.at, eventId: event.id, kind: 'delay-rejected', pending: pendingWakes
        });
        trace.stages.act = { invalid: true, reason: 'delay-limit' };
        return { trace, intent: null };
      }
      const plan = planMemoryInput(intent, event);
      if (plan) {
        // 同一件事没办完又排一次 → 更新那条（不新建），避免"三条按兵不动"。
        const merged = upsertSelfPlan(store.memory, plan, { now: intent.at });
        if (merged) {
          await store.saveMemory(() => undefined);
          await store.appendActivity({
            at: intent.at,
            kind: 'plan-updated',
            eventId: event.id,
            memoryId: merged.row.id,
            wakeAt: intent.wakeAt,
            mergedCount: merged.count,
            similarity: merged.similarity
          });
        } else {
          if (memoryMode !== 'b') await store.saveMemory(memory => {
            addMemory(memory, plan, { now: intent.at, capacity, timeZone });
          });
          await store.appendActivity({
            at: intent.at,
            kind: 'plan-recorded',
            eventId: event.id,
            wakeAt: intent.wakeAt,
            reason: String(intent.reason ?? '').slice(0, 120)
          });
        }
      }
    }
    // 主动关心也受阈值约束：模型或默认策略都不能绕过“太弱的旧事不提”。
    if (intent.type === 'send' && intent.followUpMemoryId && event.type === 'tick') {
      const row = store.memory.memories.find(item => item.id === intent.followUpMemoryId);
      const gate = careAllowed({ row, now: event.at, self: store.self });
      if (!gate.allowed) {
        await store.appendActivity({
          at: intent.at,
          eventId: event.id,
          kind: 'care-skipped',
          memoryId: intent.followUpMemoryId,
          score: gate.score,
          threshold: gate.threshold
        });
        trace.stages.act = { skipped: true, reason: 'care-below-threshold' };
        return { trace, intent: null };
      }
    }
    const careRow = intent.followUpMemoryId
      ? store.memory.memories.find(item => item.id === intent.followUpMemoryId)
      : null;
    const careHabitKey =
      careRow && event.type === 'tick'
        ? habitKey({
            eventType: 'tick',
            topic: careRow.tags?.[0] ?? null,
            slot: timeSlot(intent.at, timeZone),
            energy: affect.energy
          })
        : null;

    // 技术保护：完全相同的动作在短窗口内只执行一次，避免异常循环。
    // 只挡对外发送与唤醒；只读 invoke 连续两次可能是正常浏览，不在这里拦。
    // 这不是“联系间隔”，不限制正常的不同行动。
    const signature = intent.type === 'send' ? actionSignature(intent) : null;
    const duplicate = signature ? recentDuplicate(store.memory.recentActions, signature, intent.at) : false;
    if (duplicate) {
      await store.appendActivity({
        at: intent.at,
        kind: 'duplicate-suppressed',
        eventId: event.id,
        intentType: intent.type,
        signature
      });
      trace.stages.act = { skipped: true, reason: 'duplicate-suppressed', signature };
      return { trace, intent: null };
    }

    const actionId = intent.actionId || `act-${intent.intentId}`;
    intent.actionId = actionId;

    // 容量上限：宁可明确拒绝新行动，也不静默丢掉旧的待回执行动。
    if (pending.size >= PENDING_LIMIT) {
      await store.appendActivity({
        at: intent.at,
        kind: 'action-capacity-reached',
        eventId: event.id,
        intentType: intent.type,
        actionId,
        pending: pending.size,
        limit: PENDING_LIMIT
      });
      trace.stages.act = { skipped: true, reason: 'action-capacity-reached', pending: pending.size, limit: PENDING_LIMIT };
      return { trace, intent: null };
    }

    await store.saveMemory(memory => {
      memory.recentActions = rememberAction(memory.recentActions, signature, intent.at);
    });

    const pendingEntry = {
      actionId,
      correlationId: intent.correlationId,
      intent,
      event: {
        id: event.id,
        type: event.type,
        at: event.at,
        actor: event.actor ?? null,
        payload: { text: event.payload?.text ?? '' }
      },
      habitKey: careHabitKey,
      topics: activeTopics,
      drove: drives,
      cited: Array.isArray(decision?.intent?.memoryIds) ? [...decision.intent.memoryIds] : [],
      status: 'pending',
      createdAt: intent.at
    };
    try {
      if (typeof store.appendPendingAction === 'function') {
        await store.appendPendingAction(pendingEntry);
      }
    } catch (error) {
      await store.appendActivity({
        at: intent.at,
        kind: 'action-persist-failed',
        eventId: event.id,
        intentType: intent.type,
        actionId,
        error: String(error?.message ?? error)
      });
      trace.stages.act = { skipped: true, reason: 'action-persist-failed', actionId };
      return { trace, intent: null };
    }
    pending.set(intent.correlationId, pendingEntry);
    await store.saveMemory(memory => {
      const list = Array.isArray(memory.pendingActions) ? memory.pendingActions : (memory.pendingActions = []);
      memory.pendingActions = list.filter(row => row?.correlationId !== intent.correlationId).concat([pendingEntry]);
    });
    if (intent.followUpMemoryId) {
      await store.saveMemory(memory => {
        const row = memory.memories.find(item => item.id === intent.followUpMemoryId);
        if (row) row.followUpAskedAt = event.at;
        const list = Array.isArray(memory.carePending) ? memory.carePending : (memory.carePending = []);
        list.push({
          memoryId: intent.followUpMemoryId,
          correlationId: intent.correlationId,
          sentAt: intent.at,
          habitKey: careHabitKey
        });
        if (list.length > 5) memory.carePending = list.slice(-5);
      });
    }
    await store.appendActivity({
      at: intent.at,
      kind: 'intent-emitted',
      eventId: event.id,
      intentType: intent.type,
      intentId: intent.intentId,
      actionId,
      correlationId: intent.correlationId
    });
    trace.stages.act = {
      intentType: intent.type,
      intentId: intent.intentId,
      actionId,
      correlationId: intent.correlationId
    };

    if (typeof onIntent === 'function') {
      try {
        await onIntent(intent);
        if (intent.type === 'send') await recordSpeechOut(store, event, intent, clock);
        else if (intent.type === 'invoke') await recordToolCall(store, event, intent, clock);
      } catch (error) {
        logger?.error?.('[cognition] 意图投递失败', { intentId: intent.intentId, error: error?.message });
      }
    }
    return { trace, intent };
  }

  // 延迟社交反馈：用户后续明确评价才算证据；执行成功本身不算认可。
  // 证据身份以用户消息 id 为主：同一消息重复到达幂等，不同消息即使文字相同也是独立交流。
  async function applyDelayedFeedback(event, text) {
    if (!text) return null;
    const feedback = classifyDelayedFeedback(text);
    if (!feedback) return null;
    const cutoff = event.at - 72 * 60 * 60 * 1000;
    const action = latestSendAction(store.memory, cutoff);
    if (!action) return null;
    const key = feedbackKey(action.actionId, event.id, text);
    const digest = textHash(text);
    const seen = Array.isArray(store.memory.feedbackEvidence) ? store.memory.feedbackEvidence : [];
    if (seen.some(entry => (typeof entry === 'string' ? entry : entry?.key) === key)) {
      return { type: feedback.type, actionId: action.actionId, duplicate: true };
    }
    // 同一行动下文字完全相同的独立消息：仍算真实交流，但权重减半，避免机械重复抬高兴趣。
    const repeated = seen.filter(entry => typeof entry === 'object' && entry?.actionId === action.actionId && entry?.textHash === digest);
    const weight = repeated.length > 0 ? 0.5 : 1;
    await store.saveBehavior(behavior => {
      observeOutcome(behavior, {
        ok: feedback.type === 'explicit-positive',
        topics: Array.isArray(action.topics) ? action.topics : [],
        proactive: true,
        now: event.at,
        weight
      });
      // 只有“用户确实接住了这次主动关心”才算一点正向情绪；
      // unrelated / silence 不接——没接话不是否定，沉默更不是。
      const careMood = careEvent({ actionId: action.actionId, at: event.at, label: feedback.type });
      if (careMood) behavior.affect = settle(behavior.affect, { now: event.at, events: [careMood] }).affect;
    });
    await store.saveMemory(memory => {
      const list = Array.isArray(memory.feedbackEvidence) ? memory.feedbackEvidence : (memory.feedbackEvidence = []);
      memory.feedbackEvidence = list
        .concat([{ key, messageId: event.id, actionId: action.actionId, textHash: digest, type: feedback.type, at: event.at, weight }])
        .slice(-64);
      // 反馈原文单独成卡：主体是她自己，而不是用户画像。
      if (memoryMode !== 'b') addMemory(memory, {
        kind: 'feedback',
        layer: 'preference',
        title: `用户反馈：${feedback.type === 'explicit-positive' ? '肯定' : '否定'}`,
        content: String(text).slice(0, 300),
        tags: ['反馈', feedback.type === 'explicit-positive' ? '正反馈' : '负反馈'],
        importance: 3,
        confidence: 1,
        source: {
          level: 'owner-feedback',
          messageId: event.id,
          actionId: action.actionId,
          feedbackType: feedback.type,
          subject: 'self'
        }
      }, { now: event.at });
    });
    await store.appendActivity({
      at: event.at,
      kind: 'social-feedback',
      eventId: event.id,
      actionId: action.actionId,
      feedback: feedback.type,
      evidenceKey: key,
      messageId: event.id,
      textHash: digest,
      weight
    });
    return { type: feedback.type, actionId: action.actionId, key, weight };
  }

  // 学习信号解析：主动关心之后，用户的下一条消息（或沉默超窗）给一次反馈。
  // 只取最早的待回应记录；回别的事不算负信号，避免把“忙”误读成“不喜欢”。
  async function resolveCare(event) {
    const list = Array.isArray(store.memory.carePending) ? store.memory.carePending : [];
    if (list.length === 0) return [];
    const outcomes = [];
    const keep = [];
    let ownerResolved = false;
    for (const entry of [...list].sort((a, b) => Number(a.sentAt) - Number(b.sentAt))) {
      const age = event.at - Number(entry.sentAt);
      if (event.type === 'owner-message' && !ownerResolved && age >= 0 && age <= CARE_WINDOW_MS) {
        const row = store.memory.memories.find(item => item.id === entry.memoryId);
        outcomes.push({
          memoryId: entry.memoryId,
          habitKey: entry.habitKey ?? null,
          label: topicOverlap(row, event.payload?.text) ? 'topic-continues' : 'unrelated'
        });
        ownerResolved = true;
        continue;
      }
      if (age > CARE_WINDOW_MS) {
        outcomes.push({ memoryId: entry.memoryId, habitKey: entry.habitKey ?? null, label: 'silence' });
        continue;
      }
      keep.push(entry);
    }
    if (outcomes.length === 0) return [];

    store.memory.carePending = keep;
    await store.saveMemory(() => undefined);

    let selfChanged = false;
    const applied = [];
    for (const outcome of outcomes) {
      const learned = applyCareOutcome(store.self, {
        signal: outcome.label,
        at: event.at,
        timeZone,
        memoryId: outcome.memoryId
      });
      if (learned) {
        selfChanged = true;
        applied.push({ ...outcome, ...learned });
      }
      // 习惯只从真正的结果信号学习：继续聊=成功，72 小时没回=失败；回别的事不算。
      const learnedHabit =
        outcome.habitKey && outcome.label !== 'unrelated'
          ? recordHabitOutcome(store.self, {
              key: outcome.habitKey,
              action: 'send-followup',
              ok: outcome.label === 'topic-continues',
              at: event.at
            })
          : null;
      if (learnedHabit) selfChanged = true;
      await store.appendActivity({
        at: clock(),
        eventId: event.id,
        kind: 'care-outcome',
        signal: outcome.label,
        memoryId: outcome.memoryId,
        ...(learned ? { delta: learned.delta, threshold: learned.threshold } : {}),
        ...(learnedHabit ? { habitConfidence: learnedHabit.confidence } : {})
      });
    }
    if (selfChanged) await store.saveSelf(() => undefined);
    return applied;
  }

  async function runOutcome(event, trace) {
    const payload = event.payload ?? {};
    const correlationId = payload.correlationId || event.correlationId || null;
    trace.stages.outcome = { correlationId, ok: payload.ok === true };

    const entry = correlationId ? pending.get(correlationId) : null;
    if (!entry) {
      const completed = Array.isArray(store.memory.memories)
        ? store.memory.memories.find(
            row => row?.source?.level === 'action-result' && row?.source?.correlationId === correlationId
          )
        : null;
      if (completed) {
        const duplicateId = completed.source.actionId ?? null;
        await store.appendActivity({
          at: clock(),
          kind: 'outcome-duplicate',
          eventId: event.id,
          ...(duplicateId ? { actionId: duplicateId } : {}),
          correlationId
        });
        trace.stages.outcome = { correlationId, matched: true, duplicate: true };
        return { trace, intent: null, outcome: { matched: true, duplicate: true } };
      }
      await store.appendActivity({
        at: clock(),
        kind: 'tool-result-unmatched',
        eventId: event.id,
        correlationId,
        actionStatus: 'unknown',
        ok: payload.ok === true
      });
      trace.stages.outcome = { correlationId, matched: false, actionStatus: 'unknown' };
      return { trace, intent: null, outcome: { matched: false, actionStatus: 'unknown' } };
    }

    const actionId = entry.actionId || entry.intent?.actionId || `act-${entry.intent?.intentId ?? correlationId}`;
    const doneAlready =
      Array.isArray(store.memory.processedActionIds) && store.memory.processedActionIds.includes(actionId);
    if (doneAlready) {
      pending.delete(correlationId);
      await store.appendActivity({
        at: clock(),
        kind: 'outcome-duplicate',
        eventId: event.id,
        actionId,
        correlationId
      });
      trace.stages.outcome = { correlationId, actionId, duplicate: true };
      return { trace, intent: null, outcome: { matched: true, duplicate: true } };
    }

    pending.delete(correlationId);
    await store.saveMemory(memory => {
      memory.pendingActions = (Array.isArray(memory.pendingActions) ? memory.pendingActions : []).filter(
        row => row?.correlationId !== correlationId
      );
    });
    // 待办一结算就落日志；后面学习/提炼失败也不再把这条待办留在“未完成”。
    if (typeof store.appendPendingResolved === 'function') {
      try { await store.appendPendingResolved({ actionId, correlationId, outcome: 'resolved' }); } catch { /* 日志失败不影响结算 */ }
    }

    const ok = payload.ok === true;
    // B0：动作回合可归因——哪个工具、带回几条、为什么空。
    const toolName = typeof entry.intent.tool === 'string' ? entry.intent.tool : null;
    const observations = entry.intent.type === 'invoke' ? observationItems(payload).length : 0;
    const reasonCode = emptyResultCode(payload, entry.intent, observations);
    // 合并键里的"目标"：同一视频的连续空返回才合并，不同视频要各记一条。
    const mergeTarget = typeof entry.intent.args?.bvid === 'string' && entry.intent.args.bvid.trim()
      ? entry.intent.args.bvid.trim().slice(0, 32)
      : null;
    trace.stages.outcome = {
      ...trace.stages.outcome,
      matched: true,
      actionId,
      tool: toolName,
      intentType: entry.intent.type,
      intentId: entry.intent.intentId ?? null,
      observations,
      ...(reasonCode ? { reasonCode } : {})
    };

    // 工具使用印象：invoke 成功后记一笔（用途快照 + 次数），注入时优先出现。
    if (ok && entry.intent.type === 'invoke' && typeof store.saveSkills === 'function') {
      try {
        const catalog = catalogFor(event);
        const found = findTool(catalog, entry.intent.tool);
        await store.saveSkills(state => recordUsage(state, {
          tool: entry.intent.tool,
          purpose: found?.description ?? '',
          now: event.at
        }));
        // 下一步提示：只给"真实存在且下一步真的会用到"的工具，别写死成只有一个。
        // 2026-11-25 修：原来 discover 只给 bili.audience，subtitles/watch 永远不在手边，
        // 她把"字幕工具在手边"记成空话；无字幕的视频也就永远没人去转写。
        if (entry.intent.tool === 'bili.discover') {
          await store.saveMemory(memory => {
            memory.nextToolHints = ['bili.audience', 'bili.watch'];
          });
        } else if (entry.intent.tool === 'bili.audience') {
          await store.saveMemory(memory => {
            memory.nextToolHints = ['bili.watch', 'bili.watch'];
          });
        } else if (entry.intent.tool === 'bili.watch') {
          // 字幕拿到或拿空，都可以接着"听"：没字幕正是 watch 的用武之地。
          await store.saveMemory(memory => {
            memory.nextToolHints = ['bili.watch'];
          });
        }
      } catch { /* 使用印象/下一步提示失败不影响回执处理 */ }
    }
    const existing = store.memory.memories.find(
      row => row?.source?.correlationId === correlationId && row?.source?.level === 'action-result'
    );
    // P2：同一工具 + 同一对象 + 同一结果（成功/失败）+ 同一原因，30 分钟内合并并累加次数。
    // 不同对象（不同视频）各记一条；成功且带回内容的走观察合并，不走这里。
    const REPEAT_WINDOW_MS = 30 * 60_000;
    const repeatable = entry.intent.type === 'invoke' && (observations === 0 || !ok);
    const repeatOf = repeatable
      ? store.memory.memories.find(row =>
          row?.source?.level === 'action-result'
          && (row?.source?.tool ?? null) === toolName
          && (row?.source?.ok ?? null) === ok
          && (row?.source?.reasonCode ?? null) === reasonCode
          && (row?.source?.target ?? null) === mergeTarget
          && Number(row?.occurredAt ?? 0) >= event.at - REPEAT_WINDOW_MS
        )
      : null;
    if (memoryMode === 'b' && entry.intent.type === 'invoke' && ok && observationItemsPresent(payload) && typeof memoryBridge?.observe === 'function') {
      try {
        const data = observationInput(payload, event, correlationId, entry.intent);
        memoryBridge.observe({ title: data.title, text: data.content, eventId: event.id, at: event.at });
      } catch { /* B 观察写入失败不阻断回执结算 */ }
    }
    const result = existing
      ? { ok: true, id: existing.id, row: existing, duplicate: true }
      : repeatOf
        ? (() => {
            repeatOf.source.repeatCount = Number(repeatOf.source.repeatCount ?? 1) + 1;
            repeatOf.source.lastAt = event.at;
            repeatOf.occurredAt = event.at;
            repeatOf.updatedAt = event.at;
            const wording = actionMemoryWording({
              intent: entry.intent, toolName, ok, observations, reasonCode, payload, mergeTarget,
              count: repeatOf.source.repeatCount
            });
            repeatOf.title = wording.title;
            repeatOf.content = wording.content;
            return { ok: true, id: repeatOf.id, row: repeatOf, duplicate: true, mergedRepeat: true };
          })()
        : memoryMode !== 'b' && entry.intent.type === 'invoke' && ok && observationItemsPresent(payload)
        ? (() => {
            // 同一个 bvid 的再次读取 → 合并进原记录（记 sections / progress / done），不再开新行。
            const observationData = observationInput(payload, event, correlationId, entry.intent);
            const mergedObservation = upsertObservationSource(store.memory, observationData, { now: event.at });
            return mergedObservation
              ?? addMemory(store.memory, observationData, { now: event.at, capacity, timeZone });
          })()
        : memoryMode === 'b' ? { ok: true, id: null, row: null, mergedRepeat: true, bOnly: true } : addMemory(
            store.memory,
            {
              kind: 'action',
              layer: 'episodic',
              ...(() => {
                const wording = actionMemoryWording({ intent: entry.intent, toolName, ok, observations, reasonCode, payload, mergeTarget, ownerLabel: store.self?.settings?.ownerLabel ?? '用户' });
                return { title: wording.title, content: wording.content };
              })(),
              tags: entry.intent.type === 'send' ? ['行为', '对话'] : ['行为'],
              importance: ok ? 3 : 2,
              source: {
                level: 'action-result',
                channel: 'tool',
                actionId,
                messageId: correlationId,
                correlationId,
                intentId: entry.intent.intentId,
                intentType: entry.intent.type,
                ...(toolName ? { tool: toolName } : {}),
                observations,
                ...(reasonCode ? { reasonCode } : {}),
                ...(mergeTarget ? { target: mergeTarget } : {}),
                ok,
                topics: Array.isArray(entry.topics) ? entry.topics : [],
                ...(entry.intent.type === 'send' ? { to: entry.intent.to ?? 'owner' } : {})
              },
              occurredAt: event.at
            },
            { now: event.at, capacity, timeZone }
          );

    // P1（2026-11-30）：发送回执不再写长期记忆，但必须留一条轻量出站台账。
    // 延迟社交反馈要把用户的下一条评价挂到具体 actionId 上（见 applyDelayedFeedback），
    // 以前靠"最近一条 action+send 记忆"定位，那条记忆没了就得有个替代锚点。
    // 台账只存运行态字段；正文在 experience/ 的 speech-out 里。
    if (entry.intent.type === 'send') {
      await store.saveMemory(memory => {
        const list = Array.isArray(memory.sentLedger) ? memory.sentLedger : (memory.sentLedger = []);
        memory.sentLedger = list
          .concat([{
            actionId,
            correlationId,
            at: event.at,
            ok: ok === true,
            topics: Array.isArray(entry.topics) ? entry.topics.slice(0, 8) : [],
            cited: Array.isArray(entry.cited) ? entry.cited.slice(0, 8) : [],
            ...(result?.id ? { memoryId: result.id } : {})
          }])
          .slice(-SENT_LEDGER_MAX);
      });
    }

    // 观察刚写进记忆：让提炼器把它压成一条可召回的短事实。
    if (entry.intent.type === 'invoke' && ok && result?.row && !result.mergedRepeat && typeof distiller?.enqueue === 'function') {
      try { distiller.enqueue(result.row); } catch { /* 提炼失败不影响主流程 */ }
    }

    let episode = null;
    if (entry.intent.type === 'send') {
      episode = appendEpisode(store.memory, turnEpisodeOf(entry, event, payload));
    } else if (entry.intent.type === 'invoke' && ok && result?.ok && !result.mergedRepeat) {
      episode = appendEpisode(store.memory, {
        id: `ep-obs-${correlationId}`,
        kind: 'observation',
        at: event.at,
        title: result.row?.title ?? '一次浏览',
        content: result.row?.content ?? '',
        memoryIds: [result.id],
        eventIds: [event.id]
      });
    }
    if (episode) extractor?.enqueue(episode);
    if (['turn', 'decision', 'observation'].includes(episode?.kind)) {
      reflection?.enqueue?.(episode);
    }
    // P1 之后发送不再产生 owner 记忆，co-cite 没有可挂的锚点，这里自然跳过；
    // 观察类仍通过 recordExperience 记共现，关联图不会断。
    if (association && result.ok) {
      const cited = Array.isArray(entry.cited) ? entry.cited : [];
      if (entry.intent.type === 'send' && cited.length > 0) {
        const linked = await association.recordCites({
          ownerId: result.id,
          memoryIds: cited,
          sourceEventId: episode?.id ?? event.id,
          at: event.at
        });
        if (linked?.ok) trace.stages.outcome.association = 'co-cite';
      }
      if (episode && Array.isArray(episode.memoryIds) && episode.memoryIds.length >= 2) {
        await association.recordExperience({
          episodeId: episode.id,
          memoryIds: episode.memoryIds,
          at: event.at
        });
      }
    }

    await store.appendActivity({
      at: clock(),
      kind: ok ? 'outcome-ok' : 'outcome-failed',
      eventId: event.id,
      intentId: entry.intent.intentId,
      actionId,
      correlationId,
      feedback: feedbackOf(payload, ok),
      ...(result.ok
        ? { memoryId: result.id }
        : result.skipped
          ? { memorySkipped: result.skipped, skipReason: result.reason ?? null }
          : { memoryError: result.error })
    });

    // 工具结果回来就给她一轮：有内容要说"看到了什么"，没内容（无字幕/搜不到/失败）
    // 也要能说"没有/没成功"，不能因为她没带回观察就沉默。
    const shouldContinue = entry.intent.type === 'invoke';
    const originId = entry.event?.id ?? event.id;
    const lastQueued = continuationMarks.get(originId) ?? 0;
    const deduped = clock() - lastQueued <= CONTINUATION_DEDUPE_MS;
    if (shouldContinue && !deduped && typeof enqueue === 'function') {
      continuationMarks.set(originId, clock());
      if (continuationMarks.size > 200) {
        for (const key of [...continuationMarks.keys()].slice(0, continuationMarks.size - 100)) {
          continuationMarks.delete(key);
        }
      }
      const followEvent = {
        id: `self-${event.id}-${randomUUID()}`,
        type: 'tick',
        at: clock(),
        actor: { kind: 'system' },
        payload: {
          source: 'self',
          allowBrowse: true,
          reason: '工具结果回来了',
          origin: { correlationId, tool: toolName, intentType: entry.intent.type, ok, observations },
          ...(capabilitiesOf(event) ? { capabilities: capabilitiesOf(event) } : {})
        }
      };
      selfChain += 1;
      await enqueue(followEvent);
      await store.appendActivity({
        at: clock(),
        eventId: event.id,
        kind: 'self-turn-queued',
        selfEventId: followEvent.id,
        reason: 'tool-result',
        chain: selfChain
      });
      trace.stages.outcome = { ...trace.stages.outcome, selfTurn: followEvent.id };
    }

    const feedback = feedbackOf(payload, ok);
    if (entry.intent.type === 'send') {
      await store.saveBehavior(behavior => {
        // 精力/情绪统一走 V-A-E 结算；事件 id 用 actionId 保证重复回执不重复扣。
        const moodEvents = [sendEvent({ actionId, at: event.at, proactive: !entry.intent.replyTo })].filter(Boolean);
        // R7：只有明确肯定/否定才改变兴趣与动机；送达成功、已读、回复都不自动算“认可”。
        if (feedback === 'explicit-positive' || feedback === 'explicit-negative') {
          observeOutcome(behavior, {
            ok: feedback === 'explicit-positive',
            topics: entry.topics ?? [],
            proactive: !entry.intent.replyTo,
            now: event.at
          });
          // 情绪只由用户“明确”反馈驱动；送达/已读不算
          const feedbackMood = feedbackEvent({ actionId, at: event.at, feedback });
          if (feedbackMood) moodEvents.push(feedbackMood);
        }
        behavior.affect = settle(behavior.affect, { now: event.at, events: moodEvents }).affect;
      });
      trace.stages.learn = {
        energy: store.behavior.affect.energy,
        drives: driveSummary(store.behavior),
        feedback,
        ...(result.ok ? { memoryId: result.id } : { error: result.error })
      };
    } else {
      // 做事（invoke / talkAndDo）的结果：成败都会影响情绪与精力；事件 id 用 correlationId 去重。
      await store.saveBehavior(behavior => {
        const ev = resultEvent({ correlationId, at: event.at, ok });
        behavior.affect = settle(behavior.affect, { now: event.at, events: ev ? [ev] : [] }).affect;
      });
      trace.stages.learn = { ...(result.ok ? { memoryId: result.id } : { error: result.error }), feedback };
    }
    await store.saveMemory(memory => {
      const list = Array.isArray(memory.processedActionIds) ? memory.processedActionIds : (memory.processedActionIds = []);
      if (!list.includes(actionId)) memory.processedActionIds = list.concat([actionId]).slice(-128);
    });
    if (typeof store.appendPendingResolved === 'function') {
      try {
        await store.appendPendingResolved({ actionId, correlationId, outcome: 'resolved' });
      } catch (error) {
        logger?.warn?.('[cognition] 待回执行动结算日志写入失败', { actionId, error: error?.message });
      }
    }
    return {
      trace,
      intent: null,
      outcome: { matched: true, ok, actionId, feedback, memoryId: result.id ?? null }
    };
  }

  // 内在状态变了（例如新的理解落盘）：由外部调用方请她开一轮。
  // 这不是"回执到了就续"，而是"她心里多了点东西，给她一次说话的时机"。
  // 事件没带能力目录时（自触发/工具回执），用 provider 补一份。
  function capabilitiesOf(event) {
    if (Array.isArray(event?.payload?.capabilities)) return event.payload.capabilities;
    const provided = typeof capabilitiesProvider === 'function' ? capabilitiesProvider() : null;
    return Array.isArray(provided) ? provided : null;
  }

  function catalogFor(event) {
    return buildCatalog(capabilitiesOf(event) ?? []);
  }

  async function queueSelfTurn(reason = '内在状态变了', { capabilities = null, recallCue = undefined, eventId = null } = {}) {
    if (typeof enqueue !== 'function') return { accepted: false, duplicate: false, id: null, reason: 'no-enqueue' };
    const caps = Array.isArray(capabilities)
      ? capabilities
      : (typeof capabilitiesProvider === 'function' ? capabilitiesProvider() : null);
    // recallCue 三态：undefined=不写该字段（旧事件回落 reason）；null=明确无线索（跳过检索）；字符串=标题线索
    const hasCue = recallCue !== undefined;
    const cue = typeof recallCue === 'string' ? recallCue.trim().slice(0, 200) : null;
    const followEvent = {
      id: typeof eventId === 'string' && eventId ? eventId : `self-${randomUUID()}`,
      type: 'self-turn',
      at: clock(),
      actor: { kind: 'system' },
      payload: {
        source: 'self',
        reason,
        ...(hasCue ? { recallCue: cue } : {}),
        ...(Array.isArray(caps) ? { capabilities: caps } : {})
      }
    };
    const outcome = await enqueue(followEvent);
    const accepted = !(outcome && (outcome.accepted === false || outcome.ok === false));
    if (!accepted) {
      return { accepted: false, duplicate: false, id: followEvent.id, reason: String(outcome?.reason ?? outcome?.error ?? 'enqueue-rejected') };
    }
    if (outcome && outcome.duplicate === true) {
      return { accepted: true, duplicate: true, id: followEvent.id };
    }
    selfChain += 1;
    await store.appendActivity({
      at: clock(),
      kind: 'self-turn-queued',
      selfEventId: followEvent.id,
      reason: 'internal-state',
      detail: String(reason).slice(0, 80),
      ...(cue ? { recallCueChars: cue.length } : {}),
      chain: selfChain
    });
    return { accepted: true, duplicate: false, id: followEvent.id };
  }

  return {
    run,
    useBMemory(bridge) {
      memoryMode = 'b';
      memoryBridge = bridge;
      focusProvider = () => bridge.focusProjection();
    },
    hydrate: hydratePending,
    pendingCount: () => pending.size,
    registerPending: entry => { if (entry?.correlationId) pending.set(entry.correlationId, entry); },
    queueSelfTurn,
    reflectNow: () => reflection?.processNow?.() ?? null,
    stages: LOOP_STAGES
  };
}

export function defaultDecide({
  event,
  memories = [],
  self = null,
  now = event?.at,
  fallbackText = DEFAULT_FALLBACK_TEXT
} = {}) {
  if (event?.type === 'tick') {
    const due = findDueMemory(memories, now);
    if (!due) return { intent: null, reason: 'no-follow-up-due' };
    const gate = careAllowed({ row: due, now, self });
    if (!gate.allowed) {
      return {
        intent: null,
        reason: 'care-below-threshold',
        activity: {
          kind: 'care-skipped',
          memoryId: due.id,
          score: gate.score,
          threshold: gate.threshold
        }
      };
    }
    return {
      intent: { type: 'send', to: 'owner', text: followUpText(due), replyTo: null, followUpMemoryId: due.id },
      reason: 'follow-up-due'
    };
  }
  if (event?.type !== 'owner-message') return { intent: null, reason: 'event-has-no-outgoing-action' };
  if (event.actor?.kind !== 'owner') return { intent: null, reason: 'not-owner' };
  if (event.actor?.authenticated !== true) return { intent: null, reason: 'owner-not-authenticated' };
  return {
    intent: {
      type: 'send',
      to: 'owner',
      text: fallbackText,
      replyTo: event.id
    },
    reason: 'default-owner-ack'
  };
}



