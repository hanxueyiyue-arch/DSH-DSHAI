// D3 工作记忆（2026-12-01）
//
// 形态：memory.json 外层 `focus` 对象，不建独立文件。
// 只保存：活动标识、目标、最近检查点、未完成项、少量引用。
// 生命周期：开始 →（插话）挂起 → 恢复 → 完成/取消/过期释放。
// 动作是否已发出仍以 pendingActions 与可核验回执为准，focus 不参与重发。

export const FOCUS_REF_MAX = 5;
export const FOCUS_UNFINISHED_MAX = 5;
const GOAL_CHARS = 200;
const CHECKPOINT_CHARS = 240;

const asString = (value, max) => String(value ?? '').trim().slice(0, max);
const asList = (value, max) => (Array.isArray(value) ? value : [])
  .map(item => String(item ?? '').trim()).filter(Boolean).slice(0, max);

export function blankFocus() {
  return {
    activityId: null,
    videoId: null,
    goal: '',
    checkpoint: '',
    unfinished: [],
    refs: [],
    status: 'active',
    startedAt: null,
    updatedAt: null,
    suspendedAt: null,
    resumedAt: null,
    releasedAt: null,
    releaseReason: null
  };
}

/** 校验/归一化；返回 null 表示没有可用焦点（缺字段的旧数据按无焦点处理）。 */
export function normalizeFocus(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const activityId = asString(input.activityId, 80);
  if (!activityId) return null;
  const status = ['active', 'suspended'].includes(input.status) ? input.status : 'active';
  const base = blankFocus();
  return {
    ...base,
    activityId,
    videoId: asString(input.videoId, 80) || null,
    goal: asString(input.goal, GOAL_CHARS),
    checkpoint: asString(input.checkpoint, CHECKPOINT_CHARS),
    unfinished: asList(input.unfinished, FOCUS_UNFINISHED_MAX),
    refs: asList(input.refs, FOCUS_REF_MAX),
    status,
    startedAt: Number(input.startedAt) || null,
    updatedAt: Number(input.updatedAt) || null,
    suspendedAt: Number(input.suspendedAt) || null,
    resumedAt: Number(input.resumedAt) || null
  };
}

/** 开始一个活动；已有活动时按"插话挂起"处理，返回是否替换。 */
export function startFocus(memory, { activityId, videoId = null, goal = '', checkpoint = '', unfinished = [], refs = [] } = {}, { now = Date.now() } = {}) {
  const id = asString(activityId, 80);
  if (!id) return { ok: false, error: 'focus-activity-required' };
  const previous = normalizeFocus(memory?.focus);
  memory.focus = {
    ...blankFocus(),
    activityId: id,
    videoId: asString(videoId, 80) || null,
    goal: asString(goal, GOAL_CHARS),
    checkpoint: asString(checkpoint, CHECKPOINT_CHARS),
    unfinished: asList(unfinished, FOCUS_UNFINISHED_MAX),
    refs: asList(refs, FOCUS_REF_MAX),
    status: 'active',
    startedAt: now,
    updatedAt: now
  };
  return { ok: true, previousActivityId: previous?.activityId ?? null, focus: memory.focus };
}

/** 记录检查点（活动必须还在）。 */
export function checkpointFocus(memory, { checkpoint, unfinished, refs } = {}, { now = Date.now() } = {}) {
  const focus = normalizeFocus(memory?.focus);
  if (!focus) return { ok: false, error: 'focus-missing' };
  if (checkpoint !== undefined) focus.checkpoint = asString(checkpoint, CHECKPOINT_CHARS);
  if (unfinished !== undefined) focus.unfinished = asList(unfinished, FOCUS_UNFINISHED_MAX);
  if (refs !== undefined) focus.refs = asList(refs, FOCUS_REF_MAX);
  focus.updatedAt = now;
  memory.focus = focus;
  return { ok: true, focus };
}

/** 插话：把当前活动挂起，保留标识/目标/检查点，恢复时沿同一个活动 ID。 */
export function suspendFocus(memory, { now = Date.now() } = {}) {
  const focus = normalizeFocus(memory?.focus);
  if (!focus || focus.status === 'suspended') return { ok: false, error: 'focus-not-active' };
  focus.status = 'suspended';
  focus.suspendedAt = now;
  focus.updatedAt = now;
  memory.focus = focus;
  return { ok: true, focus };
}

