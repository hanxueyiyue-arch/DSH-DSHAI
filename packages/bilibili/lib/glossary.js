// 专名校正：把已知的 ASR 错字映射回正确写法（例：「巨神智能」→「具身智能」）。
//
// 为什么用显式映射而不是自动纠错（2026-11-29 讨论）：
// - 自动编辑距离纠错在专名上误伤率高，宁可只改"用户明确给过的对照"；
// - 映射由 profile 的可信配置提供（asrCorrections），模型/视频内容不能自己加；
// - 先长后短替换，避免「智能」先把「具身智能」咬掉一半；
// - 每次替换都计数，写进结果供审计（改了几处、从什么改成什么）。

/** 把配置对象规整成可用的映射列表（长词优先）。 */
export function buildGlossary(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
  return Object.entries(map)
    .map(([from, to]) => ({ from: String(from ?? '').trim(), to: String(to ?? '').trim() }))
    .filter(row => row.from && row.to && row.from !== row.to)
    .sort((a, b) => b.from.length - a.from.length || a.from.localeCompare(b.from))
    .slice(0, 200);
}

/**
 * 对转写段落做替换。
 * @returns {{segments: Array, corrections: Array<{from,to,count}>}}
 */
export function applyGlossary(segments, glossary) {
  const list = Array.isArray(glossary) ? glossary : [];
  const rows = (Array.isArray(segments) ? segments : []).map(row => ({ ...row }));
  if (list.length === 0) return { segments: rows, corrections: [] };
  const counts = new Map();
  const out = rows.map(row => {
    let text = String(row.text ?? '');
    let changed = false;
    for (const rule of list) {
      if (!text.includes(rule.from)) continue;
      const parts = text.split(rule.from);
      const hits = parts.length - 1;
      if (hits <= 0) continue;
      text = parts.join(rule.to);
      changed = true;
      const key = `${rule.from}\u0000${rule.to}`;
      counts.set(key, (counts.get(key) ?? 0) + hits);
    }
    return changed ? { ...row, text, corrected: true } : row;
  });
  const corrections = [...counts.entries()]
    .map(([key, count]) => {
      const [from, to] = key.split('\u0000');
      return { from, to, count };
    })
    .sort((a, b) => b.count - a.count);
  return { segments: out, corrections };
}
