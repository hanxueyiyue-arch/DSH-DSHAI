// 重要数据备份/迁移：把状态根完整导出为 ZIP（含 manifest 与逐文件 SHA256），
// 先在空目标上恢复；非空目标默认拒绝，需显式 overwrite 且自动先备份。
//
// 2026-11-26 修复「搬运漏洞」：
//   旧实现用白名单列举（self/memory/behavior + experience/diary/archive/activity/trace），
//   实测会漏掉：persona.json（人设卡与锁定状态）、documents/（日记正文）、events/、
//   personality/、associations/、schedule/（闹钟）、skills/（工具使用记录），
//   以及 bilibili / budget / bus 三个插件的全部数据。
//   新实现改为「遍历整个状态根 + 黑名单排除」：默认全带，只排除锁文件、日志和凭证。
//   其他插件的数据以 siblings/ 前缀一并打包（可选，默认带），
//   恢复时默认不覆盖它们，而是解到旁边的目录让人工放置——避免和运行中的插件抢文件。

import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { createZip, readZip } from './zip.js';

export const BACKUP_SCHEMA = 1;
export const BACKUP_KIND = 'cognition-backup';

// 单文件状态（顶层）
const CORE_FILES = ['self.json', 'memory.json', 'behavior.json', 'persona.json'];
// 认知内核自己的目录
const CORE_DIRS = [
  'documents',      // 日记正文、persona 编年史
  'experience',     // 经历 jsonl（按月）
  'diary',          // 旧版日记布局（迁移兼容）
  'archive',        // 归档记忆
  // 'events' —— 动作/事件级 WAL，属于"这台机器的临时状态"，迁移时故意不带（2026-11-29）
  'personality',    // 倾向修订、沉底特质
  'associations',   // 记忆关联图
  'schedule',       // 闹钟 / 日程
  'skills',         // 工具使用记录
  'activity',       // 操作流水（审计，默认不带）
  'trace'           // 循环摘要（审计，默认不带）
];
const AUDIT_DIRS = ['activity', 'trace'];
// 兄弟插件（同属 <DSH_HOME>/dsh-dshai/）
export const SIBLING_NAMES = Object.freeze(['bilibili', 'budget', 'bus']);
const SIBLING_PREFIX = 'siblings/';

// 黑名单：锁、日志、临时文件、凭证
const DENY_BASENAMES = new Set(['run.lock', '.write.lock', 'credentials.bin']);
function isDenied(name) {
  if (DENY_BASENAMES.has(name)) return true;
  if (name.endsWith('.lock')) return true;
  if (name.endsWith('.log')) return true;
  if (name.endsWith('.tmp')) return true;
  return false;
}

const sha256 = data => createHash('sha256').update(data).digest('hex');

function toPosix(p) {
  return p.split(sep).join('/');
}

async function walk(dir, base, out) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (isDenied(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, base, out);
    else if (entry.isFile()) out.push(toPosix(relative(base, full)));
  }
}

async function readJsonOrNull(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; }
}

async function listTopDirs(root) {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries.filter(e => e.isDirectory()).map(e => e.name);
  } catch { return []; }
}

/**
 * 收集要打包的文件。
 * - 默认带 CORE_FILES + CORE_DIRS（跳过审计目录）
 * - 状态根下出现**未登记**的目录时也一并带上（manifest.extraDirs 里标出来），
 *   避免以后新增目录又漏数据
 * - siblings: 数组，列出要一并打包的兄弟插件目录名（相对 dirname(root)）
 */
export async function collectEntries(root, {
  includeActivity = false,
  includeTrace = false,
  siblings = []
} = {}) {
  const paths = [];

  for (const file of CORE_FILES) {
    try { if ((await stat(join(root, file))).isFile()) paths.push(file); } catch { /* 缺失跳过 */ }
  }

  const topDirs = await listTopDirs(root);
  const known = new Set(CORE_DIRS);
  const extraDirs = topDirs.filter(d => !known.has(d));

  for (const dirName of CORE_DIRS) {
    if (dirName === 'activity' && !includeActivity) continue;
    if (dirName === 'trace' && !includeTrace) continue;
    const found = [];
    await walk(join(root, dirName), root, found);
    paths.push(...found);
  }
  // 未登记的目录（将来新增的）照样带上
  for (const dirName of extraDirs) {
    const found = [];
    await walk(join(root, dirName), root, found);
    paths.push(...found);
  }

  // 兄弟插件：<home>/bilibili 等，用 siblings/<name>/ 前缀避免与认知内核路径冲突
  const home = dirname(root);
  const usedSiblings = [];
  for (const name of SIBLING_NAMES) {
    if (!siblings.includes(name)) continue;
    const dir = join(home, name);
    const found = [];
    await walk(dir, dir, found);
    if (found.length === 0) continue;
    usedSiblings.push(name);
    for (const rel of found) paths.push(SIBLING_PREFIX + name + '/' + rel);
  }

  paths.sort();
  const entries = [];
  for (const path of paths) {
    const full = path.startsWith(SIBLING_PREFIX)
      ? join(home, path.slice(SIBLING_PREFIX.length))
      : join(root, path);
    entries.push({ path, data: await readFile(full) });
  }
  return { entries, extraDirs, siblings: usedSiblings };
}

