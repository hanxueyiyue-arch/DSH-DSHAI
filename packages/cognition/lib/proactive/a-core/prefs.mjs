// prefs.mjs — 偏好关系（不是量表）
//
// 053 的实测：把 `兴趣:写作 0.6` 这类数字塞进提示词，目标从"具体"退化成"泛化"
// （grounded 9/10 → 4/10）。原因：数字把"写作"抬成一个类别标签，模型去满足类别。
//
// 所以偏好改成**成对关系**，只给代码用，不进提示词：
//   prefs = { pairs: [['写作','看视频'], ['反思','折腾工具']] }   // a 比 b 更想
// 用途：候选之间比较（compare 的 prefer），以及系统候选排序。

/** 归一化：兼容旧的数值写法 */
export function normalizePrefs(raw) {
  if (!raw) return { pairs: [] };
  if (Array.isArray(raw)) return { pairs: raw.filter(p => Array.isArray(p) && p.length === 2).map(([a, b]) => [String(a), String(b)]) };
  if (Array.isArray(raw.pairs)) return normalizePrefs(raw.pairs);
  // 旧形态 { '兴趣:写作': 0.6 } → 丢弃数值，只保留"有这条偏好"这件事
  return { pairs: [] };
}

/** a 是否比 b 更想（含一跳传递） */
export function preferWith(pairs, a, b) {
  const P = pairs ?? [];
  const direct = (x, y) => P.some(([p, q]) => p === x && q === y);
  if (direct(a, b)) return true;
  // 一跳：a > c > b
  for (const [p, q] of P) if (p === a && P.some(([r, s]) => r === q && s === b)) return true;
  return false;
}

/** 偏好排序：给定候选（带 topic），返回按偏好排好的列表（稳定排序，无 topic 的保持原位） */
export function orderByPrefs(cands, pairs) {
  const list = [...(cands ?? [])];
  return list.sort((x, y) => {
    if (!x?.topic || !y?.topic) return 0;
    if (preferWith(pairs, x.topic, y.topic)) return -1;
    if (preferWith(pairs, y.topic, x.topic)) return 1;
    return 0;
  });
}

/** 提示词里只写"定性偏好"，不写数字（数字是泛化的来源） */
export function describePrefs(pairs) {
  const P = pairs ?? [];
  if (!P.length) return '';
  return P.slice(0, 3).map(([a, b]) => `更想${a}，不太想${b}`).join('；');
}
