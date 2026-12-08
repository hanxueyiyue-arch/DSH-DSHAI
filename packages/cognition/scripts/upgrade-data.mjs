// 数据布局升级：把旧版（按月大文件）迁移到新版（月目录 + 日文件）。
//
// 适用对象：装过 dsh-dshai 旧版本、本地已有数据的老用户。
//
// 顺序（脚本会自己检查）：
//   1. 先升级插件（装新版 dsh-dshai-cognition）
//   2. 退出 DSH（脚本检测 run.lock，进程活着就拒绝执行）
//   3. 运行本脚本
//   4. 重新启动 DSH
//
// 安全：
//   - 默认只报告不写盘；加 --apply 才真正迁移
//   - 迁移前自动备份到 <状态根上级>/upgrade-backup-<时间戳>/
//   - 拆文件后逐行 SHA256 校验，对不上就不动原件
//   - 旧文件移到 <dir>/legacy/ 留档，不删除
//   - 幂等：已迁移过再跑一次不会重复拆分
//
// 用法：
//   node upgrade-data.mjs                    # 预览（不写盘）
//   node upgrade-data.mjs --apply            # 执行
//   node upgrade-data.mjs --root <状态根>     # 指定状态根
//   node upgrade-data.mjs --verify           # 只检查布局是否完整

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const has = name => args.includes(name);
const valueOf = name => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};

const APPLY = has('--apply');
const VERIFY_ONLY = has('--verify');
const FORCE = has('--force');
const SKIP_BACKFILL = has('--skip-backfill');

function say(msg = '') { console.log(msg); }
function ok(msg) { console.log(`  ✓ ${msg}`); }
function warn(msg) { console.log(`  ! ${msg}`); }
function bad(msg) { console.log(`  ✗ ${msg}`); }
function die(msg) { bad(msg); process.exit(1); }

// ---------- 定位状态根 ----------
function resolveBaseHome() {
  const explicit = valueOf('--home');
  if (explicit) return explicit;
  const env = process.env.DSH_HOME;
  if (env && env.trim()) return env.trim();
  return join(homedir(), '.dsh');
}

const baseHome = resolveBaseHome();
const root = valueOf('--root') || join(baseHome, 'dsh-dshai', 'cognition');

say('');
say('  DSHAI 数据布局升级');
say('  ===================');
say(`  状态根: ${root}`);
say(`  模式:   ${VERIFY_ONLY ? '仅检查布局' : APPLY ? '执行迁移' : '预览（不写盘）'}`);

if (!existsSync(root)) {
  die(`找不到状态根：${root}\n     如果数据在别处，用 --root <路径> 指定。`);
}

// ---------- 检查 1：DSH 是否还在运行 ----------
if (!VERIFY_ONLY) {
  const lockPath = join(root, 'run.lock');
  if (existsSync(lockPath)) {
    let lock = null;
    try { lock = JSON.parse(readFileSync(lockPath, 'utf8').replace(/^\uFEFF/, '')); } catch { /* 损坏按未运行处理 */ }
    const pid = Number(lock?.pid);
    let alive = false;
    if (Number.isFinite(pid) && pid > 0) {
      try { process.kill(pid, 0); alive = true; } catch { alive = false; }
    }
    if (alive) {
      if (!FORCE) {
        die(`DSH 正在运行（pid ${pid}）。请先完全退出 DSH，再重新运行本脚本。`);
      }
      warn(`DSH 仍在运行（pid ${pid}），已用 --force 继续：迁移期间请不要让她写数据。`);
    } else {
      say(`  · run.lock 存在但进程已退出（pid ${pid}），按已停止处理`);
    }
  } else {
    say('  · 没有 run.lock：DSH 未运行');
  }
}

// ---------- 检查 2：已安装的插件版本 ----------
function installedCognitionVersions() {
  const found = [];
  const profiles = join(baseHome, 'profiles');
  if (!existsSync(profiles)) return found;
  for (const name of readdirSync(profiles)) {
    const pj = join(profiles, name, 'node_modules', 'dsh-dshai-cognition', 'package.json');
    if (!existsSync(pj)) continue;
    try {
      // 有些环境写出的 package.json 带 BOM，JSON.parse 会直接失败。
      const data = JSON.parse(readFileSync(pj, 'utf8').replace(/^\uFEFF/, ''));
      found.push({ profile: name, version: String(data.version ?? 'unknown') });
    } catch { /* 忽略损坏的 package.json */ }
  }
  return found;
}

const versions = installedCognitionVersions();
if (versions.length > 0) {
  for (const item of versions) say(`  · 已安装 dsh-dshai-cognition ${item.version}（profile: ${item.profile}）`);
  const semver = v => {
    const parts = String(v).split('.').map(n => Number(String(n).replace(/\D.*$/, '')) || 0);
    return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
  };
  // 读新布局的最小版本：台账改「月目录 + 日文件」随 0.4.2 发布。
  // 低于它的旧代码只认 experience/YYYY-MM.jsonl，迁移后会读不到数据。
  const MIN_PLUGIN = [0, 4, 2];
  const olderThanMin = item => {
    const v = semver(item.version);
    for (let i = 0; i < 3; i += 1) {
      if (v[i] !== MIN_PLUGIN[i]) return v[i] < MIN_PLUGIN[i];
    }
    return false;
  };
  const old = versions.filter(olderThanMin);
  if (old.length > 0 && !VERIFY_ONLY) {
    if (!FORCE) {
      die(`插件还是旧版（${old.map(o => o.version).join(', ')}）。旧版读不到新布局，\n     请先升级插件到 0.4.2 以上，再退出 DSH 后运行本脚本。\n     确实要先迁移数据可以加 --force。`);
    }
    warn('插件仍是旧版，已用 --force 继续：升级完成前不要启动 DSH。');
  }
} else {
  warn('没找到已安装的插件版本（可能装在其他 DSH_HOME）；继续按数据布局判断。');
}

