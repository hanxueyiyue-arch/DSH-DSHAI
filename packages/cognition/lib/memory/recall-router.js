// D4 分层召回路由（2026-12-01）
//
// 三种查询方式，按问题意图走不同层级与预算：
//   平时回想大意 → L3/L2（主旨、认知），预算最小
//   追问时补细节 → L1/L2/L3（情景细节），预算放宽
//   查证时读原话 → 不注入记忆，交给 history.query 的 ref 精确读取（L0）
//
// 默认关闭（config.recall.router = true 才启用），确保既有召回行为不变。
import { recallP4 } from './recall-p4.js';
import { applyLayering } from './layering.js';

export const RECALL_INTENTS = Object.freeze(['gist', 'detail', 'verbatim']);

const VERBATIM_CUE = /(原话|原句|原原本本|一字不差|逐字|你当时怎么(?:说|讲)|我说过的原话|原话是)/;
const DETAIL_CUE = /(细节|具体|详细|哪一段|怎么做的|后来呢|再细说)/;

/** 从问题里判断意图；判定不了按"回想大意"。 */
export function detectIntent(cue) {
  const text = String(cue ?? '');
  if (VERBATIM_CUE.test(text)) return 'verbatim';
  if (DETAIL_CUE.test(text)) return 'detail';
  return 'gist';
}

export const RECALL_PLANS = Object.freeze({
  gist: { mode: 'memory', layers: ['L2', 'L3'], limit: 5, maxChars: 800 },
  detail: { mode: 'memory', layers: ['L1', 'L2', 'L3'], limit: 8, maxChars: 1400 },
  verbatim: { mode: 'verbatim', layers: [], limit: 0, maxChars: 0 }
});

/** 从原话类问题里抽检索词：去掉"原话/是什么/吗"等套话与语气词，取最长的实义片段。 */
export function extractKeyword(cue) {
  const stripped = String(cue ?? '')
    .replace(VERBATIM_CUE, ' ')
    .replace(/(是什么|说了什么|说的什么|吗|呢|吧|呀|？|\?)/g, ' ')
    .replace(/[，。；：、,.!;:]/g, ' ');
  const parts = stripped.split(/\s+/).map(item => item.replace(/[的了啊哦]+$/g, '').trim()).filter(Boolean);
  parts.sort((a, b) => b.length - a.length);
  return (parts[0] ?? String(cue ?? '').trim()).slice(0, 40);
}

/** 计划：意图 + 预算 + 层级；verbatim 只给查询线索，不注入记忆。 */
export function planRecall({ cue, intent }) {
  const detected = RECALL_INTENTS.includes(intent) ? intent : detectIntent(cue);
  const plan = RECALL_PLANS[detected];
  return {
    intent: detected,
    ...plan,
    ...(detected === 'verbatim' ? { query: { keyword: extractKeyword(cue), scope: 'chat' } } : {})
  };
}

const layerOf = row => {
  const hasLayer = ['L0', 'L1', 'L2', 'L3'].includes(row?.traceLevel);
  return hasLayer ? row.traceLevel : applyLayering(row).traceLevel;
};

/**
 * 按意图召回。verbatim 返回空 items + plan.query，由调用方走 history.query。
 * 旧行没有 traceLevel 时用只读补齐分类，不改原数据。
 */
export function recallForIntent(rows, cue, { now = Date.now(), drives = null, intent, params = null } = {}) {
  const plan = planRecall({ cue, intent });
  if (plan.mode === 'verbatim') {
    return { intent: plan.intent, mode: 'verbatim', items: [], plan, cue: plan.query };
  }
  const allow = new Set(plan.layers);
  const candidates = (Array.isArray(rows) ? rows : []).filter(row => allow.has(layerOf(row)));
  const recalled = recallP4(candidates, cue, {
    now,
    ...(drives ? { drives } : {}),
    limit: plan.limit,
    maxChars: plan.maxChars,
    ...(params ? { params } : {})
  });
  // mode 用意图名（gist/detail），便于回忆审计区分"这次回忆取的是哪一层"。
  return { intent: plan.intent, mode: plan.intent, items: recalled.items, plan, channels: recalled.channels, cue: recalled.cue };
}
