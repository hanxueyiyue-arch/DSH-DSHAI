// longterm.mjs — 长期记忆怎么"变模糊但不忘"
//
// 两个独立的轴（负责人 2026-12-07 的桂林例子）：
//   strength（强度）：**还能不能想起来** —— 锚定记忆几乎不衰减，降到很低也保留"有这回事"
//   clarity （清晰度）：**想起多少细节** —— 可以一路降到 0
//
// 桂林：25 岁还记得 8 岁去过，具体什么都不记得了 —— 强度高、清晰度≈0。
//
// 三条纪律：
//   1. **读取时结算**（闭式指数），没有后台任务、没有定时器、不调模型 —— 电脑零负担
//   2. **不截字**：模糊=少给字段，不是把句子切一半
//   3. 追问原话时走 resolveSource 翻原始经历，跟"想不想得起"无关
import { STRONG_DENY } from './polarity.mjs';

export const LT = Object.freeze({
  clarityHalfLifeDays: 14,     // 细节：14 天掉一半
  strengthHalfLifeDays: 180,   // 强度：普通记忆半年掉一半
  persistentHalfLifeDays: 730, // 持久：两年才掉一半
  anchorStrengthHalfLife: 36500, // 锚定记忆：100 年才掉一半（等价于不衰减）
  full: 0.6,                   // clarity 阈值
  gist: 0.2,
  trace: 0.05,
  existence: 0.8,              // strength 高于此且 clarity 极低 → 只提醒"有这回事"
  forgetBelow: 0.2,            // strength 低于此且非锚定 → 淡出普通召回
});

const DAY = 86_400_000;
const decay = (dt, half) => Math.pow(0.5, Math.max(0, dt) / (half * DAY));

/** 一条记忆现在有多强 / 多清晰 */
export function stateOf(mem, now = Date.now()) {
  const dt = (now - Number(mem?.at ?? now)) / 1;
  const anchored = isAnchored(mem);
  // 三档强度半衰：protected 不衰减 / persistent 730 天 / normal 180 天
  const halfDays = anchored ? null
    : (mem?.tier === 'persistent' ? LT.persistentHalfLifeDays : LT.strengthHalfLifeDays);
  let strength = (halfDays === null)
    ? Number(mem?.strength0 ?? 0.95)
    : (Number(mem?.strength0 ?? 0.9)) * decay(dt, halfDays);
  // 复习效应：被召回过的记忆更强（不封顶到 1 以上，只补回一点）
  strength = Math.min(1, strength + Math.min(0.3, (Number(mem?.recallCount) || 0) * 0.05));
  const clarity = (Number(mem?.clarity0 ?? 1)) * decay(dt, LT.clarityHalfLifeDays);
  return { strength: Number(strength.toFixed(4)), clarity: Number(clarity.toFixed(4)), anchored };
}

export function isAnchored(mem) {
  if (mem?.pinned === true) return true;
  if (mem?.tier === 'protected') return true;   // cue.mjs 的受保护档，强度同样不衰减
  const a = mem?.anchors ?? [];
  return Array.isArray(a) && a.some(x => x === 'initial' || x === 'milestone' || x === 'pinned');
}

/** 这条记忆此刻该以什么颗粒度出现 */
export function granularityOf(mem, now = Date.now()) {
  const { strength, clarity, anchored } = stateOf(mem, now);
  // 清晰度只管"给不给细节"，**不负责判生死**；生死由强度决定。
  if (anchored) {
    if (clarity >= LT.full) return { level: 'full', strength, clarity, anchored };
    if (clarity >= LT.gist) return { level: 'gist', strength, clarity, anchored };
    return { level: 'existence', strength, clarity, anchored };   // 细节全无，但"有这回事"
  }
  if (strength < LT.forgetBelow) return { level: 'forgotten', strength, clarity, anchored };
  if (clarity >= LT.full) return { level: 'full', strength, clarity, anchored };
  if (clarity >= LT.gist) return { level: 'gist', strength, clarity, anchored };
  return { level: 'trace', strength, clarity, anchored };          // 还有大意，细节没了
}

/**
 * 渲染成她"想起"的样子——**靠字段取舍，不是截字**。
 * @param {object} mem { subject, action, detail, at, anchors, pinned, recallCount }
 */
export function recallText(mem, now = Date.now()) {
  const g = granularityOf(mem, now);
  const s = mem?.subject ?? '';
  // 动作字段只放短动作（"去过""改到周五"）；整句塞进来时不当作可回忆内容
  const rawAction = String(mem?.action ?? '');
  const a = rawAction.length <= 16 ? rawAction : '';
  const d = mem?.detail ?? '';
  switch (g.level) {
    case 'full': return `${s}${a}${d ? '，' + d : ''}。`;
    case 'gist': return `${s}${a}。`;
    case 'trace': return `好像${a}${s}的样子，细节想不起来了。`;
    case 'existence': return `有过这么一回事：${s}${a}。具体记不清了。`;
    default: return '';   // forgotten：不出现
  }
}

/** 整库视图：挑出现在能出现的，按强度×清晰度排序 */
export function recallAll(mems = [], { now = Date.now(), limit = 3 } = {}) {
  return mems
    .map(m => ({ mem: m, ...granularityOf(m, now) }))
    .filter(x => x.level !== 'forgotten')
    .map(x => ({ ...x, text: recallText(x.mem, now), score: Number((x.strength * (0.3 + 0.7 * x.clarity)).toFixed(4)) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/** 被想起 = 复习（调用方在真的用到时调；不是定时器） */
export function touchRecall(mem) {
  mem.recallCount = (Number(mem.recallCount) || 0) + 1;
  mem.lastRecalledAt = Date.now();
  return mem;
}
