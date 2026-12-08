// state.mjs — 状态层：六维标量 + 闭式结算 + 落盘
// 铁律：时间只出现在指数里，不出现在 if 里（没有轮询、没有 tick）

export const DIMS = ['v', 'a', 'tau', 'iota', 'o', 'h'];

// 回拉基线（"她的常态"）。L3：只有人工确认才改，本轮固定。
export const BASE = { v: 0.00, a: 0.25, tau: 0.15, iota: 0.10, o: 0.20, h: 0.10 };

// 时间常数（毫秒）：V1.1 §4.1/4.2 的 90min / 15min / 6h / 5min / 24h / 3h
export const TCONST = {
  v: 5_400_000, a: 900_000, tau: 21_600_000,
  iota: 300_000, o: 86_400_000, h: 10_800_000,
};

const RANGE = { v: [-1, 1], a: [0, 1], tau: [0, 1], iota: [0, 1], o: [0, 1], h: [0, 1] };
const clip = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

/**
 * 状态对象。字段就是契约，见 README 字段表。
 * prefs / material 是「情景偏好常量」——一次性写入、不自我演化（D-046 保守选项）。
 */
export function createState(seed = {}) {
  return {
    schema: 1,
    revision: 0,
    t: seed.t ?? Date.now(),
    x: { ...BASE, ...(seed.x ?? {}) },
    base: { ...BASE, ...(seed.base ?? {}) },
    T: { ...TCONST, ...(seed.T ?? {}) },
    idle: { settled: false, epoch: 0 },      // settled = 边沿标记；epoch = 第几次闲置
    chain: { id: 'c-0', steps: 0 },          // steps = 本次闲置期的活动请求计数
    pick: 0,                                  // 全平局时的择一游标（确定性）
    prefs: { ...(seed.prefs ?? {}) },        // 例：{'兴趣:写作':0.6,'兴趣:媒体':0.3}
    material: { ...(seed.material ?? {}) },  // 例：{hasWritingIdea:true, hasClip:false, openQuestions:[]}
    goals: [],
    toolTries: {},                      // { idelEpoch: [toolId...] } 本次闲置期试过什么
    toolExhausted: {},
    thoughts: [],                       // 她的想法（滚动 20 条，不是记忆库）
    activity: [],                       // 活动流水（cognition 形状：kind 开放 + reason 自然语言，滚动 200）
    done: [],                                 // 已执行过的 activityId（供 proposer 过滤，防重复提案）
    deadLetter: [],
    log: [],
    seenEvents: [],                          // 幂等：已处理事件 id
  };
}

/** 闭式结算：x(t) = base + (x0 - base)·e^(−Δt/T)。Δt 多大都能一次算对。 */
export function settle(st, nowMs = Date.now()) {
  const dt = Math.max(0, nowMs - st.t);
  for (const d of DIMS) {
    const b = st.base[d];
    st.x[d] = b + (st.x[d] - b) * Math.exp(-dt / st.T[d]);
  }
  st.t = nowMs;
  return dt;
}

/** 事件更新（离散）：settle 之后再加减，并 clip。 */
export function nudge(st, dim, delta) {
  const [lo, hi] = RANGE[dim];
  st.x[dim] = clip(st.x[dim] + delta, lo, hi);
  return st.x[dim];
}

export function setDim(st, dim, value) {
  const [lo, hi] = RANGE[dim];
  st.x[dim] = clip(value, lo, hi);
  return st.x[dim];
}

/** 原始快照：相似度判分只比对副本，避免被判分过程改写状态 */
export function snapshot(st) {
  return JSON.parse(JSON.stringify(st));
}

/** 只读摘要：给判分器和日志用 */
export function digest(st) {
  return {
    revision: st.revision,
    x: Object.fromEntries(DIMS.map(d => [d, Number(st.x[d].toFixed(4))])),
    idle: { ...st.idle },
    chain: { ...st.chain },
    goals: st.goals.length,
  };
}
