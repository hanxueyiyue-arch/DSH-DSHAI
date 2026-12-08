// 提炼队列的忙/热闸门（桩）：只回答"现在能不能跑一次提炼"，不调模型、不读温度。
export const REFINE_LIMITS = Object.freeze({ maxTempC: 82 });

export function shouldRefine({ busy = false, tempC = null, maxTempC = REFINE_LIMITS.maxTempC } = {}) {
  if (busy) return { run: false, reason: 'busy' };
  if (tempC === null || tempC === undefined || !Number.isFinite(Number(tempC))) {
    return { run: false, reason: 'temp-unreadable' };
  }
  if (Number(tempC) >= maxTempC) return { run: false, reason: 'too-hot', tempC: Number(tempC) };
  return { run: true, reason: 'ok', tempC: Number(tempC) };
}
