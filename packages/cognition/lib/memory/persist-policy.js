// 写入侧持久化策略（P1 源头治理）。
//
// 由来（2026-11-30 整改）：1452 条记忆里 648 条是"动作回执"——发送、沉默、唤醒排程、
// 工具回执。它们记录的是"这一轮发生了什么"，不是"以后还用得上的东西"：
//   - 665 条里 92 条沉默记录 recallCount 全为 0、38 条唤醒回执也全为 0；
//   - 发送回执虽然带了她自己说的话，但经历本体已经在 experience/ 与 episodes 里；
//   - 工具回执是调试信息（错误码、空结果），本来就不该进长期记忆。
//
// 判定必须看 source，不能看 title：实测按 title 正则会漏掉 6 条新文案回执
// （`bilibili.watch 没有反应` / `用 diary.write 做事` 等），而文案会随改版漂移。
//
// 本模块是纯函数：不读状态、不写盘、不依赖时间，方便在 addMemory 入口直接判定。
// 返回 { persist:false, reason } 表示"只写经历/日志，不建长期记忆"，**不是错误**。

/** 只写经历、不建长期记忆的来源层级。 */
export const LOG_LEVELS = Object.freeze(['action-result', 'silence']);

/** action-result 下按意图细分的原因码；缺 intentType 的旧数据一律当回执。 */
export const ACTION_RESULT_REASONS = Object.freeze({
  send: 'send-record',
  wake: 'schedule-record',
  invoke: 'tool-receipt'
});

/**
 * 判定一条候选记忆能否进入长期记忆。
 *
 * @param {{kind?:string, source?:object}} input 与 addMemory 入参同形
 * @returns {{persist:boolean, reason?:string, level?:string}}
 */
export function persistDecision(input = {}) {
  const source = input?.source && typeof input.source === 'object' ? input.source : {};
  const level = source.level;

  if (level === 'silence') {
    return { persist: false, reason: 'silence-record', level };
  }

  if (level === 'action-result') {
    const intentType = typeof source.intentType === 'string' ? source.intentType : null;
    const reason = (intentType && ACTION_RESULT_REASONS[intentType]) || 'tool-receipt';
    return { persist: false, reason, level };
  }

  return { persist: true, level: level ?? null };
}
