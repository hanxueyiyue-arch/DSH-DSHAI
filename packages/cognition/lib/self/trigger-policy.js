// 自触发策略（2026-12-01）：反思批次去重、唤醒说明与检索线索分离。
//
// 背景：`onCommitted` 与 `maybeInitiateFromMemory` 是两个互不知情的入口，
// 同一次反思会被各排一轮；且 `queueSelfTurn` 的理由字符串会被 `wakeQueryOf`
// 直接当作召回词，于是"你想明白了一件事"这种无话题的空话成了检索线索。
//
// 本模块只做纯计算，不读写状态，方便夹具直接断言：
//   - planReflectionWake：一批一次，第一人称说明 + 独立标题线索
//   - planMemoryWake：通用"新记忆"路径的准入（先 staged，再批次去重，最后来源过滤）
//   - normalizeTitles：去重、去空、稳定顺序、有界

export const REFLECTION_KEY_PREFIX = 'reflection:';
export const RECALL_CUE_MAX = 200;
export const TITLE_MAX = 60;

export function reflectionKeyOf(batchId) {
  const id = typeof batchId === 'string' ? batchId.trim() : '';
  return id ? `${REFLECTION_KEY_PREFIX}${id}` : null;
}

/** 标题去重保序，逐条截断，整体不超过 RECALL_CUE_MAX。 */
export function normalizeTitles(input, { max = RECALL_CUE_MAX } = {}) {
  const seen = new Set();
  const out = [];
  let used = 0;
  for (const raw of Array.isArray(input) ? input : []) {
    const title = String(raw ?? '').trim().slice(0, TITLE_MAX);
    if (!title || seen.has(title)) continue;
    const cost = title.length + (out.length > 0 ? 1 : 0);
    if (used + cost > max) break;
    seen.add(title);
    out.push(title);
    used += cost;
  }
  return out;
}

/**
 * 一次反思批次是否该排一轮唤醒。
 * @returns {{queue:boolean, key:string|null, reason:string, recallCue:string|null, skipped?:string}}
 */
export function planReflectionWake({ batchId, titles, queuedKeys } = {}) {
  const key = reflectionKeyOf(batchId);
  const queued = queuedKeys instanceof Set ? queuedKeys : new Set(Array.isArray(queuedKeys) ? queuedKeys : []);
  const list = normalizeTitles(titles);

  if (key && queued.has(key)) {
    return { queue: false, key, reason: '', recallCue: null, skipped: 'batch-already-queued' };
  }
  // 没有可用标题的已提交批次：允许一次唤醒，但不构造通用检索词。
  const reason = list.length > 0
    ? `我想明白了一件事：${list.join('；')}`
    : '我想明白了一件事';
  const recallCue = list.length > 0 ? list.join('；') : null;
  return { queue: true, key, reason, recallCue };
}

const WAKE_KINDS = new Set(['fact', 'insight', 'inference', 'uncertain']);

/**
 * 通用「新记忆」入口的准入。顺序按 004：
 *   1) 先排除 staged（不排队，也不占用批次键）
 *   2) 反思派生条目交给 onCommitted，通用路径跳过
 *   3) 其余沿用现有来源过滤
 * @returns {{queue:boolean, reason?:string, skipped?:string}}
 */
export function planMemoryWake({ row, queuedKeys } = {}) {
  if (!row) return { queue: false, skipped: 'no-row' };
  if (row.status === 'staged') return { queue: false, skipped: 'staged' };

  const batchId = row?.source?.batchId;
  const key = reflectionKeyOf(batchId);
  const queued = queuedKeys instanceof Set ? queuedKeys : new Set(Array.isArray(queuedKeys) ? queuedKeys : []);
  if (key && queued.has(key)) return { queue: false, skipped: 'reflection-batch' };
  if (row?.kind === 'insight' && key) return { queue: false, skipped: 'reflection-derived' };

  // 来源过滤先于 kind：这样 observation / tool / action-result 能给出可读的跳过原因。
  if (row?.source?.level === 'action-result') return { queue: false, skipped: 'action-result' };
  if (row?.source?.level === 'observation') return { queue: false, skipped: 'observation' };
  if (row?.source?.channel === 'tool') return { queue: false, skipped: 'tool' };
  if (!WAKE_KINDS.has(row?.kind)) return { queue: false, skipped: 'kind' };

  const title = String(row?.title ?? '').trim().slice(0, TITLE_MAX);
  if (!title) return { queue: false, skipped: 'no-title' };
  // 2026-12-01 验收 005 §2-3：普通「新记忆」的理由**保持原样**，本次只改反思路径。
  return { queue: true, reason: `新记忆：${title}` };
}

/**
 * 反思批次的占用台账（可测的并发/重启语义）。
 * - reserve 是同步的：并发两路只有一路能拿到键；
 * - commit 后才持久化；release 用于入队被拒时撤销；
 * - 从持久数组重建后，同批仍会被拒绝（重启回放）。
 */
export class ReflectionWakeLedger {
  constructor(keys = []) {
    this.keys = new Set((Array.isArray(keys) ? keys : []).filter(k => typeof k === 'string' && k.startsWith(REFLECTION_KEY_PREFIX)));
  }

  has(key) { return Boolean(key) && this.keys.has(key); }

  reserve(key) {
    if (!key) return true; // 无批次号的旧路径不参与去重
    if (this.keys.has(key)) return false;
    this.keys.add(key);
    return true;
  }

  release(key) { if (key) this.keys.delete(key); }

  snapshot(limit = 64) { return [...this.keys].slice(-limit); }
}

/** 反思唤醒的稳定事件 ID：同批无论如何重排都是同一个 id，供事件日志去重。 */
export function selfTurnEventIdForWake({ batchId } = {}) {
  const key = reflectionKeyOf(batchId);
  return key ? `self-${key}`.replace(/[^\w:.-]/g, '-').slice(0, 120) : null;
}
