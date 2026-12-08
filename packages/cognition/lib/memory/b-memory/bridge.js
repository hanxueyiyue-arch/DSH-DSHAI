// B-记忆层桥（批次 1 临时接线）
//
// 职责边界：
//   - 只负责把 Cognition 的事件原样记成 B 的经历（experience）；
//   - 写前检查同一 eventId 的正文/归属，冲突显式返回；
//   - 读回时映射成 Cognition 事件形状，供 history.query 使用；
//   - 不调模型、不做长期记忆准入（编码门仍由宿主提供）。
//
// 来源：12-memory-m0/lib/store.mjs、keys.mjs、queue.mjs（原样 vendored）。
import { openStore } from './store.mjs';
import { createWriter } from './queue.mjs';
import { openWorkingStore } from './working-store.mjs';
import { recallText } from './longterm.mjs';
import { importLegacyMemory } from './legacy-import.js';

const HISTORY_TYPES = new Set(['owner-message', 'speech-out', 'speech-blocked', 'tool-call', 'tool-result']);

function textOf(event) {
  const p = event?.payload ?? {};
  if (typeof p.text === 'string') return p.text;
  if (typeof p.reason === 'string') return p.reason;
  if (typeof p.tool === 'string') return p.tool;
  // tool-result 的真实正文在 payload.result 里（总线不回顶层 text）：
  // 不补这一层，B 经历会以 empty-text 被丢弃，后面的 observe() 只能拿到 experience-missing。
  if (event?.type === 'tool-result' || p.result || p.items) {
    const result = p.result && typeof p.result === 'object' ? p.result : null;
    const items = Array.isArray(p.items) ? p.items
      : (Array.isArray(result?.items) ? result.items : []);
    if (items.length) {
      const text = items
        .map(item => `${String(item?.title ?? '').slice(0, 120)}：${String(item?.excerpt ?? item?.desc ?? '').slice(0, 800)}`)
        .join('\n')
        .trim();
      if (text) return text.slice(0, 4000);
    }
    if (result) return JSON.stringify(result).slice(0, 4000);
  }
  return '';
}

function actorOf(event) {
  if (event?.type === 'speech-out' || event?.actor?.kind === 'self') return 'self';
  return event?.actor?.kind === 'system' ? 'system' : 'owner';
}

function typeOf(event) {
  return HISTORY_TYPES.has(event?.type) ? event.type : null;
}

