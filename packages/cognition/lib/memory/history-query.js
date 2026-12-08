// 翻记录：纯函数，输入事件台账记录，输出可注入的结果 + 新状态。
//
// 与 store/service 解耦，测试可以直接喂合成数据。
//
// 语义（用户拍板的 B 方案）：
//   - 只给日期：那天全部，按时间间隔分组（先给全貌）
//   - 只给关键字：全时段由近到远
//   - 两个都给：当天全貌，命中的段落排前面
//
// 三种重查模式（解决"把想要的排除掉了"）：
//   reshow 默认，不排除，标 seenBefore
//   retry  排除已展示；候选不足 minBackfill 条时回补（宁可重复也不让她无话可说）
//   more   排除已展示、不回补，翻完就 exhausted
//
// D4（2026-12-01）：原文引用契约
//   - 关键词在**已落盘全文**上匹配，命中靠后时摘录取匹配位置附近；
//   - 条目带 `ref: {kind:'experience-event', eventId}`，预算计入 ref 与摘录；
//   - 同一函数支持 `{ref, offset}` 精确读取逐字原文，不推进搜索进度。
import { dayKey } from '../state/paths.js';

export const HISTORY_DEFAULTS = Object.freeze({
  gapMs: 30 * 60_000,        // 超过 30 分钟算新一轮话题
  idleResetMs: 30 * 60_000,  // 会话空闲 30 分钟重置已展示
  defaultLimit: 8,
  maxLimit: 12,
  maxChars: 1400,
  minBackfill: 3,
  maxShownIds: 500,
  keywordChars: 40,
  textChars: 120,
  refReadChars: 1200         // 按引用读取时单次返回的上限（字符）
});

const TZ = 8 * 3600e3;

function clockText(at) {
  return new Date(at + TZ).toISOString().slice(11, 16);
}

/** 取有界摘录：命中靠后时以命中位置为中心，两端省略号。 */
export function excerptNear(text, index, max = HISTORY_DEFAULTS.textChars) {
  const full = String(text ?? '');
  if (full.length <= max) return full;
  const at = Number.isInteger(index) && index >= 0 ? index : 0;
  const head = at > max / 2;
  const tail = at >= max / 2;
  const budget = Math.max(1, max - (head ? 1 : 0) - (tail ? 1 : 0));
  let start = Math.max(0, at - Math.floor(budget / 2));
  let end = Math.min(full.length, start + budget);
  start = Math.max(0, end - budget);
  end = Math.min(full.length, start + budget);
  return `${start > 0 ? '…' : ''}${full.slice(start, end)}${end < full.length ? '…' : ''}`;
}

/** 把一条 experience 记录压成可查询的条目；不是"人说的话/做的事"就返回 null。 */
export function toHistoryItem(record, { textChars = HISTORY_DEFAULTS.textChars } = {}) {
  const event = record?.event;
  if (!event || !Number.isFinite(Number(event.at))) return null;
  const channel = event.channel || event.source?.platform || 'bili-dm';
  let dir = null;
  let text = '';
  if (event.type === 'owner-message') { dir = 'in'; text = String(event.payload?.text ?? ''); }
  else if (event.type === 'speech-out') { dir = 'out'; text = String(event.payload?.text ?? ''); }
  else if (event.type === 'speech-blocked') { dir = 'none'; text = String(event.payload?.reason ?? ''); }
  else if (event.type === 'tool-call') { dir = 'act'; text = String(event.payload?.tool ?? ''); }
  else if (event.type === 'tool-result') {
    dir = 'act';
    text = `${event.payload?.intentType ?? 'tool'}${event.payload?.ok === false ? '（失败）' : ''}`;
  } else {
    return null;
  }
  if (!String(text).trim()) return null;
  const id = String(event.id ?? '');
  return {
    id,
    ref: id ? { kind: 'experience-event', eventId: id } : null,
    at: Number(event.at),
    dir,
    fullText: String(text),
    text: excerptNear(text, 0, textChars),
    trimmed: String(text).length > textChars,
    channel,
    backfilled: record?.backfilled === true
  };
}

function inScope(item, scope) {
  if (scope === 'chat') return item.dir === 'in' || item.dir === 'out';
  if (scope === 'action') return item.dir === 'act';
  return true;
}

const okError = (code, message) => ({ ok: false, error: { code, message } });

/** 事件身份：通道 + 时间 + 方向 + 正文；用于"相同副本合并 / 同 ID 冲突"的统一判断。 */
function identityOf(item) {
  return `${item.channel}|${item.at}|${item.dir}|${item.fullText}`;
}

