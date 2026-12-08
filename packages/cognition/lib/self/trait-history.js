// 倾向的 history（表述修订历史）截断：每条只留最近 12 条，
// 更早的移进 archive/personality-history-YYYY-MM.jsonl（保留记录，不丢）。
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { appendJsonl } from '../state/atomic.js';

export const HISTORY_KEEP = 12;

export function trimTraitHistory(items, { limit = HISTORY_KEEP } = {}) {
  const list = Array.isArray(items) ? items : [];
  const dropped = [];
  const next = list.map(item => {
    const history = Array.isArray(item?.history) ? item.history : [];
    if (history.length <= limit) return item;
    const cut = history.slice(0, history.length - limit);
    const kept = history.slice(-limit);
    dropped.push({
      traitId: item.id ?? null,
      label: item.label ?? null,
      rows: cut
    });
    return { ...item, history: kept, historyArchived: (Number(item.historyArchived) || 0) + cut.length };
  });
  return { items: next, dropped };
}

export async function appendTraitHistoryArchive(dataDir, dropped, { now = Date.now() } = {}) {
  if (!Array.isArray(dropped) || dropped.length === 0) return 0;
  const d = new Date(now);
  const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  const dir = join(dataDir, 'archive');
  await mkdir(dir, { recursive: true });
  const file = join(dir, `personality-history-${month}.jsonl`);
  let count = 0;
  for (const row of dropped) {
    await appendJsonl(file, {
      schema: 1,
      kind: 'personality-history',
      at: now,
      traitId: row.traitId,
      label: row.label,
      rows: row.rows
    });
    count += row.rows.length;
  }
  return count;
}
