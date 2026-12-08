// keys.mjs — 三种键，各管一件事，不许混用
//
// 1) experienceId：一条经历的身份。来源 = origin + scope + eventId。
//    同一次事件重放 → 同一个 experienceId → 只落一条。
// 2) 活动键（activityKey）：执行幂等。**不含 stepId**。
//    stepId 只进流水；进来就是 054 那个坑的复发（同材料第 2 步换身份证 → 再写一篇）。
//    形状沿用现有：action:m:<经验ID> / action:s:<闲置期序号>。
// 3) 准入键（memKey）：给以后对照 SurfCore 用，必须是 ^[A-Za-z0-9_-]{8,100}$。
//    所以它**不含冒号**，用 mem_ + sha256 前 32 位。
import crypto from 'node:crypto';

const HEX = (s, n) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, n);

export const KEY_RULE = /^[A-Za-z0-9_-]{8,100}$/;

export function experienceId({ origin, scope, eventId }) {
  if (!origin || !scope || !eventId) throw new Error('experienceId 需要 origin + scope + eventId');
  return 'exp_' + HEX(`${origin}|${scope}|${eventId}`, 12);
}

/** 有材料 → action:m:<经验ID>；无材料 → action:s:<闲置期序号>。与 054 修好后的格式一致。 */
export function activityKey({ experienceId: expId = null, idleEpoch = 0 }) {
  return expId ? `action:m:${expId}` : `action:s:${idleEpoch}`;
}

/** 准入键：只给"对照 SurfCore 的入库口子"用。规范化后取哈希，避开冒号与中文。 */
export function memKey({ kind, sourceRefs = [], namespace = 'dshai-local' }) {
  const canon = JSON.stringify([namespace, kind, [...sourceRefs].sort()]);
  return 'mem_' + crypto.createHash('sha256').update(canon).digest('hex').slice(0, 32);
}

export function fingerprint(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');
}
