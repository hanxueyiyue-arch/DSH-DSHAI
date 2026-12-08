// 宿主模型提议器：把 DSH 的决策模型接成 A 的候选来源。
// 兼容三种输出：结构化 intent、JSON 文本、中文短句（做/休息/N 分钟后再看）。
import { buildCatalog } from '../capability/catalog.js';
import { normalizeModelOutput } from '../ports/model.js';

export function normalizeHostDecision(decision) {
  if (decision == null) return { action: 'rest' };
  if (typeof decision === 'string') return parseText(decision);
  if (typeof decision === 'object') {
    const intent = decision.intent ?? (Array.isArray(decision.intents) ? decision.intents[0] : null);
    if (intent) {
      if (intent.type === 'invoke' && intent.tool) {
        return { action: 'act', tool: intent.tool, args: intent.args ?? {}, goalText: intent.reason ?? intent.goalText ?? '主动做事' };
      }
      if (intent.type === 'rest' || intent.type === 'none') return { action: 'rest', reviewMinutes: minutesOf(intent.reviewMinutes ?? decision.reviewMinutes) };
    }
    const direct = decision.action;
    if (direct === 'act' && decision.tool) return { action: 'act', id: decision.id, tool: decision.tool, args: decision.args ?? {}, goalText: decision.goalText ?? '主动做事' };
    if (direct === 'invoke' && decision.tool) return { action: 'act', tool: decision.tool, args: decision.args ?? {}, goalText: decision.reason ?? '主动做事' };
    if (direct === 'rest') return { action: 'rest', reviewMinutes: minutesOf(decision.reviewMinutes) };
    if (direct === 'delay') return { action: 'rest', reviewMinutes: minutesOf(decision.delayMinutes) };
    if (typeof direct === 'string') return { action: 'rest' };
    for (const key of ['text', 'reply', 'message', 'content', 'output']) {
      if (typeof decision[key] === 'string') return parseText(decision[key]);
    }
  }
  return { action: 'rest' };
}

function minutesOf(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(360, n) : undefined;
}

function parseText(text) {
  const raw = String(text ?? '').trim();
  const fenced = raw.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  try {
    const parsed = JSON.parse(fenced);
    if (parsed && typeof parsed === 'object') return normalizeHostDecision(parsed);
  } catch { /* 不是 JSON，按短句处理 */ }
  const rest = raw.match(/^(?:这轮\s*)?(?:先\s*)?休息(?:[，,、\s]*(\d+)\s*(?:分钟|分|min)\s*后再?看)?[。！!]?$/i);
  if (rest) return { action: 'rest', reviewMinutes: minutesOf(rest[1]) };
  const invoke = raw.match(/^(?:去做|继续|看看|查一下|看视频|行动|开始)[，,、\s]+(?:tool|工具)\s*[:：]\s*([a-zA-Z0-9_.-]+)[。！!]?$/i);
  if (invoke) return { action: 'act', tool: invoke[1], args: {}, goalText: raw.slice(0, 40) };
  return { action: 'rest' };
}

export function createHostAProposer({ model, capabilityProvider, now = () => Date.now() } = {}) {
  if (typeof model !== 'function') return null;
  return async ({ focus = null, now: at = now() } = {}) => {
    const event = {
      id: `a-propose-${at}`,
      type: 'self-turn',
      at,
      actor: { kind: 'self' },
      payload: { source: 'a-proactive' }
    };
    const tools = buildCatalog(capabilityProvider?.()).items.filter(item => item.executable);
    let decision;
    try {
      decision = await model({
        event,
        allowedActions: ['invoke', 'delay', 'silence'],
        recall: { items: [] },
        cues: [],
        affect: null,
        drives: null,
        self: null,
        focus,
        capabilities: tools.map(({ tool, args, description, readOnly, selfService }) => ({ tool, args, description, readOnly, selfService })),
        memories: [],
        activities: [],
        episodes: [],
        recent: [],
        openLoops: Array.isArray(focus?.unfinished) ? focus.unfinished : [],
        insights: [],
        diary: null,
        traits: null,
        speakHabits: [],
        now: at,
        timeZone: '',
        fallbackText: '',
        due: [],
        skills: null,
        pendingSearch: [],
        nextTools: [],
        roundState: null,
        diaryMaterial: null,
        ownerLists: null,
        evolvedPersona: [],
        associatedRecall: null
      }, { acceptPlainText: true });
    } catch {
      return { action: 'rest' };
    }
    const proposal = normalizeHostDecision(decision);
    if (proposal.action !== 'act') return proposal;
    const checked = normalizeModelOutput(
      { action: 'invoke', tool: proposal.tool, args: proposal.args },
      {
        allowedActions: ['invoke'],
        allowedTools: tools.map(item => item.tool),
        allowedArgsByTool: Object.fromEntries(tools.map(item => [item.tool, item.argsKeys]))
      }
    );
    return checked.ok ? { ...proposal, args: checked.output.args } : { action: 'rest' };
  };
}
