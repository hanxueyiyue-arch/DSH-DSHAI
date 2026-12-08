// 把旧布局迁移到「月目录 + 日文件」。
//
// 旧：
//   <root>/experience/2026-11.jsonl
//   <root>/trace/2026-11.jsonl
//   <root>/activity/2026-11.jsonl
//   <root>/documents/diary/2026-11-28-d-xxxx.md
//   <root>/skills/tool-usage.json
//
// 新：
//   <root>/experience/2026-11/2026-11-28.jsonl   （单份超 5 MB 就 -2）
//   <root>/trace/2026-11/2026-11-28.jsonl
//   <root>/activity/2026-11/2026-11-28.jsonl
//   <root>/documents/diary/2026-11/2026-11-28-d-xxxx.md
//   <root>/catalog/tool-usage.json
//   旧文件整体移到 <dir>/legacy/ 留档，不删除。
//
// 安全：先备份 → 逐行按内容哈希校验（拆前后每行必须一一对应）→ 通过才移原件。
// 用法：node scripts/migrate-daily.mjs --root <状态根> [--dry-run]

import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, copyFileSync, renameSync, rmdirSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { createHash } from 'node:crypto';

const TZ_OFFSET_MINUTES = 480;
const CHUNK = 5 * 1024 * 1024;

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
const sha = text => createHash('sha256').update(text, 'utf8').digest('hex');
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const backupDir = join(dirname(root), `migrate-daily-${stamp}`);

const report = { split: [], diary: [], skills: null, errors: [] };

function linesOf(text) {
  return text.split('\n').filter(line => line.trim());
}

function atOfLine(rel, line) {
  try {
    const row = JSON.parse(line);
    if (rel.startsWith('trace')) return Number(row?.at);
    if (rel.startsWith('experience')) return Number(row?.event?.at ?? row?.receivedAt);
    if (rel.startsWith('activity')) return Number(row?.at);
    return NaN;
  } catch {
    return NaN;
  }
}

/** 拆一个按月文件到日文件，返回 { lines, outFiles } 并做逐行哈希校验。 */
function splitMonthly(dir, relName) {
  const name = basename(relName);
  const file = join(dir, name);
  const text = readFileSync(file, 'utf8');
  const lines = linesOf(text);
  const byDay = new Map();
  const unparsed = [];
  for (const line of lines) {
    const at = atOfLine(relName, line);
    if (!Number.isFinite(at)) { unparsed.push(line); continue; }
    const day = dayKey(at);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(line);
  }
  // 无法解析时间戳的行不猜：留在原文件，报告出来人工处理。
  if (unparsed.length > 0) {
    report.errors.push({ file: relName, reason: 'unparsed-at', count: unparsed.length });
    return null;
  }

  const written = [];
  for (const [day, rows] of [...byDay].sort()) {
    const monthDir = join(dir, day.slice(0, 7));
    if (!dryRun) mkdirSync(monthDir, { recursive: true });
    let part = 1;
    let buffer = [];
    let bytes = 0;
    const flush = () => {
      if (buffer.length === 0) return;
      const name2 = part <= 1 ? `${day}.jsonl` : `${day}-${part}.jsonl`;
      const full = join(monthDir, name2);
      if (!dryRun) writeFileSync(full, buffer.join('\n') + '\n', 'utf8');
      written.push({ path: full, lines: buffer.length });
      part += 1;
      buffer = [];
      bytes = 0;
    };
    for (const row of rows) {
      const size = Buffer.byteLength(row) + 1;
      if (bytes + size > CHUNK) flush();
      buffer.push(row);
      bytes += size;
    }
    flush();
  }

  // 校验：拆出来的行集合必须与原文件完全一致（按哈希多重集比较）。
  const before = lines.map(sha).sort();
  const after = [];
  for (const item of written) {
    if (dryRun) continue;
    after.push(...linesOf(readFileSync(item.path, 'utf8')).map(sha));
  }
  if (!dryRun) {
    after.sort();
    const same = before.length === after.length && before.every((h, i) => h === after[i]);
    if (!same) {
      report.errors.push({ file: relName, reason: 'hash-mismatch', before: before.length, after: after.length });
      return null;
    }
  }
  report.split.push({ file: relName, lines: lines.length, days: byDay.size, files: written.length });
  return { file, written };
}

