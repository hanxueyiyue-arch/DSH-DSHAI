// 媒体缓存淘汰：按"总字节上限 + 最久未用"删整个 bvid 目录，并做磁盘余量检查。
//
// 做法来自本机 refs 的两个参考实现（2026-11-29 核对）：
//  - SAOS-3624__dsh-video-storyboard：`src/storyboard/media-store.js` 的 pruneMedia()
//    —— 按 mtime 由旧到新删整目录、**永不删最新的那个**（长片副本可能本身就超过上限，
//    只按"超了删最旧"会在下载完成后的下一行把正在用的文件删掉）、`exclude` 明确保护在用目录、
//    `.part` 残留按时间清、下载前先用 statfs 查磁盘余量（不够就报错而不是下到一半）。
//  - InariNGT-Ofiicial__dsh-bili-humanism：SQLite 缓存用 `cacheGet(key, ttl)` 按时间过期。
//
// 本文件只做文件系统操作，可单测；删除范围严格限制在传入的缓存根目录内。

import { readdir, rm, stat, statfs } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const CACHE_DEFAULT_MAX_BYTES = 2048 * 1024 * 1024; // 2GB
export const CACHE_DEFAULT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000; // 14 天

const inside = (root, target) => {
  const r = resolve(root);
  const t = resolve(target);
  return t === r || t.startsWith(r + require_sep());
};

function require_sep() {
  return process.platform === 'win32' ? '\\' : '/';
}

/** 目录的总大小 + 最新文件 mtime（只看一层子目录，够我们的 <bvid>/ 结构用，也兼容扁平文件）。 */
export async function dirStats(dir) {
  let total = 0;
  let newest = 0;
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return { total: 0, newest: 0, files: 0 };
  }
  let files = 0;
  for (const entry of entries) {
    const path = join(dir, entry.name);
    try {
      if (entry.isDirectory()) {
        const nested = await dirStats(path);
        total += nested.total;
        newest = Math.max(newest, nested.newest);
        files += nested.files;
        continue;
      }
      const info = await stat(path);
      total += info.size;
      newest = Math.max(newest, info.mtimeMs);
      files += 1;
    } catch { /* 读不到就当不存在 */ }
  }
  return { total, newest, files };
}

/** 扫描缓存占用：给自检/报表用，不删东西。 */
export async function scanCache(dirs) {
  const rows = [];
  let bytes = 0;
  for (const root of Array.isArray(dirs) ? dirs : []) {
    const info = await dirStats(root);
    if (info.total > 0) rows.push({ dir: root, bytes: info.total, newestAt: info.newest, files: info.files });
    bytes += info.total;
  }
  return { bytes, dirs: rows };
}

/** 磁盘剩余空间（按目标目录所在盘算；目录还不存在就找最近的已存在祖先）。 */
export async function freeBytes(dir) {
  let probe = resolve(dir);
  while (probe) {
    if (existsSync(probe)) {
      try {
        const info = await statfs(probe);
        return Number(info.bavail) * Number(info.bsize);
      } catch {
        return null;
      }
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return null;
}

/**
 * 淘汰：先按年龄删过期目录，再按总量从最旧删到不超过 maxBytes。
 * 保护规则（顺序）：
 *   1. `exclude` 里的目录永不删（调用方正在用/即将用）；
 *   2. 最新的那个目录永不删（它就是这一轮刚下的片子，长片单个就可能超过上限）；
 *   3. 只删落在传入根目录内部的目录，不跟随符号链接。
 * 返回 { removed, freedBytes, keptBytes, totalBefore }。
 */
export async function pruneMedia({
  dirs = [],
  maxBytes = CACHE_DEFAULT_MAX_BYTES,
  maxAgeMs = CACHE_DEFAULT_MAX_AGE_MS,
  exclude = [],
  now = Date.now(),
} = {}) {
  const roots = (Array.isArray(dirs) ? dirs : []).map(root => resolve(root));
  const protectedSet = new Set((Array.isArray(exclude) ? exclude : []).map(path => resolve(path)));
  const all = [];

  for (const root of roots) {
    let entries = [];
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue; // 目录不存在 = 没有缓存
    }
    for (const entry of entries) {
      const path = join(root, entry.name);
      if (!inside(root, path)) continue;
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const info = await dirStats(path);
      if (info.total <= 0) continue;
      all.push({ path, size: info.total, at: info.newest || 0, protected: protectedSet.has(path) });
    }
  }

  // "最新"按**全部目录**算（包括被 exclude 的）：它就是这一轮刚下的片子，
  // 长片单个目录就可能超过上限，任何情况下都不能删。
  all.sort((a, b) => a.at - b.at);
  const newest = all.length > 0 ? all[all.length - 1].path : null;
  const candidates = all.filter(row => !row.protected);
  const totalBefore = candidates.reduce((sum, row) => sum + row.size, 0);
  let kept = totalBefore;
  let removed = 0;
  let freedBytes = 0;

  const remove = async row => {
    try {
      await rm(row.path, { recursive: true, force: true });
      kept -= row.size;
      freedBytes += row.size;
      removed += 1;
      return true;
    } catch {
      return false;
    }
  };

  // 第 1 轮：过期就删（年龄策略）
  const ageLimit = Number(maxAgeMs) > 0 ? now - Number(maxAgeMs) : null;
  for (const row of [...candidates]) {
    if (ageLimit === null) break;
    if (row.at >= ageLimit) continue;
    if (row.path === newest) continue;
    if (await remove(row)) candidates.splice(candidates.indexOf(row), 1);
  }

  // 第 2 轮：超量就按最久未用删（LRU）
  const limit = Math.max(0, Number(maxBytes) || 0);
  for (const row of candidates) {
    if (kept <= limit) break;
    if (row.path === newest) continue;
    await remove(row);
  }

  return { removed, freedBytes, keptBytes: Math.max(0, kept), totalBefore, newest };
}
