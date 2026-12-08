// 字幕窗口：从官方字幕里取 [from,to] 这一段，并算出「覆盖率」。
//
// 为什么要有覆盖率（2026-11-29 讨论定下的设计）：
// - 有的视频根本没字幕；
// - 有字幕也可能不全 / 被截断（B 站 AI 字幕常见，她也自己汇报过截断）。
// 所以 watch 不能「有字幕就用字幕」，而要按覆盖率决定：
//   覆盖 ≥ 85%（默认）→ 用字幕（便宜、通常更准）；
//   低于阈值 → 交给 ASR，保证整窗都有内容，并把覆盖率如实报出来。
//
// 本文件只做取数与计算，不跑模型；网络调用都走 client（白名单/限大小在 client 里）。

import { normalizeSubtitleBody, pickSubtitleTrack } from './subtitles.js';

/** 把若干区间裁到 [from,to] 后求并集长度（处理字幕重叠/嵌套）。 */
export function unionSeconds(items, from, to) {
  const start = Math.max(0, Number(from) || 0);
  const end = Math.max(start, Number(to) || start);
  const rows = (Array.isArray(items) ? items : [])
    .map(row => ({ a: Math.max(start, Number(row.from) || 0), b: Math.min(end, Number(row.to) || 0) }))
    .filter(row => row.b > row.a)
    .sort((x, y) => x.a - y.a);
  let total = 0;
  let cursor = null;
  for (const row of rows) {
    if (!cursor) { cursor = { a: row.a, b: row.b }; continue; }
    if (row.a <= cursor.b) { cursor.b = Math.max(cursor.b, row.b); continue; }
    total += cursor.b - cursor.a;
    cursor = { a: row.a, b: row.b };
  }
  if (cursor) total += cursor.b - cursor.a;
  return total;
}

/**
 * 取字幕窗口。
 * @returns {{available:boolean, reason:string|null, lang:string|null, trackCount:number,
 *            items:Array<{from:number,to:number,text:string}>, coverage:number, seconds:number}}
 */
export function subtitleWindowFromBody(body, { from = 0, to = 0, lang = null } = {}) {
  const start = Math.max(0, Number(from) || 0);
  const end = Math.max(start, Number(to) || start);
  const normalized = normalizeSubtitleBody(body, { lang });
  const items = normalized.items
    .filter(row => row.to > start && row.from < end)
    .map(row => ({
      from: +Math.max(start, row.from).toFixed(2),
      to: +Math.min(end, row.to).toFixed(2),
      text: row.text,
    }))
    .filter(row => row.to > row.from && row.text);
  const seconds = unionSeconds(items, start, end);
  const coverage = end > start ? +(seconds / (end - start)).toFixed(3) : 0;
  return {
    available: items.length > 0,
    reason: items.length > 0 ? null : (normalized.reason ?? 'SUBTITLE_EMPTY'),
    lang: normalized.lang ?? lang ?? null,
    trackCount: normalized.items.length,
    items,
    coverage,
    seconds: +seconds.toFixed(2),
  };
}

/**
 * 从 B 站取一条视频的官方字幕，切出窗口。
 * 失败不抛（除非被取消），返回 {available:false, reason}，让调用方自然回退 ASR。
 */
export async function readSubtitleWindow({
  client, bvid, cid, from = 0, to = 0, signal, credentials = null,
} = {}) {
  const start = Math.max(0, Number(from) || 0);
  const end = Math.max(start, Number(to) || start);
  try {
    const page = await client.player(bvid, cid, signal, credentials);
    const track = pickSubtitleTrack(page?.subtitles);
    if (!track) {
      return {
        available: false, reason: 'SUBTITLE_EMPTY', lang: null, trackCount: 0,
        items: [], coverage: 0, seconds: 0,
      };
    }
    const body = await client.subtitleBody(track.url, signal);
    const window = subtitleWindowFromBody(body, { from: start, to: end, lang: track.lan });
    return {
      ...window,
      trackCount: (page?.subtitles ?? []).length,
      langDoc: track.lanDoc ?? null,
      partial: window.coverage < 0.85,
    };
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    return {
      available: false,
      reason: String(error?.code ?? error?.message ?? 'SUBTITLE_FETCH_FAILED').slice(0, 60),
      lang: null, trackCount: 0, items: [], coverage: 0, seconds: 0,
    };
  }
}
