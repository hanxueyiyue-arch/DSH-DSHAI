// 从记忆层回填她说过的话（历史缺出站记录）。
//
// 来源：memory.json 里 kind=action 且正文是「我对…说：…」的记录
//      （那是记忆抽取链路当时保留下来的原话，时间用 occurredAt 近似）。
//
// 落盘：experience/<YYYY-MM>/<YYYY-MM-DD>.backfill.jsonl，独立文件不打乱主文件时序。
// 标记：backfilled=true、backfillSource='memory-action'、backfillNote 说明历史不完整。
// 幂等：id 固定为 backfill-speech-<memoryId>，重复执行不会重复写入。
//
// 用法：node scripts/backfill-speech.mjs --root <状态根> [--dry-run]

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const TZ_OFFSET_MINUTES = 480;
const args = process.argv.slice(2);
const root = (() => {
  const i = args.indexOf('--root');
  return i >= 0 ? args[i + 1] : null;
})();
const dryRun = args.includes('--dry-run');
if (!root) {
  console.error('  ✗ 需要 --root <状态根>');
  process.exit(2);
}

const dayKey = ms => new Date(Number(ms) + TZ_OFFSET_MINUTES * 60_000).toISOString().slice(0, 10);
const NOTE = '历史数据：原文来自记忆层 action 记录，时间用 occurredAt 近似；本日期之前的出站未做原始记录。';

const memoryPath = join(root, 'memory.json');
if (!existsSync(memoryPath)) {
  console.error('  ✗ 找不到 memory.json');
  process.exit(2);
}
const memory = JSON.parse(readFileSync(memoryPath, 'utf8'));
const rows = Array.isArray(memory.memories) ? memory.memories : [];

// 「我对用户说：<原话>」；正文里可能还带旧的「发送结果：…」尾巴，一并剥掉。
const SPEECH = /^我(?:对|跟|给)[^：:\n]{0,20}[说讲][：:]([\s\S]*?)(?:\n发送结果[：:][\s\S]*)?$/;

const expDir = join(root, 'experience');
const existingIds = new Set();
if (existsSync(expDir)) {
  for (const month of readdirSync(expDir, { withFileTypes: true })) {
    if (!month.isDirectory()) continue;
    const dir = join(expDir, month.name);
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.backfill.jsonl')) continue;
      for (const line of readFileSync(join(dir, file), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const id = JSON.parse(line)?.event?.id;
          if (id) existingIds.add(id);
        } catch { /* 损坏行跳过 */ }
      }
    }
  }
}

const byDay = new Map();
let skipped = 0;
for (const row of rows) {
  if (row?.kind !== 'action') continue;
  const at = Number(row?.occurredAt ?? row?.createdAt ?? NaN);
  if (!Number.isFinite(at)) { skipped += 1; continue; }
  const id = `backfill-speech-${row.id}`;
  if (existingIds.has(id)) { skipped += 1; continue; }
  const match = SPEECH.exec(String(row.content ?? '').trim());
  if (!match) continue;
  const text = match[1].trim();
  if (!text) continue;
  const day = dayKey(at);
  const record = {
    schema: 1,
    kind: 'event',
    receivedAt: Date.now(),
    backfilled: true,
    backfillSource: 'memory-action',
    backfillNote: NOTE,
    event: {
      id,
      type: 'speech-out',
      direction: 'out',
      at,
      actor: { kind: 'self' },
      payload: { text: text.slice(0, 2000), memoryId: row.id, source: 'backfill' }
    }
  };
  if (!byDay.has(day)) byDay.set(day, []);
  byDay.get(day).push(record);
}

let written = 0;
for (const [day, records] of [...byDay].sort()) {
  const dir = join(expDir, day.slice(0, 7));
  const file = join(dir, `${day}.backfill.jsonl`);
  if (!dryRun) {
    mkdirSync(dir, { recursive: true });
    const text = records.map(item => JSON.stringify(item)).join('\n') + '\n';
    // 幂等：同一文件重复执行时只追加新行（上面已按 id 过滤）。
    writeFileSync(file, existsSync(file) ? readFileSync(file, 'utf8') + text : text, 'utf8');
  }
  written += records.length;
}

console.log(dryRun ? '  [dry-run] 未写入' : `  ✓ 回填 ${written} 条她的话（${byDay.size} 天）`);
if (skipped > 0) console.log(`    跳过 ${skipped} 条（无时间或已回填）`);
if (!dryRun) console.log(`    写入 ${join(expDir, '<YYYY-MM>', '<YYYY-MM-DD>.backfill.jsonl')}`);
