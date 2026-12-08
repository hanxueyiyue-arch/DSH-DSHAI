// 生成工具总目录 catalog/current.json 与按域切分视图。
//
// 为什么是"运行时捕获"而不是手写：
//   工具定义分散在三个包（cognition / bus / bilibili）的工厂函数里，
//   手写目录必然漂移。这里用桩对象调用工厂，把定义原样取出来，
//   再由测试比对，保证目录与代码一致。
//
// 用法：
//   node packages/cognition/scripts/build-catalog.mjs          写入
//   node packages/cognition/scripts/build-catalog.mjs --check   只校验不写

import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const COGNITION = join(HERE, '..');
const PACKAGES = join(COGNITION, '..');
const CATALOG_DIR = join(COGNITION, 'catalog');

const load = path => import(pathToFileURL(path).href);

/** 参数归一：总线上是 { key: '说明' | [min,max] | 数字 }，DSH 是 { key: {type,description} }。 */
function normalizeArgs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') out[key] = value;
    else if (Array.isArray(value)) out[key] = `[${value.join(', ')}]`;
    else if (typeof value === 'number') out[key] = String(value);
    else if (value && typeof value === 'object') {
      const type = value.type ? `${value.type}` : '参数';
      const desc = typeof value.description === 'string' ? value.description : '';
      out[key] = desc ? `${desc}（${type}${value.required ? '，必填' : ''}）` : `${type}${value.required ? '（必填）' : ''}`;
    }
  }
  return out;
}

function normalizeEntry({ tool, layer, description = '', args = {}, readOnly = null, selfService = false, cost = 'free', domain = null }) {
  const prefix = String(tool).includes('.') ? String(tool).split('.')[0] : 'other';
  const fallback = prefix === 'bili' ? 'bilibili' : prefix;
  return {
    tool,
    layer,
    callableBy: layer === 'dsh' ? ['host-model'] : ['cognition'],
    domain: domain || fallback,
    readOnly: readOnly === true,
    selfService: selfService === true,
    cost,
    description: String(description ?? '').trim(),
    args: normalizeArgs(args)
  };
}

/** 从 bus/lib/index.js 里捕获内联注册的工具（heartbeat.set / tick.schedule）。 */
function parseInlineBusTools() {
  const file = join(PACKAGES, 'bus', 'lib', 'index.js');
  const text = readFileSync(file, 'utf8');
  const out = [];
  const re = /bus\.registerTool\('([\w.]+)',\s*\{([\s\S]*?)\n  \}\);/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const [, tool, body] = match;
    const desc = /description:\s*'([^']*)'/.exec(body);
    const ro = /readOnly:\s*(true|false)/.exec(body);
    const selfSvc = /selfService:\s*(true|false)/.exec(body);
    const cost = /cost:\s*'([^']*)'/.exec(body);
    const argsMatch = /args:\s*\{([^}]*)\}/.exec(body);
    const args = {};
    if (argsMatch) {
      for (const pair of argsMatch[1].split(',')) {
        const kv = /^\s*(\w+)\s*:\s*(.+?)\s*$/.exec(pair);
        if (!kv) continue;
        const raw = kv[2].replace(/,$/, '').trim();
        args[kv[1]] = raw.startsWith('[') ? raw : raw.replace(/^'|'$/g, '');
      }
    }
    // registerTool('name', {...}) 里没有 name 字段：由调用点传入。
    if (!/name:/.test(body)) {
      out.push(normalizeEntry({
        tool,
        layer: 'bus',
        description: desc ? desc[1] : '',
        args,
        readOnly: ro ? ro[1] === 'true' : null,
        selfService: selfSvc ? selfSvc[1] === 'true' : false,
        cost: cost ? cost[1] : 'free'
      }));
    }
  }
  return out;
}

