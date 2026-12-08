// D2 · 字段分层（2026-12-01）
//
// 目标：让"这条记忆讲谁、还有没有效、在哪一层"成为可查询字段，而不是靠标题猜。
// 约束：只加字段，存储仍是 memory.json；不改变召回与注入行为。
//
// 三组字段：
//   subject:       owner | self | external | unknown
//   temporalScope: temporary | ongoing | historical   （temporary 必须有 validUntil）
//   traceLevel:    L0 | L1 | L2 | L3                  （原文/情景/主旨/认知）
//
// 回填原则：能从来源与 kind 明确判定的才推断；判不出的 subject 标 unknown，不猜。

import { validUntilTime } from './validity.js';

export const SUBJECTS = ['owner', 'self', 'external', 'unknown'];
export const TEMPORAL_SCOPES = ['temporary', 'ongoing', 'historical'];
export const TRACE_LEVELS = ['L0', 'L1', 'L2', 'L3'];

const OWNER_LEVELS = new Set(['owner-message', 'owner-feedback']);
const SELF_LEVELS = new Set(['self-plan', 'reflection', 'insight']);
const EXTERNAL_LEVELS = new Set(['tool', 'observation']);
const EVENT_KINDS = new Set(['action', 'observation']);

function finite(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** 讲谁：来源明确的才判定，否则 unknown。 */
export function inferSubject(row) {
  const level = String(row?.source?.level ?? '');
  if (OWNER_LEVELS.has(level)) return 'owner';
  if (SELF_LEVELS.has(level)) return 'self';
  if (EXTERNAL_LEVELS.has(level)) return 'external';
  // 用户求助/提问类事实，来源常是 owner-message；没有来源信息的不猜。
  return 'unknown';
}

/** 还有没有效：只有明确的截止时间才判临时（仅有开始时间不改变标签）；
 *  截止已过=历史；没有截止时按事件形状判定。 */
export function inferTemporalScope(row, now = Date.now()) {
  const until = validUntilTime(row);
  if (until !== null) return now > until ? 'historical' : 'temporary';
  const kind = String(row?.kind ?? '');
  const layer = String(row?.layer ?? '');
  if (EVENT_KINDS.has(kind) || layer === 'episodic') return 'historical';
  return 'ongoing';
}

/** 在哪一层：认知=主旨/认知，情景与动作=情景，原文不在记忆行里（L0 是 experience）。 */
export function inferTraceLevel(row) {
  const kind = String(row?.kind ?? '');
  if (kind === 'insight' || kind === 'inference') return 'L3';
  if (EVENT_KINDS.has(kind)) return 'L1';
  const layer = String(row?.layer ?? '');
  if (layer === 'episodic') return 'L1';
  return 'L2';
}

function validEnum(value, allowed) {
  return typeof value === 'string' && allowed.includes(value);
}

/**
 * 给一行补字段；已有合法值不覆盖（幂等）。temporary 缺 validUntil 时退回 ongoing，
 * 避免产生"永远有效却没到期时间"的临时记忆。
 */
export function applyLayering(row, { now = Date.now() } = {}) {
  if (!row || typeof row !== 'object') return row;
  const next = { ...row };
  next.subject = validEnum(next.subject, SUBJECTS) ? next.subject : inferSubject(next);
  const until = validUntilTime(next);
  let scope = validEnum(next.temporalScope, TEMPORAL_SCOPES) ? next.temporalScope : inferTemporalScope(next, now);
  // temporary 必须有截止时间；缺截止退回 ongoing。已过截止归 historical。
  if (scope === 'temporary' && until === null) scope = 'ongoing';
  else if (until !== null && now > until) scope = 'historical';
  next.temporalScope = scope;
  next.traceLevel = validEnum(next.traceLevel, TRACE_LEVELS) ? next.traceLevel : inferTraceLevel(next);
  return next;
}

/** 校验（供回填与写入时断言）：返回问题列表，空数组表示合法。 */
export function validateLayering(row) {
  const issues = [];
  if (!validEnum(row?.subject, SUBJECTS)) issues.push('subject');
  if (!validEnum(row?.temporalScope, TEMPORAL_SCOPES)) issues.push('temporalScope');
  if (!validEnum(row?.traceLevel, TRACE_LEVELS)) issues.push('traceLevel');
  // temporary 只认明确的截止时间；仅有开始时间不算。
  if (row?.temporalScope === 'temporary' && validUntilTime(row) === null) {
    issues.push('temporary-without-validUntil');
  }
  return issues;
}

/** 统计补齐情况（回填脚本与测试共用）。 */
export function layeringStats(rows) {
  const stats = {
    total: Array.isArray(rows) ? rows.length : 0,
    missingSubject: 0,
    missingTemporalScope: 0,
    missingTraceLevel: 0,
    subject: {},
    temporalScope: {},
    traceLevel: {}
  };
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!validEnum(row?.subject, SUBJECTS)) stats.missingSubject += 1;
    if (!validEnum(row?.temporalScope, TEMPORAL_SCOPES)) stats.missingTemporalScope += 1;
    if (!validEnum(row?.traceLevel, TRACE_LEVELS)) stats.missingTraceLevel += 1;
    if (validEnum(row?.subject, SUBJECTS)) stats.subject[row.subject] = (stats.subject[row.subject] || 0) + 1;
    if (validEnum(row?.temporalScope, TEMPORAL_SCOPES)) stats.temporalScope[row.temporalScope] = (stats.temporalScope[row.temporalScope] || 0) + 1;
    if (validEnum(row?.traceLevel, TRACE_LEVELS)) stats.traceLevel[row.traceLevel] = (stats.traceLevel[row.traceLevel] || 0) + 1;
  }
  return stats;
}