/**
 * 按引用精确读取：ref 指定事件，date/keyword/翻页不参与定位。
 * 遵守 channel/scope 边界；相同副本合并，同 ID 冲突返回 ambiguous。
 */
function readByRef(records, options, context, defaults) {
  const ref = options?.ref;
  if (!ref || typeof ref !== 'object' || ref.kind !== 'experience-event'
    || typeof ref.eventId !== 'string' || ref.eventId.trim() === '') {
    return { result: okError('history-ref-invalid', '引用格式无效') };
  }
  const eventId = ref.eventId.trim();
  const channelFilter = typeof options.channel === 'string' && options.channel.trim() ? options.channel.trim() : '';
  const scope = ['chat', 'action', 'all'].includes(options.scope) ? options.scope : 'chat';

  const hits = [];
  for (const record of records) {
    if (String(record?.event?.id ?? '') !== eventId) continue;
    const item = toHistoryItem(record, { textChars: defaults.textChars });
    if (!item) continue;
    if (channelFilter && item.channel !== channelFilter) continue;
    if (!inScope(item, scope)) continue;
    hits.push(item);
  }
  if (hits.length === 0) return { result: okError('history-ref-not-found', '没有找到这条记录') };

  const unique = new Map();
  for (const item of hits) unique.set(identityOf(item), item);
  if (unique.size > 1) {
    return { result: okError('history-ref-ambiguous', '同一 ID 存在内容或来源冲突，无法唯一确认') };
  }
  const item = [...unique.values()][0];
  const rawOffset = Number(options.offset);
  const offset = Number.isInteger(rawOffset) && rawOffset > 0 ? rawOffset : 0;
  const text = item.fullText.slice(offset, offset + defaults.refReadChars);
  const nextOffset = offset + text.length < item.fullText.length ? offset + text.length : null;
  return {
    result: {
      ok: true,
      mode: 'ref',
      item: {
        ref: item.ref,
        at: item.at,
        time: `${dayKey(item.at)} ${clockText(item.at)}`,
        dir: item.dir,
        channel: item.channel,
        text,
        offset,
        nextOffset,
        ...(item.backfilled ? { backfilled: true } : {})
      }
    }
  };
}