function migrateLedger(dirName) {
  const dir = join(root, dirName);
  if (!existsSync(dir)) return;
  const monthly = readdirSync(dir).filter(name => /^\d{4}-\d{2}\.jsonl$/.test(name));
  for (const name of monthly) {
    const result = splitMonthly(dir, `${dirName}/${name}`);
    if (!result || dryRun) continue;
    // 留档：原件移动到 legacy/
    const legacyDir = join(dir, 'legacy');
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(backupDir, { recursive: true });
    copyFileSync(result.file, join(backupDir, `${dirName}-${name}`));
    renameSync(result.file, join(legacyDir, name));
  }
}

function migrateDiary() {
  const dir = join(root, 'documents', 'diary');
  if (!existsSync(dir)) return;
  const files = readdirSync(dir, { withFileTypes: true }).filter(item => item.isFile() && item.name.endsWith('.md'));
  const moved = [];
  for (const item of files) {
    const match = /^(\d{4}-\d{2}-\d{2})-(.+\.md)$/.exec(item.name);
    if (!match) continue;
    const day = match[1];
    const monthDir = join(dir, day.slice(0, 7));
    const target = join(monthDir, item.name);
    if (existsSync(target)) {
      report.errors.push({ file: item.name, reason: 'target-exists' });
      continue;
    }
    if (!dryRun) {
      mkdirSync(monthDir, { recursive: true });
      mkdirSync(backupDir, { recursive: true });
      copyFileSync(join(dir, item.name), join(backupDir, `diary-${item.name}`));
      renameSync(join(dir, item.name), target);
    }
    moved.push({ from: item.name, to: `${day.slice(0, 7)}/${item.name}` });
  }
  report.diary = moved;

  // 索引里的 files 路径同步加上月前缀（只改活动区、非 archive 的条目）。
  const indexPath = join(dir, 'index.json');
  if (!dryRun && existsSync(indexPath) && moved.length > 0) {
    const index = JSON.parse(readFileSync(indexPath, 'utf8'));
    const map = new Map(moved.map(item => [item.from, item.to]));
    for (const entry of index.entries ?? []) {
      const list = Array.isArray(entry.files) ? entry.files : (entry.file ? [entry.file] : []);
      const next = list.map(rel => map.get(rel) ?? rel);
      if (Array.isArray(entry.files)) entry.files = next;
      else if (entry.file) entry.file = next[0];
    }
    writeFileSync(indexPath, JSON.stringify(index, null, 2) + '\n', 'utf8');
  }
}

function migrateSkills() {
  const from = join(root, 'skills', 'tool-usage.json');
  if (!existsSync(from)) return;
  const targetDir = join(root, 'catalog');
  const target = join(targetDir, 'tool-usage.json');
  if (existsSync(target)) {
    report.skills = { skipped: 'target-exists' };
    return;
  }
  if (!dryRun) {
    mkdirSync(targetDir, { recursive: true });
    mkdirSync(backupDir, { recursive: true });
    copyFileSync(from, join(backupDir, 'tool-usage.json'));
    renameSync(from, target);
    // 搬完就删掉空的 skills/（新代码不再读写它）
    try {
      const skillsDir = join(root, 'skills');
      if (readdirSync(skillsDir).length === 0) rmdirSync(skillsDir);
    } catch { /* 目录非空或已不存在：保留 */ }
  }
  report.skills = { from, to: target };
}

migrateLedger('experience');
migrateLedger('trace');
migrateLedger('activity');
migrateDiary();
migrateSkills();

console.log(dryRun ? '  [dry-run] 未写入任何文件' : '  ✓ 迁移完成');
for (const item of report.split) {
  console.log(`    ${item.file}: ${item.lines} 行 → ${item.days} 天 / ${item.files} 个文件`);
}
if (report.diary.length) console.log(`    日记迁入月目录: ${report.diary.length} 篇`);
if (report.skills) console.log(`    tool-usage.json → ${JSON.stringify(report.skills)}`);
if (report.errors.length) {
  console.log('  ⚠ 需要人工处理的项:');
  for (const err of report.errors) console.log(`    ${JSON.stringify(err)}`);
  if (!dryRun) console.log(`    备份: ${backupDir}`);
  process.exitCode = 1;
} else if (!dryRun) {
  console.log(`    备份: ${backupDir}`);
}