export function countsOf(entries) {
  const files = new Map(entries.map(entry => [entry.path, entry.data]));
  const parse = name => (files.has(name) ? JSON.parse(files.get(name).toString('utf8')) : null);
  const memory = parse('memory.json');
  const self = parse('self.json');
  const persona = parse('persona.json');
  const memories = Array.isArray(memory?.memories) ? memory.memories.length : 0;
  let archived = 0;
  for (const [path, data] of files) {
    if (!path.startsWith('archive/') || !path.endsWith('.jsonl')) continue;
    for (const line of data.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      try { if (JSON.parse(line)?.kind === 'memory') archived += 1; } catch { /* 跳过坏行 */ }
    }
  }
  // 日记正文可能在新布局 documents/diary/，也可能在旧布局 diary/
  const diary = [...files.keys()].filter(path => (
    (path.startsWith('diary/') || path.startsWith('documents/diary/')) && path.endsWith('.md')
  )).length;
  const experience = [...files.keys()].filter(path => path.startsWith('experience/')).length;
  const documents = [...files.keys()].filter(path => path.startsWith('documents/')).length;
  const schedule = files.has('schedule/alarms.json');
  const skills = files.has('skills/tool-usage.json');
  const siblings = [...new Set([...files.keys()]
    .filter(path => path.startsWith(SIBLING_PREFIX))
    .map(path => path.slice(SIBLING_PREFIX.length).split('/')[0]))];
  return {
    memories,
    dormant: Array.isArray(self?.habitsDormant) ? self.habitsDormant.length : 0,
    habits: Array.isArray(self?.habits) ? self.habits.length : 0,
    diary,
    experience,
    archived,
    documents,
    persona: persona ? 1 : 0,
    personaLocked: persona?.locked === true,
    hasSchedule: schedule,
    hasSkills: skills,
    siblings
  };
}