/** 恢复：沿同一个活动 ID 回到 active。 */
export function resumeFocus(memory, { now = Date.now() } = {}) {
  const focus = normalizeFocus(memory?.focus);
  if (!focus) return { ok: false, error: 'focus-missing' };
  focus.status = 'active';
  focus.resumedAt = now;
  focus.updatedAt = now;
  memory.focus = focus;
  return { ok: true, focus };
}

/** 完成/取消/过期释放；releaseReason 记下来便于排查。 */
export function releaseFocus(memory, { reason = 'completed', now = Date.now() } = {}) {
  const focus = normalizeFocus(memory?.focus);
  if (!focus) return { ok: false, error: 'focus-missing' };
  memory.focus = null;
  return { ok: true, released: { ...focus, releasedAt: now, releaseReason: reason } };
}

/** 恢复时重新校验引用：只保留仍然存在的记忆 id。 */
export function validateFocusRefs(focus, memories = []) {
  const current = normalizeFocus(focus);
  if (!current) return null;
  const alive = new Set((Array.isArray(memories) ? memories : []).map(row => row?.id).filter(Boolean));
  const kept = current.refs.filter(id => alive.has(id));
  return { ...current, refs: kept, refsDropped: current.refs.length - kept.length };
}

const WATCH_TOOL = /watch|bili|video/i;

/** 把 nextFrom（秒数或时间串）转成 mm:ss；非法值原样截断。 */
export function formatNextFrom(value) {
  const text = String(value ?? '').trim();
  if (/^\d+(\.\d+)?$/.test(text)) {
    const total = Math.max(0, Math.floor(Number(text)));
    const mm = String(Math.floor(total / 60)).padStart(2, '0');
    const ss = String(total % 60).padStart(2, '0');
    return `${mm}:${ss}`;
  }
  return text.slice(0, 40);
}

/**
 * 观看类回执自动记录：只认正常 bili.watch 回执里的 `result.nextFrom`。
 * 视频编号来自**匹配的工具调用**；只有同一视频的回执才更新当前进度。
 * 没有焦点时自动建任务；别的视频的回执不动当前进度。
 */
export function applyReceiptToFocus(memory, event, { videoId = null } = {}) {
  const payload = event?.payload ?? {};
  if (payload.ok === false) return { ok: false, error: 'receipt-failed' };
  const tool = String(payload.tool ?? '');
  if (tool && !WATCH_TOOL.test(tool)) return { ok: false, error: 'not-watch-tool' };
  const nextFrom = payload?.result?.nextFrom;
  if (nextFrom === undefined || nextFrom === null || String(nextFrom).trim() === '') {
    return { ok: false, error: 'no-nextFrom' };
  }
  const now = Number(event?.at) || Date.now();
  const checkpoint = `看到 ${formatNextFrom(nextFrom)}`;
  const previous = normalizeFocus(memory?.focus);
  const incomingId = asString(videoId ?? payload?.target ?? payload?.result?.videoId, 80) || null;

  // 已有任务且是另一条视频：不更新当前进度。
  if (previous?.videoId && incomingId && previous.videoId !== incomingId) {
    return { ok: false, error: 'other-video', videoId: incomingId };
  }

  const target = String(payload?.target ?? payload?.result?.target ?? incomingId ?? '').trim();
  const focus = previous ?? {
    ...blankFocus(),
    activityId: `watch-${String(payload?.correlationId ?? incomingId ?? now).slice(0, 60)}`,
    videoId: incomingId,
    goal: target ? `看 ${target}` : '观看视频',
    status: 'active',
    startedAt: now
  };
  if (!focus.videoId && incomingId) focus.videoId = incomingId;
  focus.checkpoint = checkpoint;
  focus.updatedAt = now;
  memory.focus = focus;
  return { ok: true, checkpoint, tool, created: !previous, activityId: focus.activityId, videoId: focus.videoId };
}
