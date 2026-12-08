// 台账分文件布局：月目录 + 日文件 + 同日分片。
//
// 设计依据（DESIGN-EXPERIENCE-LEDGER-2026-11-28.md R6/R7）：
//   <dir>/<YYYY-MM>/<YYYY-MM-DD>.jsonl            当天第一份
//   <dir>/<YYYY-MM>/<YYYY-MM-DD>-2.jsonl          同日超过单份上限后的分片
//   <dir>/<YYYY-MM>/<YYYY-MM-DD>.backfill.jsonl   历史回填
//   <dir>/<YYYY-MM>.jsonl                         旧布局（迁移期兼容读取）
//
// 时区固定北京时间（UTC+8）：跨日归属按事件的开始时刻 at 计算，
// 与 journal-store 的 PROJECT_TZ_OFFSET_MINUTES 保持一致。

import { join } from 'node:path';
import { readdir, stat } from 'node:fs/promises';

export const TZ_OFFSET_MINUTES = 480;

/** 单个日文件上限；超过就开 -2、-3 分片，绝不原地截断。 */
export const DAILY_CHUNK_BYTES = 5 * 1024 * 1024;
export const DAILY_MAX_PART = 99;

const pad = n => String(n).padStart(2, '0');

/** 事件属于哪一天：YYYY-MM-DD（北京时间）。 */
export function dayKey(at) {
  const t = Number.isFinite(Number(at)) ? Number(at) : Date.now();
  return new Date(t + TZ_OFFSET_MINUTES * 60_000).toISOString().slice(0, 10);
}

/** 事件属于哪一月：YYYY-MM（北京时间）。 */
export function monthKey(at) {
  return dayKey(at).slice(0, 7);
}

/** 某一天的目录：<dir>/<YYYY-MM>。 */
export function monthDir(dir, at) {
  return join(dir, monthKey(at));
}

/**
 * 某一天的分片文件路径。
 * part<=1 → <day>.jsonl；part>1 → <day>-<part>.jsonl；tag 附加在日名之后。
 */
export function dailyFile(dir, at, { part = 1, tag = '' } = {}) {
  const day = dayKey(at);
  const suffix = tag ? `.${tag}` : '';
  const name = part <= 1 ? `${day}${suffix}.jsonl` : `${day}-${part}${suffix}.jsonl`;
  return join(dir, day.slice(0, 7), name);
}

/**
 * 收集目录下全部 jsonl，含月子目录与旧布局（根目录直接放的 `YYYY-MM.jsonl`）。
 *
 * 返回 [{ rel, path }]，rel 形如 `2026-11/2026-11-28.jsonl` 或 `2026-11.jsonl`，
 * 字典序即时间序（YYYY-MM-DD 的字典序等于时间序）。
 */
export async function listJsonlFiles(dir) {
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!/^\d{4}-\d{2}$/.test(entry.name)) continue;
      let inner = [];
      try {
        inner = await readdir(full, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const file of inner) {
        if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
        out.push({ rel: `${entry.name}/${file.name}`, path: join(full, file.name) });
      }
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push({ rel: entry.name, path: full });
    }
  }
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

/**
 * 选一个能放下的分片：同一天从 1 开始，超过单份上限就递增。
 * 不删除、不截断已有记录。
 */
export async function pickPart(dir, at, bytes, { tag = '', limitBytes = DAILY_CHUNK_BYTES, maxPart = DAILY_MAX_PART } = {}) {
  for (let part = 1; part <= maxPart; part += 1) {
    const file = dailyFile(dir, at, { part, tag });
    const info = await stat(file).catch(() => null);
    if (!info) return file;
    if (info.size + bytes + 1 <= limitBytes) return file;
  }
  throw Object.assign(new Error('同一天分片过多'), { code: 'chunk-limit', detail: dayKey(at) });
}

/** 月份目录里的日文件数量（验收/健康检查用）。 */
export async function countDailyFiles(dir) {
  const files = await listJsonlFiles(dir);
  return files.length;
}

export { pad };