export async function exportArchive({
  root,
  includeActivity = false,
  includeTrace = false,
  siblings = [],
  clock = () => Date.now()
} = {}) {
  if (!root) throw new Error('exportArchive: 缺少状态根');
  const collected = await collectEntries(root, { includeActivity, includeTrace, siblings });
  const allEntries = collected.entries;
  const manifest = {
    schema: BACKUP_SCHEMA,
    kind: BACKUP_KIND,
    createdAt: new Date(clock()).toISOString(),
    includeActivity,
    includeTrace,
    siblings: collected.siblings,
    extraDirs: collected.extraDirs,
    counts: countsOf(allEntries),
    files: allEntries.map(entry => ({
      path: entry.path,
      bytes: entry.data.length,
      sha256: sha256(entry.data)
    }))
  };
  const entries = [...allEntries, { path: 'manifest.json', data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8') }];
  return { buffer: createZip(entries), manifest };
}

export function loadArchive(buffer) {
  let files;
  try { files = readZip(buffer); }
  catch (error) {
    throw Object.assign(new Error('备份文件损坏，无法读取'), { code: 'BACKUP_CORRUPT', cause: error });
  }
  if (!files.has('manifest.json')) throw Object.assign(new Error('备份缺少 manifest.json'), { code: 'BACKUP_MANIFEST_MISSING' });
  let manifest;
  try { manifest = JSON.parse(files.get('manifest.json').toString('utf8')); }
  catch { throw Object.assign(new Error('manifest.json 不是合法 JSON'), { code: 'BACKUP_MANIFEST_INVALID' }); }
  if (manifest?.schema !== BACKUP_SCHEMA || manifest?.kind !== BACKUP_KIND) {
    throw Object.assign(new Error('备份格式或版本不匹配'), { code: 'BACKUP_SCHEMA_UNSUPPORTED' });
  }
  const problems = [];
  for (const item of Array.isArray(manifest.files) ? manifest.files : []) {
    const data = files.get(item.path);
    if (!data) { problems.push({ path: item.path, problem: 'missing' }); continue; }
    if (sha256(data) !== item.sha256) problems.push({ path: item.path, problem: 'checksum-mismatch' });
    if (Number(item.bytes) !== data.length) problems.push({ path: item.path, problem: 'size-mismatch' });
  }
  return { files, manifest, problems };
}

export async function inspectRoot(root) {
  const self = await readJsonOrNull(join(root, 'self.json'));
  const memory = await readJsonOrNull(join(root, 'memory.json'));
  const memories = Array.isArray(memory?.memories) ? memory.memories.length : 0;
  const named = Boolean(self?.identity?.name);
  return {
    exists: Boolean(self || memory),
    empty: !self && !memory,
    memories,
    named,
    habits: Array.isArray(self?.habits) ? self.habits.length : 0
  };
}

export async function previewImport({ root, buffer }) {
  const archive = loadArchive(buffer);
  const target = await inspectRoot(root);
  const conflicts = [];
  if (target.exists) {
    const memory = await readJsonOrNull(join(root, 'memory.json'));
    const incoming = archive.files.has('memory.json')
      ? JSON.parse(archive.files.get('memory.json').toString('utf8'))
      : null;
    const existing = new Map((memory?.memories ?? []).map(row => [row.id, row]));
    for (const row of incoming?.memories ?? []) {
      const current = existing.get(row.id);
      if (current && Number(current.updatedAt ?? 0) !== Number(row.updatedAt ?? 0)) conflicts.push({ id: row.id, title: row.title ?? '' });
    }
  }
  return {
    ok: archive.problems.length === 0,
    problems: archive.problems,
    manifest: archive.manifest,
    target,
    conflicts: conflicts.slice(0, 20),
    conflictCount: conflicts.length,
    canRestoreEmpty: !target.exists || target.memories === 0,
    requiresOverwrite: target.exists && target.memories > 0,
    // 备份里带了哪些兄弟插件；恢复时默认只解到旁边目录
    siblings: Array.isArray(archive.manifest?.siblings) ? archive.manifest.siblings : []
  };
}

const SIBLING_ALLOW = new Set(SIBLING_NAMES);

function assertSafePath(path) {
  if (typeof path !== 'string' || path.length === 0) return false;
  if (path.includes('..')) return false;
  if (path.startsWith('/') || path.startsWith('\\')) return false;
  if (/^[A-Za-z]:/.test(path)) return false;
  if (path.includes('\\')) return false;
  return true;
}

/**
 * 恢复。
 * - 认知内核自己的文件：写回 root
 * - siblings/<name>/...：默认**不**覆盖兄弟插件的活文件，而是解到 `<root>.siblings-restore-<时间戳>/`
 *   避免与运行中的 bilibili/budget/bus 抢文件；返回该目录路径供人工放置。
 * - restoreSiblingsRaw: 仅当明确要求时，才直接写回兄弟插件目录（务必先停 DSH）。
 */
export async function importArchive({
  root,
  buffer,
  mode = 'empty-only',
  restoreSiblingsRaw = false,
  clock = () => Date.now()
} = {}) {
  const archive = loadArchive(buffer);
  if (archive.problems.length > 0) {
    throw Object.assign(new Error(`备份校验失败：${archive.problems.length} 个文件有问题`), { code: 'BACKUP_CORRUPT', problems: archive.problems });
  }
  const target = await inspectRoot(root);
  if (target.memories > 0 && mode !== 'overwrite') {
    throw Object.assign(new Error('目标已有记忆，默认拒绝导入；请先导出备份并使用 overwrite 模式'), {
      code: 'TARGET_NOT_EMPTY',
      target
    });
  }

  const stamp = new Date(clock()).toISOString().replace(/[:.]/g, '-');
  let backupPath = null;
  if (target.exists) {
    backupPath = `${root}.backup-${stamp}`;
    await cp(root, backupPath, {
      recursive: true,
      filter: source => !isDenied(source.split(/[\\/]/).pop() ?? '')
    });
  }

  // 先整体校验路径，避免写到一半才发现非法路径
  const core = [];
  const siblings = [];
  for (const [path, data] of archive.files) {
    if (path === 'manifest.json') continue;
    if (!assertSafePath(path)) {
      throw Object.assign(new Error(`备份包含非法路径：${path}`), { code: 'BACKUP_PATH_INVALID' });
    }
    if (path.startsWith(SIBLING_PREFIX)) {
      const rest = path.slice(SIBLING_PREFIX.length);
      const name = rest.split('/')[0];
      if (!SIBLING_ALLOW.has(name)) {
        throw Object.assign(new Error(`备份包含未知插件目录：${name}`), { code: 'BACKUP_PATH_INVALID' });
      }
      siblings.push([rest, data]);
      continue;
    }
    core.push([path, data]);
  }

  for (const [path, data] of core) {
    const full = join(root, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, data);
  }

  // 兄弟插件数据：默认解到旁边目录，绝不直接覆盖运行中的活文件
  const home = dirname(root);
  let siblingRestoreDir = null;
  const restoredSiblings = [];
  if (siblings.length > 0) {
    if (restoreSiblingsRaw) {
      for (const [rest, data] of siblings) {
        const full = join(home, rest);
        await mkdir(dirname(full), { recursive: true });
        await writeFile(full, data);
        const name = rest.split('/')[0];
        if (!restoredSiblings.includes(name)) restoredSiblings.push(name);
      }
    } else {
      siblingRestoreDir = `${root}.siblings-restore-${stamp}`;
      for (const [rest, data] of siblings) {
        const full = join(siblingRestoreDir, rest);
        await mkdir(dirname(full), { recursive: true });
        await writeFile(full, data);
      }
    }
  }

  return {
    ok: true,
    backupPath,
    manifest: archive.manifest,
    restoredFiles: core.length,
    siblingRestoreDir,
    restoredSiblings,
    siblingsInBackup: Array.isArray(archive.manifest?.siblings) ? archive.manifest.siblings : []
  };
}