export function createBMemory({ file = ':memory:', workingFile = null, origin = 'cognition', now = () => Date.now() } = {}) {
  const store = openStore(file);
  const writer = createWriter({ store, now });
  let working;
  try {
    working = workingFile ? openWorkingStore(workingFile) : null;
  } catch (error) {
    store.close();
    throw error;
  }

  function projectExperience(event, scope) {
    const eventId = String(event?.id ?? '').trim();
    const kind = typeOf(event);
    const text = textOf(event);
    if (!eventId || !kind || !text.trim()) return null;
    return {
      eventId, origin, kind, text, activityId: null,
      scope: String(scope ?? (event.channel || event.source?.platform || 'bili-dm')).slice(0, 64),
      occurredAt: Number.isFinite(Number(event.at)) ? Number(event.at) : now(),
      actor: actorOf(event)
    };
  }

  function record(event, { scope } = {}) {
    const eventId = String(event?.id ?? '').trim();
    if (!eventId) return { ok: false, error: 'event-id-required' };
    const type = typeOf(event);
    // 非聊天/工具事件（tick、maintenance、self-turn 等）不进历史，避免把系统理由当用户原话。
    if (!type) return { ok: false, skipped: 'unsupported-type', eventId };
    const ev = projectExperience(event, scope);
    // 空文本事件（维护、tick 等）不进 B，避免无内容经历污染历史。
    if (!ev) return { ok: false, error: 'empty-text', eventId };
    const existing = store.raw.prepare('select id,eventId,actor,kind,text,scope from experience where eventId = ?').get(eventId);
    if (existing) {
      const same = String(existing.text) === ev.text && existing.actor === ev.actor
        && existing.kind === ev.kind && String(existing.scope) === ev.scope;
      if (!same) return { ok: false, conflict: true, eventId, id: existing.id };
      return { ok: true, reused: true, id: existing.id };
    }
    writer.enqueue(ev);
    const drained = writer.drain();
    const row = store.raw.prepare('select id from experience where eventId = ?').get(eventId);
    return { ok: true, stored: Boolean(row), id: row?.id ?? null, drained };
  }

  function records() {
    const rows = store.raw.prepare('select * from experience order by occurredAt asc, id asc').all();
    return rows.map(row => ({
      event: {
        id: row.eventId,
        type: row.kind,
        at: row.occurredAt,
        channel: row.scope,
        actor: { kind: row.actor === 'self' ? 'self' : (row.actor === 'system' ? 'system' : 'owner') },
        payload: { text: row.text }
      }
    }));
  }

  function stats() {
    return store.raw.prepare('select count(*) as n from experience').get().n;
  }

  // ---------- 规则门（零模型）：承诺 / 更正 ----------
  const COMMIT_RE = /(记住|记一下|别忘了|要记得|约好|定在|约定|提醒我)/;
  const REPLACE_RE = /(改成|改为|改到|换到|调整成|调整到|提前到|推迟到|取消)/;
  const PREFERENCE_RE = /(我喜欢|我不喜欢|我讨厌|我最喜欢|我害怕)/;

  /** 从更正句里取"改的是哪件事"：看牙改到四点 → 看牙。取不出就返回空串。 */
  function subjectOf(text) {
    const raw = String(text ?? '').trim();
    let subject = '';
    const m = raw.match(/^(?:把|将)?(.+?)(?:改成|改为|改到|换到|调整成|调整到|提前到|推迟到|取消)/);
    if (m) subject = m[1];
    if (!subject && /取消/.test(raw)) subject = raw.split('取消').pop() ?? '';
    return subject.trim().replace(/^(那个|这个|上次的?)/, '').trim();
  }

  function fillText(memoryId, text, at) {
    try { store.raw.prepare('update memory set subject = ?, detail = ?, at = ? where id = ?').run(text, text, at, memoryId); } catch { /* 旧表没有这些列时忽略 */ }
  }

  /** 观察记忆：subject 留短标题，detail 存正文，避免标题被正文覆盖。 */
  function fillObservation(memoryId, title, text, at) {
    const subject = String(title ?? '').trim() || String(text).slice(0, 80);
    try { store.raw.prepare('update memory set subject = ?, detail = ?, at = ? where id = ?').run(subject, text, at, memoryId); } catch { /* 旧表没有这些列时忽略 */ }
  }

  function countLegacy() {
    try { return store.raw.prepare('select count(*) as n from memory where legacyId is not null').get().n; } catch { return 0; }
  }

  function countMemories() {
    return store.raw.prepare('select count(*) as n from memory').get().n;
  }

  /** 管理界面读 B 的长期记忆（映射成 Cognition 记忆形状）。 */
  function listMemories({ limit = 200, offset = 0, kind = null, layer = null } = {}) {
    const rows = store.raw.prepare('select * from memory order by occurredAt desc').all();
    return rows.filter(row => (!kind || row.layer === kind) && (!layer || row.layer === layer))
      .slice(offset, offset + limit)
      .map(row => ({
        id: row.id, kind: row.layer || 'fact', layer: row.layer,
        title: row.subject || row.gist || '', content: row.detail || row.gist || '',
        tags: [], importance: 3, createdAt: new Date(Number(row.createdAt) || Date.now()).toISOString(),
        occurredAt: Number(row.occurredAt) || Number(row.at) || Date.now(),
        source: (() => { try { return JSON.parse(row.legacyRefs || '{}'); } catch { return {}; } })(),
        subject: row.subject ?? null, traceLevel: null, temporalScope: null,
        legacyId: row.legacyId ?? null, status: row.status
      }));
  }

  /**
   * 最近的"亲眼看过"：只取由 tool-result 经历准入的观察记忆。
   * 模型输入里的 recentObservations 从这里来；B 模式下旧 memory.json 不再新增观察，
   * 只读旧库会让它永远以为"刚看的东西不在眼前"。
   */
  function recentObservations({ limit = 3 } = {}) {
    const rows = store.raw.prepare(`
      select m.id, m.subject, m.gist, m.detail, m.occurredAt, m.at, m.createdAt, e.kind as experienceKind
      from memory m
      join source_ref sr on sr.memoryId = m.id and sr.type = 'experience'
      join experience e on e.id = sr.refId
      where m.status != 'superseded' and e.kind = 'tool-result'
      order by coalesce(m.occurredAt, m.at, m.createdAt) desc
      limit ?
    `).all(Math.max(1, Math.min(10, Number(limit) || 3)));
    return rows.map(row => ({
      id: row.id,
      kind: 'observation',
      layer: 'episodic',
      title: String(row.subject || row.gist || '').slice(0, 80),
      content: String(row.detail || row.gist || '').slice(0, 1200),
      occurredAt: Number(row.occurredAt) || Number(row.at) || Number(row.createdAt) || Date.now()
    }));
  }

  /** 首次启动：把旧 memory.json 的行导入 B（幂等，按 legacyId 去重）。 */
  function importLegacy(rows, { records = [], episodes = [], now: at = now() } = {}) {
    return importLegacyMemory(store, rows, { records, episodes, now: at, projectExperience });
  }
  function observe({ title = '', text = '', eventId = '', at = now() } = {}) {
    const eventKey = String(eventId ?? '').trim();
    if (!eventKey || !String(text).trim()) return { ok: false, error: 'empty' };
    const exp = store.raw.prepare('select id from experience where eventId = ?').get(eventKey);
    if (!exp) return { ok: false, error: 'experience-missing' };
    const existed = store.raw.prepare("select memoryId from source_ref where type = 'experience' and refId = ?").get(exp.id);
    if (existed) return { ok: true, reused: true, memoryId: existed.memoryId };
    const candidateId = `obs_${exp.id.slice(0, 56)}`;
    const gist = String(title ?? '').trim() || String(text).slice(0, 80);
    const admitted = store.admitCandidate({ candidateId, gist, layer: 'episodic', sourceRefs: [exp.id], occurredAt: at });
    if (admitted?.memoryId) {
      // observationInput 的正文本身是「标题：正文」，标题已单独存 subject，这里去掉重复前缀。
      const raw = String(text).trim();
      const prefix = `${gist}：`;
      const detail = raw.startsWith(prefix) ? raw.slice(prefix.length).trim() : raw;
      fillObservation(admitted.memoryId, gist, detail, at);
    }
    return { ok: true, admitted: true, ...admitted };
  }

  function remember(event) {
    const eventId = String(event?.id ?? '').trim();
    const text = textOf(event);
    if (!eventId || !text.trim()) return { ok: false, skipped: 'empty' };
    const exp = store.raw.prepare('select id from experience where eventId = ?').get(eventId);
    if (!exp) return { ok: false, error: 'experience-missing' };
    // 只有可信的用户输入才能触发承诺/偏好/更正规则；她自己的回复只留原话。
    if (event?.actor?.kind !== 'owner') return { ok: false, skipped: 'not-owner' };
    const ref = exp.id;
    const existed = store.raw.prepare("select memoryId from source_ref where type = 'experience' and refId = ?").get(ref);
    if (existed) return { ok: true, reused: true, memoryId: existed.memoryId };

    if (REPLACE_RE.test(text)) {
      // 只改"能确定是哪件事"的那条；指代不清就保留原话，等确认。
      const subject = subjectOf(text);
      if (!subject) return { ok: false, skipped: 'correction-target-unclear' };
      const alive = store.raw.prepare("select * from memory where status != 'superseded'").all();
      const hits = alive.filter(row => String(row.gist).includes(subject));
      if (hits.length !== 1) return { ok: false, skipped: 'correction-target-ambiguous', subject, hits: hits.length };
      const corrected = store.correctMemory({ memoryId: hits[0].id, gist: text, sourceRefs: [ref], reason: 'rule-correction' });
      if (corrected?.memoryId) fillText(corrected.memoryId, text, Number(event?.at) || now());
      return { ok: true, corrected: true, subject, ...corrected };
    }
    if (COMMIT_RE.test(text) || PREFERENCE_RE.test(text)) {
      const candidateId = `cand_${ref.slice(0, 60)}`;
      store.putCandidate({ id: candidateId, gist: text, sourceRefs: [ref], proposedKind: 'commitment', reason: 'rule-commitment', status: 'pending', createdAt: now() });
      const admitted = store.admitCandidate({ candidateId, gist: text, layer: 'episodic', sourceRefs: [ref], occurredAt: Number(event?.at) || now() });
      if (admitted?.memoryId) fillText(admitted.memoryId, text, Number(event?.at) || now());
      return { ok: true, admitted: true, ...admitted };
    }
    return { ok: false, skipped: 'not-rule' };
  }

  function memories() {
    return store.raw.prepare('select id, gist, status, version, supersedes, supersededBy, legacyId from memory order by createdAt asc').all();
  }

  /** 从导入的长期记忆里按关键词想起几条（按真实时间淡化后的文本）。 */
  function recall(query, { limit = 3, now: at = now() } = {}) {
    const q = String(query ?? '').trim();
    if (!q) return [];
    const rows = store.raw.prepare("select * from memory where status != 'superseded'").all();
    const step = q.length > 2 ? 2 : 1;
    return rows
      .map(row => {
        const hay = `${row.gist ?? ''}${row.subject ?? ''}${row.detail ?? ''}`;
        let score = 0;
        for (let i = 0; i + step <= q.length; i += step) if (hay.includes(q.slice(i, i + step))) score += 1;
        return { row, score };
      })
      .filter(item => item.score >= 2)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ row, score }) => ({
        id: row.id,
        kind: 'memory',
        text: recallText({ ...row, sourceRefs: JSON.parse(row.sourceRefs || '[]') }, at),
        score
      }));
  }

  /** B 工作记忆的只读投影：映射成 Cognition focus 的形状；没有 B working 库时返回 null。 */
  function focusProjection() {
    if (!working) return null;
    const items = working.items().filter(item => item?.itemId);
    if (!items.length) return null;
    const latest = items[items.length - 1];
    return {
      activityId: latest.itemId,
      videoId: working.meta(`video:${latest.itemId}`) || null,
      goal: latest.subject ?? '',
      checkpoint: latest.current || latest.text || '',
      unfinished: readActivityList('unfinished', latest.itemId) ?? items.map(item => item.text).filter(Boolean).slice(0, 5),
      refs: readActivityList('refs', latest.itemId) ?? [],
      status: latest.state === 'suspended' ? 'suspended' : 'active'
    };
  }

  function readActivityList(field, activityId) {
    try {
      return JSON.parse(working.meta(`${field}:${activityId}`) ?? 'null');
    } catch { return null; }
  }

  function importLegacyFocus(focus) {
    if (!working || working.meta('legacyFocusImported')) return;
    working.db.exec('BEGIN');
    try {
      if (focus && !working.items({ includeDone: true }).length) {
        startActivity({ ...focus, at: focus.updatedAt ?? focus.startedAt ?? now() });
        if (focus.status === 'suspended') suspendActivity({ activityId: focus.activityId });
        working.meta(`unfinished:${focus.activityId}`, JSON.stringify(focus.unfinished));
      }
      working.meta('legacyFocusImported', '1');
      working.db.exec('COMMIT');
    } catch (error) {
      working.db.exec('ROLLBACK');
      throw error;
    }
  }

  // ---------- B 工作记忆写入（单写验收用；正式切换前只在隔离测试启用） ----------
  function itemOf(itemId) {
    if (!working) return null;
    return working.items({ includeDone: true }).find(item => item.itemId === itemId) ?? null;
  }

  function startActivity({ activityId, goal = '', checkpoint = '', videoId = null, refs = [], at = now() } = {}) {
    if (!working || !activityId) return { ok: false, error: 'working-missing' };
    working.putItem({ itemId: activityId, subject: goal, state: 'active', current: checkpoint, text: goal, at, done: false });
    if (videoId) working.meta(`video:${activityId}`, videoId);
    if (Array.isArray(refs) && refs.length) working.meta(`refs:${activityId}`, JSON.stringify(refs));
    return { ok: true };
  }

  function updateActivity({ activityId, state, checkpoint, at = now() } = {}) {
    const item = itemOf(activityId);
    if (!item) return { ok: false, error: 'activity-missing' };
    working.putItem({
      ...item,
      state: state ?? item.state,
      current: checkpoint ?? item.current,
      at
    });
    return { ok: true };
  }

  /** 观看回执：只更新同一视频；别的视频回执不动进度。 */
  function applyWatchReceipt({ activityId, videoId = null, checkpoint = '', at = now() } = {}) {
    const proj = focusProjection();
    const id = activityId ?? proj?.activityId;
    const item = id ? itemOf(id) : null;
    if (!item) return { ok: false, error: 'activity-missing' };
    const known = working.meta(`video:${id}`);
    if (known && videoId && known !== videoId) return { ok: false, skipped: 'other-video' };
    if (!known && videoId) working.meta(`video:${id}`, videoId);
    working.putItem({ ...item, current: checkpoint, state: 'active', at });
    return { ok: true, videoId: videoId ?? known ?? null };
  }

  function suspendActivity({ activityId, at = now() } = {}) {
    return updateActivity({ activityId, state: 'suspended', at });
  }

  function resumeActivity({ activityId, at = now() } = {}) {
    return updateActivity({ activityId, state: 'active', at });
  }

  function releaseActivity({ activityId, at = now() } = {}) {
    const item = itemOf(activityId);
    if (!item) return { ok: false, error: 'activity-missing' };
    working.putItem({ ...item, state: 'done', done: true, at });
    return { ok: true };
  }

  let closed = false;
  return {
    record, remember, observe, records, memories, recall, focusProjection,
    importLegacy, countLegacy, countMemories, listMemories, recentObservations, importLegacyFocus,
    startActivity, updateActivity, applyWatchReceipt, suspendActivity, resumeActivity, releaseActivity,
    stats, close() {
      if (closed) return;
      closed = true;
      try { working?.close(); } finally { store.close(); }
    }
  };
}