export async function collectCatalog() {
  const entries = [];

  // ① 总线层：B 站只读适配器（bilibili.*）
  const extra = await load(join(PACKAGES, 'bus', 'lib', 'tools', 'bilibili-extra.js'));
  if (typeof extra.createBilibiliExtraTools === 'function') {
    for (const item of extra.createBilibiliExtraTools({ getService: () => null })) {
      entries.push(normalizeEntry({ ...item, tool: item.name, layer: 'bus' }));
    }
  }

  // ③ 总线层：日记 / 闹钟 / 工具目录（用假总线截获注册调用）
  const recorded = [];
  const fakeBus = { registerTool: (name, def) => recorded.push({ name, ...def }) };
  const registrars = [
    ['diary-bus.js', 'registerDiaryTools'],
    ['alarm-bus.js', 'registerAlarmTools'],
    ['catalog-bus.js', 'registerCatalogTools'],
    ['history-bus.js', 'registerHistoryTools'],
  ['owner-bus.js', 'registerOwnerTools']
  ];
  for (const [file, exportName] of registrars) {
    const mod = await load(join(COGNITION, 'lib', 'tools', file));
    const fn = mod[exportName];
    if (typeof fn === 'function') fn(fakeBus, () => null);
  }
  for (const item of recorded) {
    entries.push(normalizeEntry({ ...item, tool: item.name, layer: 'bus' }));
  }

  // ④ 总线层：bus/lib/index.js 里的内联工具
  entries.push(...parseInlineBusTools());

  entries.sort((a, b) => (a.tool < b.tool ? -1 : a.tool > b.tool ? 1 : 0));
  return {
    schema: 1,
    generatedBy: 'packages/cognition/scripts/build-catalog.mjs',
    counts: {
      total: entries.length,
      bus: entries.filter(e => e.layer === 'bus').length,
      dsh: entries.filter(e => e.layer === 'dsh').length
    },
    tools: entries
  };
}

function writeCatalog(catalog) {
  mkdirSync(CATALOG_DIR, { recursive: true });
  const pretty = JSON.stringify(catalog, null, 2) + '\n';
  writeFileSync(join(CATALOG_DIR, 'current.json'), pretty, 'utf8');

  // 按域切分：内容来自同一份数据，只是方便人按域浏览。
  const domains = [...new Set(catalog.tools.map(item => item.domain))].sort();
  for (const name of readdirSync(CATALOG_DIR, { withFileTypes: true })) {
    if (name.isDirectory() && !domains.includes(name.name)) {
      // 旧域目录不删，避免误删人工笔记；只覆盖本次涉及的域。
    }
  }
  for (const domain of domains) {
    const dir = join(CATALOG_DIR, domain);
    mkdirSync(dir, { recursive: true });
    const subset = catalog.tools.filter(item => item.domain === domain);
    writeFileSync(
      join(dir, 'index.json'),
      JSON.stringify({ schema: 1, domain, count: subset.length, tools: subset }, null, 2) + '\n',
      'utf8'
    );
  }
  return { domains, total: catalog.tools.length };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const check = process.argv.includes('--check');
  const catalog = await collectCatalog();
  if (check) {
    const target = join(CATALOG_DIR, 'current.json');
    if (!existsSync(target)) {
      console.error('  ✗ catalog/current.json 不存在，先跑一次生成');
      process.exit(1);
    }
    const committed = JSON.parse(readFileSync(target, 'utf8'));
    const same = JSON.stringify(committed.tools) === JSON.stringify(catalog.tools);
    if (!same) {
      console.error('  ✗ catalog 与代码不一致：请运行 node packages/cognition/scripts/build-catalog.mjs');
      process.exit(1);
    }
    console.log(`  ✓ catalog 与代码一致（${catalog.counts.total} 个工具）`);
  } else {
    const result = writeCatalog(catalog);
    console.log(`  ✓ 写入 ${result.total} 个工具，${result.domains.length} 个域：${result.domains.join(', ')}`);
    console.log(`  ✓ 总线层 ${catalog.counts.bus} 个 / DSH 层 ${catalog.counts.dsh} 个`);
  }
}
