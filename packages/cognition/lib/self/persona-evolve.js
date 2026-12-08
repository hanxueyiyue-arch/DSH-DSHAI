// 人设演化：把"支持到一定次数"的倾向晋升为「人设条目」。
//
// 规则（2026-11-30 与用户确认的方向）：
//   1. 门槛：支持数 ≥ 20，且反证 ≤ 支持的 25%
//   2. 晋升后：倾向标记 promoted、support/history 归档（不丢，可查）
//   3. 人设条目只留一句话 + 置信 + 晋升时间；后续新证据只更新"印证次数"
//   4. 与已有条目近义（≥0.75）的不重复晋升，也不新建新倾向
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { readJson, writeJsonAtomic, appendJsonl } from '../state/atomic.js';
import { labelSimilarity } from './traits.js';

export const PROMOTE_SUPPORT_MIN = 20;
export const PROMOTE_COUNTER_RATIO = 0.25;
// 0.70：与 traits 去重阈值(0.72)接近，但略宽——人设匹配宁可并进已有条目，不要重复晋升。
export const PERSONA_MATCH_SIMILARITY = 0.70;
export const PERSONA_INJECT_LIMIT = 20;
export const PERSONA_INJECT_CHARS = 2000;

const EVOLVED_FILE = 'documents/persona/evolved.json';

export function blankEvolved() {
  return { schema: 1, updatedAt: null, entries: [] };
}

export function normalizeEvolved(value) {
  const base = blankEvolved();
  if (!value || typeof value !== 'object') return base;
  const entries = (Array.isArray(value.entries) ? value.entries : [])
    .filter(row => row && typeof row === 'object' && typeof row.label === 'string')
    .map(row => ({
      id: String(row.id ?? `persona-${row.label}`),
      label: String(row.label).slice(0, 40),
      statement: String(row.statement ?? '').slice(0, 200),
      confidence: Number.isFinite(Number(row.confidence)) ? Number(row.confidence) : null,
      support: Number(row.support) || 0,
      counter: Number(row.counter) || 0,
      traitId: row.traitId ? String(row.traitId) : null,
      promotedAt: Number(row.promotedAt) || null,
      updatedAt: Number(row.updatedAt) || null,
      affirmCount: Number(row.affirmCount) || 0,
      revision: Number(row.revision) || 1,
      history: Array.isArray(row.history) ? row.history.slice(-20) : []
    }));
  return { ...base, updatedAt: value.updatedAt ?? null, entries };
}

export async function readEvolved(dataDir) {
  try {
    return normalizeEvolved(await readJson(join(dataDir, EVOLVED_FILE)));
  } catch {
    return blankEvolved();
  }
}

export async function writeEvolved(dataDir, state) {
  const next = { ...normalizeEvolved(state), updatedAt: new Date().toISOString() };
  await writeJsonAtomic(join(dataDir, EVOLVED_FILE), next);
  return next;
}

export function matchEvolved(entries, label) {
  const key = String(label ?? '').trim();
  if (!key) return null;
  let best = null;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const score = Math.max(
      labelSimilarity(key, entry.label ?? ''),
      labelSimilarity(key, entry.statement ?? '')
    );
    if (score >= PERSONA_MATCH_SIMILARITY && (!best || score > best.score)) best = { entry, score };
  }
  return best ? best.entry : null;
}

export function planPromotions(items, evolved, { now = Date.now() } = {}) {
  const entries = evolved?.entries ?? [];
  const plan = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || item.status !== 'active') continue;
    const support = Array.isArray(item.support) ? item.support.length : Number(item.supportCount) || 0;
    const counter = Array.isArray(item.counter) ? item.counter.length : Number(item.counterCount) || 0;
    if (support < PROMOTE_SUPPORT_MIN) continue;
    if (counter > Math.floor(support * PROMOTE_COUNTER_RATIO)) continue;
    if (matchEvolved(entries, item.label)) continue;
    plan.push({
      item,
      entry: {
        id: `persona-${item.id ?? item.label}`,
        label: String(item.label ?? '').slice(0, 40),
        statement: String(item.statement ?? '').slice(0, 200),
        confidence: Number.isFinite(Number(item.confidence)) ? Number(item.confidence) : null,
        support,
        counter,
        traitId: item.id ?? null,
        promotedAt: now,
        updatedAt: now,
        affirmCount: support,
        revision: 1,
        history: []
      }
    });
  }
  return plan;
}

export function applyPromotions(personality, evolved, plan, { now = Date.now() } = {}) {
  const items = Array.isArray(personality?.items) ? personality.items.slice() : [];
  const nextEvolved = normalizeEvolved(evolved);
  const archived = [];
  for (const { item, entry } of plan) {
    const index = items.findIndex(row => row?.id === item.id);
    if (index < 0) continue;
    const trait = items[index];
    archived.push({
      schema: 1,
      kind: 'persona-trait',
      at: now,
      traitId: trait.id,
      label: trait.label,
      statement: trait.statement,
      confidence: trait.confidence ?? null,
      support: Array.isArray(trait.support) ? trait.support : [],
      counter: Array.isArray(trait.counter) ? trait.counter : [],
      history: Array.isArray(trait.history) ? trait.history : []
    });
    items[index] = {
      ...trait,
      status: 'promoted',
      promotedTo: entry.id,
      promotedAt: now,
      updatedAt: now,
      support: [],
      counter: [],
      history: []
    };
    nextEvolved.entries.push(entry);
  }
  nextEvolved.updatedAt = new Date(now).toISOString();
  return { personality: { ...(personality ?? {}), items }, evolved: nextEvolved, archived };
}

// 已晋升为人设的倾向：新证据只更新"印证次数"，不再生成新倾向条目。
export function affirmEvolved(evolved, label, { now = Date.now() } = {}) {
  const entry = matchEvolved(evolved?.entries ?? [], label);
  if (!entry) return null;
  entry.affirmCount = Number(entry.affirmCount || 0) + 1;
  entry.updatedAt = now;
  entry.history = [...(entry.history ?? []), { at: now, kind: 'affirm' }].slice(-20);
  return entry;
}

export function formatEvolved(entries, { limit = PERSONA_INJECT_LIMIT, maxChars = PERSONA_INJECT_CHARS } = {}) {
  const list = (Array.isArray(entries) ? entries : [])
    .slice()
    .sort((a, b) => (Number(b.affirmCount) || 0) - (Number(a.affirmCount) || 0));
  const out = [];
  let used = 0;
  for (const entry of list) {
    if (out.length >= limit) break;
    const statement = String(entry.statement ?? entry.label ?? '').trim();
    if (!statement) continue;
    const row = {
      label: entry.label,
      statement,
      confidence: entry.confidence ?? null,
      affirmed: entry.affirmCount ?? 0
    };
    const size = JSON.stringify(row).length;
    if (used + size > maxChars && out.length > 0) break;
    used += size;
    out.push(row);
  }
  return out;
}

export async function appendPersonaTraitArchive(dataDir, rows, { now = Date.now() } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const d = new Date(now);
  const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  const dir = join(dataDir, 'archive');
  await mkdir(dir, { recursive: true });
  const file = join(dir, `persona-traits-${month}.jsonl`);
  for (const row of rows) await appendJsonl(file, row);
  return rows.length;
}