export function queryHistory(records = [], options = {}, context = {}) {
  const defaults = { ...HISTORY_DEFAULTS, ...(context.defaults ?? {}) };
  const now = Number.isFinite(context.now) ? context.now : Date.now();
  const state = context.state && typeof context.state === 'object' ? context.state : { schema: 1, sessions: {} };

  // 按引用读取：不参与搜索的日期/关键字/翻页状态。
  if (options?.ref !== undefined) {
    const { result } = readByRef(records, options, context, defaults);
    return { result, state };
  }

  const channelFilter = typeof options.channel === 'string' && options.channel.trim() ? options.channel.trim() : '';
  const dateFilter = typeof options.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(options.date.trim()) ? options.date.trim() : '';
  const keyword = typeof options.keyword === 'string' ? options.keyword.trim().slice(0, defaults.keywordChars) : '';
  const limit = Math.min(Math.max(Number(options.limit) || defaults.defaultLimit, 1), defaults.maxLimit);
  const mode = ['reshow', 'retry', 'more'].includes(options.mode) ? options.mode : 'reshow';
  const scope = ['chat', 'action', 'all'].includes(options.scope) ? options.scope : 'chat';

  // 同 ID 冲突检测：相同副本合并，冲突的整组不进搜索结果。
  const byId = new Map();
  const ambiguous = new Set();
  let items = [];
  for (const record of records) {
    const item = toHistoryItem(record, { textChars: defaults.textChars });
    if (!item) continue;
    if (!item.id) {
      // 没有稳定 ID 的记录不签发引用，但仍可按内容展示。
      items.push(item);
      continue;
    }
    const prev = byId.get(item.id);
    if (prev) {
      // 身份一致 = 相同副本（合并）；否则同 ID 冲突（整组不进结果）。
      if (identityOf(prev) !== identityOf(item)) ambiguous.add(item.id);
      continue;
    }
    byId.set(item.id, item);
  }
  items = items.concat([...byId.values()].filter(item => !ambiguous.has(item.id)));

  if (channelFilter) items = items.filter(item => item.channel === channelFilter);
  items = items.filter(item => inScope(item, scope));
  if (dateFilter) items = items.filter(item => dayKey(item.at) === dateFilter);

  const kw = keyword.toLowerCase();
  const matchAt = item => {
    if (!kw) return 0;
    const idx = item.fullText.toLowerCase().indexOf(kw);
    return idx;
  };
  const isMatch = item => (kw ? matchAt(item) >= 0 : true);
  const matched = items.filter(isMatch).map(item => ({ ...item, matchIndex: matchAt(item) })).sort((a, b) => b.at - a.at);
  const unmatched = items.filter(item => !isMatch(item)).sort((a, b) => b.at - a.at);
  // 日期 + 关键字：命中的排前面，其余按时间补在后面（先给全貌）；
  // 只给一边时就是普通的时间倒序过滤。
  const pool = dateFilter && kw ? [...matched, ...unmatched] : matched;

  // 会话状态：换查询条件或空闲超时都算新会话。
  const key = `${channelFilter || '*'}|${dateFilter}|${kw}|${scope}`;
  const sessions = state.sessions && typeof state.sessions === 'object' ? state.sessions : (state.sessions = {});
  const previous = sessions[key];
  const fresh = !previous || now - Number(previous.at ?? 0) > defaults.idleResetMs;
  const shown = fresh ? new Set() : new Set(Array.isArray(previous.shownIds) ? previous.shownIds : []);
  if (fresh) sessions[key] = { at: now, shownIds: [] };

  let candidates = pool;
  let exhausted = false;
  if (mode === 'retry' || mode === 'more') {
    candidates = pool.filter(item => !shown.has(item.id));
    exhausted = candidates.length === 0;
    if (mode === 'retry' && candidates.length < defaults.minBackfill) {
      const back = pool.filter(item => shown.has(item.id)).slice(0, defaults.minBackfill - candidates.length);
      candidates = [...candidates, ...back];
    }
  }

  const picked = [];
  let chars = 0;
  let truncated = false;
  for (const item of candidates) {
    if (picked.length >= limit) { truncated = true; break; }
    const entry = {
      at: item.at,
      time: `${dayKey(item.at)} ${clockText(item.at)}`,
      dir: item.dir,
      text: excerptNear(item.fullText, item.matchIndex ?? 0, defaults.textChars),
      ...(item.ref ? { ref: item.ref } : {}),
      ...(item.backfilled ? { backfilled: true } : {}),
      ...(shown.has(item.id) ? { seenBefore: true } : {})
    };
    // 预算计入 ref 与摘录；首条同样受约束。
    const cost = JSON.stringify(entry).length + 1;
    if (chars + cost > defaults.maxChars) { truncated = true; break; }
    picked.push({ ...entry, id: item.id });
    chars += cost;
  }

  // 日期查询额外给"时间分段"：本地产物，不调模型、不另存摘要。
  let groups = null;
  if (dateFilter) {
    const sorted = pool.slice().sort((a, b) => a.at - b.at);
    const buckets = [];
    let current = null;
    for (const item of sorted) {
      if (!current || item.at - current.last > defaults.gapMs) {
        current = { from: item.at, last: item.at, count: 0, firstLine: item.fullText.slice(0, 60) };
        buckets.push(current);
      }
      current.last = item.at;
      current.count += 1;
    }
    groups = buckets.reverse().map(bucket => ({
      from: `${dayKey(bucket.from)} ${clockText(bucket.from)}`,
      to: clockText(bucket.last),
      count: bucket.count,
      firstLine: bucket.firstLine
    }));
  }

  // 记录已展示：只记实际返回的条目；被预算截掉的下一轮还能再出现。
  const session = sessions[key];
  const shownIds = new Set(Array.isArray(session.shownIds) ? session.shownIds : []);
  for (const item of picked) if (item.id) shownIds.add(item.id);
  session.shownIds = [...shownIds].slice(-defaults.maxShownIds);
  session.at = now;

  const result = {
    ok: true,
    total: pool.length,
    returned: picked.length,
    chars,
    limit,
    mode,
    scope,
    ...(channelFilter ? { channel: channelFilter } : {}),
    ...(dateFilter ? { date: dateFilter } : {}),
    ...(kw ? { keyword } : {}),
    truncated,
    exhausted,
    ...(ambiguous.size > 0 ? { ambiguous: ambiguous.size } : {}),
    ...(groups ? { groups } : {}),
    hint: truncated
      ? '已按预算截断：缩小日期范围或换更具体的关键字。'
      : exhausted
        ? '这个查询已经翻完了；可以换关键字、或放宽日期重来。'
        : null,
    items: picked.map(({ id, ...rest }) => rest)
  };

  return { result, state };
}
