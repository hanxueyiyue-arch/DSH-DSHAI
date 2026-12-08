// alarm.mjs — 她自己设的一次性小闹钟（纯逻辑，不含定时器）
//
// 这是整个方案里唯一允许存在的"定时器"来源，形态必须严格：
//   · 她自己设（不是系统节奏）
//   · 一次性（响过就没了，除非她再约）
//   · 单闹钟（新的覆盖旧的）
//   · 落盘（进程重启后惰性检查，过期不补发）
//   · 让位（用户正在聊天时不自醒；聊完接回原预约，且不记为"她选择休息"）
//
// 本模块只做状态与判定；真正的 setTimeout 由宿主（her.mjs）持有。

export const ALARM_SCOPE = Object.freeze({ SELF: 'self', OWNER: 'owner' });

/** 预约：单闹钟，覆盖旧的 */
export function book(st, { minutes, now = Date.now(), scope = ALARM_SCOPE.SELF, raw = '', reason = '' } = {}) {
  const m = Math.max(1, Math.round(Number(minutes)));
  if (!Number.isFinite(m)) return null;
  st.pendingAlarm = {
    dueAt: now + m * 60_000,
    minutes: m,
    scope,
    bookedAt: now,
    raw: String(raw).slice(0, 60),
    reason: String(reason).slice(0, 80),
    recovery: false,
  };
  return st.pendingAlarm;
}

/** 明确不约：清掉（她这轮选择不再唤醒自己） */
export function cancel(st) {
  const had = st.pendingAlarm ?? null;
  st.pendingAlarm = null;
  return had;
}

/** 到点了吗（惰性判断，不轮询） */
export function dueOf(st, now = Date.now()) {
  const a = st.pendingAlarm;
  if (!a || !Number.isFinite(Number(a.dueAt))) return { due: false, alarm: null };
  return { due: Number(a.dueAt) <= now, alarm: a };
}

/** 消费：先落盘再执行（重启不重放） */
export function consume(st) {
  const a = st.pendingAlarm ?? null;
  st.pendingAlarm = null;
  return a;
}

/**
 * 让位：用户正在实际聊天时不醒。
 * 注意判据是「有聊天请求在途」，不是「窗口开着」——窗口开着人可能不在。
 */
export const CHAT_INFLIGHT_TTL_MS = 10 * 60_000;

export function shouldYield({ chatInFlight = 0, inFlightSince = 0, now = Date.now() } = {}) {
  if (!(Number(chatInFlight) > 0)) return false;
  // 错误路径可能不回调 afterChat：超时就当没在聊，否则她会永远醒不来
  if (inFlightSince && Number(now) - Number(inFlightSince) > CHAT_INFLIGHT_TTL_MS) return false;
  return true;
}

/**
 * 让位后接回原预约：dueAt 保持不变（聊天结束时它可能已经过期，那就立刻到期）。
 * 关键：不增加任何"她醒过"的计数，也不写进她的唤醒历史。
 */
export function restoreAfterYield(st, alarm) {
  if (!alarm) return null;
  st.pendingAlarm = { ...alarm };
  return st.pendingAlarm;
}

/** 浏览器/Node 定时器能接受的最大延迟 */
export const MAX_TIMER_DELAY = 2_147_483_647;

/** 到下一次该定多久（毫秒，至少 1） */
export function delayUntil(alarm, now = Date.now()) {
  if (!alarm) return null;
  return Math.min(MAX_TIMER_DELAY, Math.max(1, Number(alarm.dueAt) - now));
}

/**
 * 含糊输出补救：最多一次。用上一次确认过的间隔。
 * 已补救过还含糊 → 不再补，交回给她（下一个真实事件再决定）。
 */
export function planRecovery(st, { kind, lastMinutes = null, priorRecovery = null, now = Date.now(), scope = ALARM_SCOPE.SELF } = {}) {
  if (kind !== 'ambiguous' && kind !== 'invalid') return { action: 'none' };
  const prev = st.pendingAlarm;
  const alreadyRecovered = Boolean(priorRecovery ?? prev?.recovery);
  // 注意：不能直接 Number()——Number(null) === 0，会凭空补出一个 1 分钟的闹钟
  const hasLast = lastMinutes !== null && lastMinutes !== undefined && lastMinutes !== '';
  const raw = hasLast ? Number(lastMinutes) : Number(prev?.minutes);
  const minutes = Number.isFinite(raw) && raw >= 1 ? raw : null;
  if (alreadyRecovered || minutes === null) {
    return { action: 'give-up', reason: alreadyRecovered ? 'already-recovered' : 'no-known-interval' };
  }
  const alarm = book(st, { minutes, now, scope, raw: `recovery:${kind}` });
  alarm.recovery = true;
  return { action: 'recovered', alarm };
}
