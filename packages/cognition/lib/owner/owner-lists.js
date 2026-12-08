// 和用户的约定 / 用户的偏好：两份由她自己维护的清单（2026-11-29）。
//
// 为什么不用记忆里的 preference 层：
//   后台抽取把"随口一提"也当约定，越积越多、还分不清规则与感受。
//   这里改成两个独立文件，由她通过 owner.* 工具自己增删改，后台不再自动产出。
//
// 文件：<root>/documents/owner/rules.json、preferences.json
// 每条：{ id, text, evidence, at, updatedAt, count, history[] }
//   注入只用 text；evidence（原话/依据）、时间、次数只给面板看，不进每轮上下文。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const OWNER_DIR = 'documents/owner';
export const OWNER_KINDS = Object.freeze(['rules', 'preferences']);
export const OWNER_KIND_LABEL = Object.freeze({
  rules: '和用户的约定',
  preferences: '用户的偏好'
});

const fileOf = (root, kind) => join(root, OWNER_DIR, `${kind}.json`);

export function normalizeOwnerKind(kind) {
  const value = String(kind ?? '').trim();
  return OWNER_KINDS.includes(value) ? value : null;
}

export function readOwnerList(root, kind) {
  const k = normalizeOwnerKind(kind);
  if (!k) return { ok: false, reason: 'bad-kind' };
  const file = fileOf(root, k);
  if (!existsSync(file)) return { ok: true, kind: k, items: [], updatedAt: null };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const items = Array.isArray(parsed?.items) ? parsed.items.filter(row => row && typeof row.text === 'string') : [];
    return { ok: true, kind: k, items, updatedAt: Number(parsed?.updatedAt) || null };
  } catch {
    // 文件坏了当空的处理，但明确告诉调用方，方便她重建
    return { ok: true, kind: k, items: [], updatedAt: null, degraded: 'unreadable' };
  }
}

export function writeOwnerList(root, kind, data, { now = Date.now() } = {}) {
  const k = normalizeOwnerKind(kind);
  if (!k) return { ok: false, reason: 'bad-kind' };
  const file = fileOf(root, k);
  mkdirSync(dirname(file), { recursive: true });
  const payload = {
    version: 1,
    kind: k,
    updatedAt: now,
    items: Array.isArray(data?.items) ? data.items : []
  };
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
  return { ok: true, kind: k, count: payload.items.length, updatedAt: now };
}

const cleanText = (value, max = 300) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const newId = (kind, now) => `${kind === 'rules' ? 'rule' : 'pref'}-${now}-${Math.random().toString(36).slice(2, 6)}`;

export function addOwnerItem(root, kind, { text, evidence = '', now = Date.now() } = {}) {
  const k = normalizeOwnerKind(kind);
  if (!k) return { ok: false, reason: 'bad-kind' };
  const body = cleanText(text);
  if (!body) return { ok: false, reason: 'empty-text' };
  const current = readOwnerList(root, k);
  const items = current.items.slice();
  const id = newId(k, now);
  const row = {
    id,
    text: body,
    evidence: cleanText(evidence, 500),
    at: now,
    updatedAt: now,
    count: 1,
    history: [{ at: now, action: 'created', text: body }]
  };
  items.push(row);
  const saved = writeOwnerList(root, k, { items }, { now });
  if (!saved.ok) return saved;
  return { ok: true, item: row, items, count: items.length };
}

export function updateOwnerItem(root, kind, { id, text, evidence, note = '', now = Date.now() } = {}) {
  const k = normalizeOwnerKind(kind);
  if (!k) return { ok: false, reason: 'bad-kind' };
  const wanted = String(id ?? '').trim();
  const current = readOwnerList(root, k);
  const items = current.items.map(row => ({ ...row }));
  const target = items.find(row => row.id === wanted);
  if (!target) return { ok: false, reason: 'unknown-id', id: wanted };
  const nextText = text === undefined ? target.text : cleanText(text);
  if (!nextText) return { ok: false, reason: 'empty-text' };
  const before = { text: target.text, evidence: target.evidence };
  target.text = nextText;
  if (evidence !== undefined) target.evidence = cleanText(evidence, 500);
  target.updatedAt = now;
  target.history = Array.isArray(target.history) ? target.history : [];
  target.history.push({ at: now, action: 'updated', before, text: target.text, note: cleanText(note, 200) });
  const saved = writeOwnerList(root, k, { items }, { now });
  if (!saved.ok) return saved;
  return { ok: true, item: target, items, count: items.length };
}

export function removeOwnerItem(root, kind, { id, reason = '', now = Date.now() } = {}) {
  const k = normalizeOwnerKind(kind);
  if (!k) return { ok: false, reason: 'bad-kind' };
  const wanted = String(id ?? '').trim();
  const current = readOwnerList(root, k);
  const target = current.items.find(row => row.id === wanted);
  if (!target) return { ok: false, reason: 'unknown-id', id: wanted };
  const items = current.items
    .filter(row => row.id !== wanted)
    .map(row => ({ ...row }));
  const saved = writeOwnerList(root, k, { items }, { now });
  if (!saved.ok) return saved;
  return { ok: true, removed: { id: wanted, text: target.text, reason: cleanText(reason, 200) }, items, count: items.length };
}

/** 只把 text 拼成注入用的一行行（不带引用/时间/次数）。 */
export function formatOwnerListForInjection(list, { maxItems = 40 } = {}) {
  if (!list?.ok) return { lines: [], chars: 0, total: 0 };
  const rows = Array.isArray(list.items) ? list.items : [];
  const lines = rows.slice(0, maxItems).map(row => String(row.text ?? '').trim()).filter(Boolean);
  return { lines, chars: lines.join('\n').length, total: rows.length };
}

/** 两份清单一起读（注入用）。 */
export function readOwnerLists(root) {
  const rules = readOwnerList(root, 'rules');
  const preferences = readOwnerList(root, 'preferences');
  return { rules, preferences };
}
