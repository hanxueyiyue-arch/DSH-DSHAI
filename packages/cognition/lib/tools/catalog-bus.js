// tools.list：把工具总目录（catalog/current.json）与使用统计（catalog/tool-usage.json）
// 在**展示层**合成一份视图。
//
// 为什么不是合并存储：定义是构建产物（可重建、进仓库），统计是运行状态
// （不可重建、不进仓库）。两者权限与生命周期相反，合并文件会让"重生成目录"
// 顺手清掉她的使用记录。
//
// 用户诉求（DESIGN R17/R19）：她想"通读全部工具"，而不是只能靠关键词搜。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
// lib/tools/ → ../../catalog/current.json
const CATALOG_PATH = join(HERE, '..', '..', 'catalog', 'current.json');

function loadCatalog() {
  try {
    return JSON.parse(readFileSync(CATALOG_PATH, 'utf8'));
  } catch {
    return null;
  }
}


// 字符预算：目录是"偶尔翻一次"的工具，不该每轮吃掉上下文。
// 参照注入基线（召回 1600、聊天记录 1200），这里按查询方式给不同上限。
export const TOOL_LIST_BUDGET = Object.freeze({
  briefAll: 3000,
  briefDomain: 1800,
  fullTool: 1500,
  fullDomain: 2800,
  hardMax: 3600,
  descChars: 40
});

function budgetFor({ detail, domain, tool }) {
  if (detail === 'full') return tool ? TOOL_LIST_BUDGET.fullTool : TOOL_LIST_BUDGET.fullDomain;
  return domain ? TOOL_LIST_BUDGET.briefDomain : TOOL_LIST_BUDGET.briefAll;
}

export function registerCatalogTools(bus, getService) {
  if (!bus || typeof bus.registerTool !== 'function') return false;

  bus.registerTool('tools.list', {
    readOnly: true,
    selfService: true,
    cost: 'free',
    description: '翻工具总目录：看自己到底有哪些工具、各自能做什么。不传参=全部工具的简介；给 domain 只看某个域；给 tool 看单个工具的参数；detail=full 带参数。',
    args: {
      domain: '可选，例如 bilibili / diary / alarm',
      tool: '可选，例如 bili.watch',
      detail: 'brief（默认，只要简介）| full（带参数）'
    },
    async invoke(args = {}) {
      const catalog = loadCatalog();
      if (!catalog || !Array.isArray(catalog.tools)) {
        return JSON.stringify({ ok: false, error: { code: 'catalog-unavailable', message: '工具目录暂时读不到；这一轮只能靠 search 或对话' } });
      }
      const detail = args?.detail === 'full' ? 'full' : 'brief';
      const domain = typeof args?.domain === 'string' ? args.domain.trim() : '';
      const tool = typeof args?.tool === 'string' ? args.tool.trim() : '';

      let items = catalog.tools;
      if (tool) items = items.filter(item => item.tool === tool);
      else if (domain) items = items.filter(item => item.domain === domain);

      // 使用统计（可选）：读不到就只给定义，不报错。
      let usageById = new Map();
      try {
        const usage = await getService()?.toolUsage?.();
        const list = Array.isArray(usage?.items) ? usage.items : [];
        usageById = new Map(list.map(row => [row.tool, row]));
      } catch { /* 统计不可用不影响目录 */ }

      const budget = Math.min(budgetFor({ detail, domain, tool }), TOOL_LIST_BUDGET.hardMax);
      const picked = [];
      let chars = 0;
      let truncated = false;
      for (const item of items) {
        const used = usageById.get(item.tool);
        const entry = detail === 'full'
          ? { ...item }
          : { tool: item.tool, layer: item.layer, domain: item.domain, desc: String(item.description ?? '').slice(0, TOOL_LIST_BUDGET.descChars) };
        if (used) entry.used = { count: Number(used.count ?? 0), lastAt: used.lastAt ?? null };
        const size = JSON.stringify(entry).length + 1;
        if (chars + size > budget && picked.length > 0) { truncated = true; break; }
        picked.push(entry);
        chars += size;
      }

      return JSON.stringify({
        ok: true,
        total: items.length,
        returned: picked.length,
        chars,
        budget,
        truncated,
        detail,
        ...(domain ? { domain } : {}),
        ...(tool ? { tool } : {}),
        // 她只能调总线层；DSH 层是宿主模型的工具，单独提示一句免得她误调。
        callableByYou: picked.filter(item => item.layer === 'bus').length,
        ...(truncated ? { hint: detail === 'full' && !tool ? '已按预算截断：用 tool 指定单个工具看完整参数。' : '已按预算截断：用 domain 缩小范围，或把 detail 改成 brief。' } : {}),
        items: picked
      });
    }
  });

  return true;
}