// ---------- 布局检查 ----------
function layoutReport() {
  const ledger = name => {
    const dir = join(root, name);
    if (!existsSync(dir)) return { exists: false, monthly: [], daily: 0, legacy: 0 };
    const entries = readdirSync(dir, { withFileTypes: true });
    const monthly = entries.filter(e => e.isFile() && /^\d{4}-\d{2}\.jsonl$/.test(e.name)).map(e => e.name);
    let daily = 0;
    for (const e of entries) {
      if (!e.isDirectory() || !/^\d{4}-\d{2}$/.test(e.name)) continue;
      daily += readdirSync(join(dir, e.name)).filter(n => n.endsWith('.jsonl')).length;
    }
    const legacyDir = join(dir, 'legacy');
    const legacy = existsSync(legacyDir) ? readdirSync(legacyDir).filter(n => n.endsWith('.jsonl')).length : 0;
    return { exists: true, monthly, daily, legacy };
  };

  const report = {
    experience: ledger('experience'),
    trace: ledger('trace'),
    activity: ledger('activity')
  };

  const diaryDir = join(root, 'documents', 'diary');
  let diaryFlat = 0;
  let diaryMonthly = 0;
  if (existsSync(diaryDir)) {
    for (const e of readdirSync(diaryDir, { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith('.md')) diaryFlat += 1;
      if (e.isDirectory() && /^\d{4}-\d{2}$/.test(e.name)) {
        diaryMonthly += readdirSync(join(diaryDir, e.name)).filter(n => n.endsWith('.md')).length;
      }
    }
  }
  const skillsOld = existsSync(join(root, 'skills', 'tool-usage.json'));
  const usageNew = existsSync(join(root, 'catalog', 'tool-usage.json'));
  const backfill = ledger('experience');

  return { report, diaryFlat, diaryMonthly, skillsOld, usageNew, backfill };
}

const before = layoutReport();
say('');
say('  当前数据布局');
say('  ------------');
for (const [name, info] of Object.entries(before.report)) {
  if (!info.exists) { say(`    ${name.padEnd(11)} 不存在`); continue; }
  say(`    ${name.padEnd(11)} 旧月文件 ${info.monthly.length} 个 / 日文件 ${info.daily} 个 / 留档 ${info.legacy} 个`);
}
say(`    日记        根目录 ${before.diaryFlat} 篇 / 月目录 ${before.diaryMonthly} 篇`);
say(`    使用统计    ${before.skillsOld ? 'skills/（旧位置）' : before.usageNew ? 'catalog/（新位置）' : '缺失'}`);

const needsMigration = Object.values(before.report).some(info => info.monthly.length > 0)
  || before.diaryFlat > 0
  || before.skillsOld;

if (VERIFY_ONLY) {
  say('');
  if (needsMigration) {
    bad('布局仍是旧版，需要运行迁移：node upgrade-data.mjs --apply');
    process.exit(1);
  }
  ok('布局已是新版');
  process.exit(0);
}

if (!needsMigration) {
  ok('数据已是新布局，无需迁移');
  process.exit(0);
}

if (!APPLY) {
  say('');
  say('  这是预览。确认无误后加 --apply 执行：');
  say('    node upgrade-data.mjs --apply');
  say('');
  say('  提醒：执行前请完全退出 DSH。');
  process.exit(0);
}

// ---------- 执行迁移 ----------
say('');
say('  开始迁移');
say('  --------');

const runScript = (file, extra = []) => {
  const script = join(HERE, file);
  if (!existsSync(script)) die(`缺少脚本：${script}`);
  execFileSync(process.execPath, [script, '--root', root, ...extra], { stdio: 'inherit' });
};

try {
  runScript('migrate-daily.mjs');
  if (!SKIP_BACKFILL) {
    say('');
    runScript('backfill-speech.mjs');
  }
} catch (error) {
  die(`迁移中断：${error?.message ?? error}\n     已迁移的部分不会重复处理，修好后可重新运行本脚本。`);
}

// ---------- 迁移后校验 ----------
const after = layoutReport();
say('');
say('  迁移后');
say('  ------');
let problems = 0;
for (const [name, info] of Object.entries(after.report)) {
  if (!info.exists) continue;
  say(`    ${name.padEnd(11)} 日文件 ${info.daily} 个 / 留档 ${info.legacy} 个`);
  if (info.monthly.length > 0) { warn(`${name} 仍有 ${info.monthly.length} 个旧月文件未迁移`); problems += 1; }
  if (info.daily === 0 && info.legacy === 0) { warn(`${name} 没有任何数据文件`); problems += 1; }
}
say(`    日记        月目录 ${after.diaryMonthly} 篇`);
say(`    使用统计    ${after.usageNew ? 'catalog/ ✓' : '缺失'}`);
if (after.skillsOld) { warn('skills/ 里仍有旧文件（可能非空目录，未删除）'); }

say('');
if (problems === 0) {
  ok('迁移完成，布局已是新版');
  say('');
  say('  下一步：重新启动 DSH。');
} else {
  warn(`完成，但有 ${problems} 项需要人工确认（见上）。`);
  process.exitCode = 1;
}
