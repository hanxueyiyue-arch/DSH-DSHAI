// 单状态根：加载、原子保存、经历/活动追加。
// 所有写操作串行；读取直接返回内存中的当前对象。

import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { readJson, readText, writeJsonAtomic, appendJsonl } from './atomic.js';
import { ACTIVITY_TAIL_MAX, blankBehavior, blankMemory, blankSelf, normalizeBehavior, normalizeMemory, normalizeSelf } from './schema.js';
import { acquireLock } from '../host/lock.js';
import { appendEventOnce, loadGraph, readEvents, rebuild } from '../memory/assoc-store.js';
import { scanDiaries, readDiary as readJournalDiary } from '../memory/journal-store.js';
import { dailyFile, listJsonlFiles, pickPart } from './paths.js';

// 台账按「月目录 + 日文件」存：路径规则见 state/paths.js。
// 旧的 `YYYY-MM.jsonl` 仍可被读到（迁移期兼容），新写入一律按日。

// 归档文件名用「本地年月」：YYYY-MM.jsonl。
function monthOf(at) {
  const d = new Date(Number(at) || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

// experience 落盘前剔除的字段：预算审计在 budget 账本，能力目录在 catalog/current.json。
// 只剔除落盘副本，内存里的 event 不动（循环仍在用 payload.capabilities 选工具）。
function slimExperienceEvent(event) {
  if (!event || typeof event !== 'object') return event;
  const { budget, ...rest } = event;
  const payload = rest.payload && typeof rest.payload === 'object' ? { ...rest.payload } : rest.payload;
  if (payload && typeof payload === 'object') delete payload.capabilities;
  const direction = rest.direction === 'out' ? 'out' : 'in';
  // 通道：QQ 事件带 source.platform；B 站私信没有，按默认通道记。
  const channel = rest.channel || rest.source?.platform || payload?.channel || 'bili-dm';
  return { ...rest, direction, channel, payload };
}

// trace 的 decide.input 只留计数：要细节看 stages.recall。
const COUNT_KEYS = ['recent', 'memoryIds', 'tools', 'openLoops', 'diary', 'insights', 'traits', 'allowedActions'];
function compactDecideInput(input) {
  if (!input || typeof input !== 'object') return input;
  const out = {};
  for (const key of COUNT_KEYS) {
    if (Array.isArray(input[key])) out[key] = input[key].length;
  }
  return out;
}

function slimTrace(trace) {
  if (!trace || typeof trace !== 'object') return trace;
  const stages = trace.stages && typeof trace.stages === 'object' ? { ...trace.stages } : trace.stages;
  if (stages && stages.decide && typeof stages.decide === 'object') {
    const decide = { ...stages.decide };
    if (decide.input) decide.input = compactDecideInput(decide.input);
    stages.decide = decide;
  }
  return { ...trace, stages };
}


export function createStore({
  root,
  clock = () => Date.now(),
  lock = true,
  eventLogMaxBytes = 4 * 1024 * 1024
} = {}) {
  if (!root) throw new Error('createStore: 缺少状态根');

  const paths = {
    self: join(root, 'self.json'),
    memory: join(root, 'memory.json'),
    behavior: join(root, 'behavior.json'),
    skills: join(root, 'catalog', 'tool-usage.json'),
    lastTools: join(root, 'catalog', 'last-tools.json'),
    queryState: join(root, 'catalog', 'history-query.json'),
    alarms: join(root, 'schedule', 'alarms.json'),
    lock: join(root, 'run.lock')
  };
  const dirs = {
    experience: join(root, 'experience'),
    diary: join(root, 'diary'),
    archive: join(root, 'archive'),
    activity: join(root, 'activity'),
    trace: join(root, 'trace'),
    events: join(root, 'events'),
    associations: join(root, 'associations'),
    personality: join(root, 'personality'),
    catalog: join(root, 'catalog'),
    schedule: join(root, 'schedule')
  };

  let self = null;
  let memory = null;
  let behavior = null;
  let lockHandle = null;
  let eventLogSeq = 0;
  let ensurePromise = null;
  let tail = Promise.resolve();
  const nowIso = () => new Date(clock()).toISOString();

  function serialize(task) {
    const next = tail.then(task, task);
    tail = next.catch(() => undefined);
    return next;
  }

  async function ensure() {
    if (!ensurePromise) {
      ensurePromise = (async () => {
        await Promise.all([
          mkdir(dirs.experience, { recursive: true }),
          mkdir(dirs.diary, { recursive: true }),
          mkdir(dirs.archive, { recursive: true }),
          mkdir(dirs.activity, { recursive: true }),
          mkdir(dirs.trace, { recursive: true }),
          mkdir(dirs.events, { recursive: true }),
          mkdir(dirs.associations, { recursive: true }),
          mkdir(dirs.personality, { recursive: true }),
          mkdir(dirs.catalog, { recursive: true }),
          mkdir(dirs.schedule, { recursive: true })
        ]);
        if (lock) lockHandle = await acquireLock(paths.lock, { clock });

        const loadedSelf = await readJson(paths.self);
        const loadedMemory = await readJson(paths.memory);
        const loadedBehavior = await readJson(paths.behavior);

        self = loadedSelf === null ? blankSelf() : normalizeSelf(loadedSelf);
        memory = loadedMemory === null ? blankMemory() : normalizeMemory(loadedMemory);
        behavior = loadedBehavior === null ? blankBehavior(clock()) : normalizeBehavior(loadedBehavior);

        if (loadedSelf === null) await writeJsonAtomic(paths.self, self);
        if (loadedMemory === null) await writeJsonAtomic(paths.memory, memory);
        if (loadedBehavior === null) await writeJsonAtomic(paths.behavior, behavior);
      })();
    }
    return ensurePromise;
  }

  // 合并写入（2026-11-30）：一轮里多次 save 不立刻落盘，回合结束统一 flush 一次。
  // 注意：读路径读的是内存对象，行为不变；但进程在回合中途崩溃会丢掉本轮改动。
  let coalescing = false;
  const dirty = new Set();

  function beginCoalesce() {
    coalescing = true;
    dirty.clear();
  }

  async function flushCoalesce() {
    coalescing = false;
    const pending = [...dirty];
    dirty.clear();
    if (pending.includes("memory")) await writeJsonAtomic(paths.memory, memory);
    if (pending.includes("behavior")) await writeJsonAtomic(paths.behavior, behavior);
    if (pending.includes("self")) await writeJsonAtomic(paths.self, self);
    return pending;
  }

  async function saveSelf(mutator) {
    await ensure();
    return serialize(async () => {
      mutator(self);
      self.updatedAt = nowIso();
      if (coalescing) { dirty.add('self'); return self; }
      await writeJsonAtomic(paths.self, self);
      return self;
    });
  }

  async function saveMemory(mutator) {
    await ensure();
    return serialize(async () => {
      mutator(memory);
      memory.updatedAt = nowIso();
      if (coalescing) { dirty.add('memory'); return memory; }
      await writeJsonAtomic(paths.memory, memory);
      return memory;
    });
  }

  async function saveBehavior(mutator) {
    await ensure();
    return serialize(async () => {
      mutator(behavior);
      behavior.updatedAt = nowIso();
      if (coalescing) { dirty.add('behavior'); return behavior; }
      await writeJsonAtomic(paths.behavior, behavior);
      return behavior;
    });
  }

  // 工具使用印象：独立小文件，不设上限、不做衰减（见 capability/skills.js）
  let skills = null;
  async function readSkills() {
    await ensure();
    if (skills === null) {
      const loaded = await readJson(paths.skills);
      skills = loaded ?? { schema: 1, updatedAt: nowIso(), items: [] };
    }
    return skills;
  }

  async function saveSkills(mutator) {
    await ensure();
    return serialize(async () => {
      const current = skills ?? await readJson(paths.skills) ?? { schema: 1, updatedAt: nowIso(), items: [] };
      skills = typeof mutator === 'function' ? mutator(current) : current;
      skills.updatedAt = nowIso();
      await writeJsonAtomic(paths.skills, skills);
      return skills;
    });
  }

  // 闹钟/日程：独立小文件 schedule/alarms.json
  let alarms = null;
  async function readAlarms() {
    await ensure();
    if (alarms === null) {
      const loaded = await readJson(paths.alarms);
      alarms = loaded ?? { schema: 1, updatedAt: nowIso(), lastCheckAt: 0, items: [] };
    }
    return alarms;
  }

  async function saveAlarms(mutator) {
    await ensure();
    return serialize(async () => {
      const current = alarms ?? await readJson(paths.alarms) ?? { schema: 1, updatedAt: nowIso(), lastCheckAt: 0, items: [] };
      alarms = typeof mutator === 'function' ? mutator(current) : current;
      alarms.updatedAt = nowIso();
      await writeJsonAtomic(paths.alarms, alarms);
      return alarms;
    });
  }

  async function appendExperience(event) {
    await ensure();
    const at = Number.isFinite(event?.at) ? event.at : clock();
    const slim = slimExperienceEvent(event);
    const record = { schema: 1, kind: 'event', receivedAt: clock(), event: slim };
    const file = await pickPart(dirs.experience, at, Buffer.byteLength(JSON.stringify(record)));
    await appendJsonl(file, record);
    // 工具目录变了就补一行变更事件，让台账自解释（改名前后能对上）。
    try {
      await recordToolChanges(event, at);
    } catch {
      // 目录比对失败不影响事件落盘。
    }
  }

  async function readLastTools() {
    const data = await readJson(paths.lastTools);
    return data && Array.isArray(data.tools) ? data : null;
  }

  // 查询状态：记录"这次对话里已经给她看过哪些"，供重查时排除/回补。
  // 按 查询键 分组，会话空闲由调用方按时长清理。
  async function readQueryState() {
    const data = await readJson(paths.queryState);
    return data && typeof data === 'object' && data.sessions && typeof data.sessions === 'object'
      ? data
      : { schema: 1, sessions: {} };
  }

  async function writeQueryState(next) {
    await ensure();
    await writeJsonAtomic(paths.queryState, next);
    return next;
  }

  async function writeToolEvent(at, payload) {
    const event = {
      id: `tool-change-${at}-${randomUUID()}`,
      type: payload.type,
      direction: 'in',
      at,
      actor: { kind: 'system' },
      payload
    };
    const record = { schema: 1, kind: 'event', receivedAt: clock(), event };
    const file = await pickPart(dirs.experience, at, Buffer.byteLength(JSON.stringify(record)));
    await appendJsonl(file, record);
  }

  async function recordToolChanges(event, at) {
    const caps = event?.payload?.capabilities;
    if (!Array.isArray(caps) || caps.length === 0) return;
    const now = caps
      .filter(item => item && typeof item.tool === 'string' && item.tool)
      .map(item => ({ tool: item.tool, description: String(item.description ?? '') }));
    if (now.length === 0) return;
    const prev = await readLastTools();
    if (!prev) {
      await writeJsonAtomic(paths.lastTools, { schema: 1, at, tools: now });
      return;
    }
    const prevByTool = new Map(prev.tools.map(item => [item.tool, item.description ?? '']));
    const nowByTool = new Map(now.map(item => [item.tool, item.description ?? '']));
    let removed = [...prevByTool.keys()].filter(tool => !nowByTool.has(tool));
    let added = [...nowByTool.keys()].filter(tool => !prevByTool.has(tool));
    if (removed.length === 0 && added.length === 0) return;

    // 改名判定：一旧一新描述完全一致才算；描述也变了就分别记 added/removed，不猜。
    const renames = [];
    for (const from of [...removed]) {
      const desc = prevByTool.get(from);
      const match = desc
        ? added.find(to => nowByTool.get(to) === desc)
        : null;
      if (!match) continue;
      renames.push({ from, to: match });
      removed = removed.filter(item => item !== from);
      added = added.filter(item => item !== match);
    }
    for (const pair of renames) {
      await writeToolEvent(at, { type: 'tool-renamed', from: pair.from, to: pair.to });
    }
    if (removed.length > 0) await writeToolEvent(at, { type: 'tool-removed', tools: removed });
    if (added.length > 0) await writeToolEvent(at, { type: 'tool-added', tools: added });
    await writeJsonAtomic(paths.lastTools, { schema: 1, at, tools: now });
  }

  async function readExperience() {
    await ensure();
    const files = await listJsonlFiles(dirs.experience);
    const records = [];
    for (const file of files) {
      let text = '';
      try {
        text = await readText(file.path);
      } catch {
        continue;
      }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const record = JSON.parse(line);
          if (record?.event?.id) records.push(record);
        } catch {
          // 损坏行跳过；反思会因缺少原始证据而拒绝提交。
        }
      }
    }
    return records.sort((a, b) => Number(a?.event?.at ?? 0) - Number(b?.event?.at ?? 0));
  }

  async function appendActivity(row) {
    await ensure();
    const at = Number.isFinite(row?.at) ? row.at : clock();
    const entry = { schema: 1, ...row, at };
    const file = await pickPart(dirs.activity, at, Buffer.byteLength(JSON.stringify(entry)));
    await appendJsonl(file, entry);
    await saveMemory(memory => {
      memory.activity.push(entry);
      memory.activity = memory.activity.slice(-ACTIVITY_TAIL_MAX);
    });
    return entry;
  }

  // 事件收发日志（R3）：先落盘再向调用方确认，重启后据此恢复未完成事件。
  // 日志只追加，最新状态由读取端按 id 归并；不把日志当作第二份认知状态。
  // 超过单段容量时改名分段，绝不删除历史；读取端按段顺序归并。
  async function appendEventRecord(event, { status = 'pending', detail = null } = {}) {
    await ensure();
    const at = Number.isFinite(event?.at) ? event.at : clock();
    const entry = {
      schema: 1,
      id: String(event?.id ?? ''),
      status,
      at,
      recordedAt: clock(),
      ...(detail ? { detail } : {}),
      event
    };
    const logPath = join(dirs.events, 'log.jsonl');
    const info = await stat(logPath).catch(() => null);
    if (info && info.size >= eventLogMaxBytes) {
      const stamp = new Date(clock()).toISOString().replace(/[:.]/g, '-');
      const seq = String(eventLogSeq).padStart(6, '0');
      eventLogSeq += 1;
      await rename(logPath, join(dirs.events, `log-${stamp}-${seq}.jsonl`));
    }
    await appendJsonl(logPath, entry);
    return entry;
  }

  async function readEventLog() {
    await ensure();
    const byId = new Map();
    const names = (await readdir(dirs.events))
      .filter(name => name === 'log.jsonl' || /^log-.*\.jsonl$/.test(name))
      .sort();
    for (const name of names) {
      const text = await readText(join(dirs.events, name));
      if (!text) continue;
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line);
          if (!row?.id) continue;
          byId.set(row.id, row);
        } catch {
          // 损坏行忽略；原始日志仍在磁盘上可人工检查。
        }
      }
    }
    return byId;
  }

  // 待回执行动的持久化日志：内存视图只是尾部缓存，恢复以这里为准。
  async function appendAssociationEvent(event) {
    await ensure();
    return appendEventOnce(dirs.associations, event);
  }

  /** P7 人格修订的 append-only 审计流；behavior.json 只是当前视图。 */
  async function appendPersonalityRevision(row) {
    await ensure();
    const entry = { schema: 1, recordedAt: nowIso(), ...row };
    await appendJsonl(join(dirs.personality, 'revisions.jsonl'), entry);
    return entry;
  }

  function readAssociationEvents() {
    return readEvents(dirs.associations);
  }

  function loadAssociationGraph() {
    return loadGraph(dirs.associations);
  }

  async function rebuildAssociations() {
    await ensure();
    return rebuild(dirs.associations);
  }

  async function appendPendingAction(entry) {
    await ensure();
    await appendJsonl(join(dirs.events, 'pending-actions.jsonl'), {
      schema: 1,
      op: 'pending',
      at: clock(),
      actionId: entry.actionId,
      correlationId: entry.correlationId,
      entry
    });
    return entry;
  }

  async function appendPendingResolved({ actionId, correlationId, outcome = 'resolved', backfilled = false }) {
    await ensure();
    await appendJsonl(join(dirs.events, 'pending-actions.jsonl'), {
      schema: 1,
      op: 'resolved',
      at: clock(),
      actionId,
      correlationId,
      outcome,
      ...(backfilled ? { backfilled: true } : {})
    });
  }

  // 维护：把 pending-actions 压回"未结算 + 最近 N 天已结算"，其余丢弃。
  // 为什么可以丢：它是动作级 WAL，只对"还能回执的动作"和"最近排查"有用。
  async function compactPendingActions({ now = Date.now(), keepDays = 7 } = {}) {
    await ensure();
    const file = join(dirs.events, 'pending-actions.jsonl');
    const text = await readText(file);
    if (!text) return { ok: true, kept: 0, dropped: 0 };
    const cutoff = now - keepDays * 86_400_000;
    const rows = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch { /* 坏行丢弃 */ }
    }
    const groups = new Map();
    for (const row of rows) {
      const id = row?.actionId;
      if (!id) continue;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(row);
    }
    const keep = [];
    let dropped = 0;
    for (const group of groups.values()) {
      const last = group[group.length - 1];
      const settled = last?.op === 'resolved' || last?.op === 'failed';
      const at = Number(last?.at) || 0;
      if (!settled || at >= cutoff) keep.push(...group);
      else dropped += group.length;
    }
    keep.sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, keep.map(row => JSON.stringify(row)).join('\n') + (keep.length ? '\n' : ''), 'utf8');
    // 覆盖前先备份一份（只留最近 3 份）：压缩逻辑万一出错还能捞回来。
    try {
      const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
      writeFileSync(join(dirs.events, `pending-actions.${stamp}.bak`), text, 'utf8');
      const backups = (await readdir(dirs.events))
        .filter(name => /^pending-actions\..*\.bak$/.test(name))
        .sort();
      for (const name of backups.slice(0, Math.max(0, backups.length - 3))) {
        try { await rm(join(dirs.events, name), { force: true }); } catch { /* 清理失败不影响压缩 */ }
      }
    } catch { /* 备份失败不阻止压缩：tmp 还在，rename 前失败不会破坏原文件 */ }
    renameSync(tmp, file);
    return { ok: true, kept: keep.length, dropped };
  }

  // 维护：滚动出来的旧事件日志按天清理（保留最近 N 天）；当前 log.jsonl 不动。
  async function pruneEventLogs({ now = Date.now(), keepDays = 14 } = {}) {
    await ensure();
    const cutoff = now - keepDays * 86_400_000;
    const names = (await readdir(dirs.events)).filter(name => /^log-.*\.jsonl$/.test(name));
    let removed = 0;
    for (const name of names) {
      const file = join(dirs.events, name);
      const info = await stat(file).catch(() => null);
      if (!info) continue;
      if (Number(info.mtimeMs) >= cutoff) continue;
      await rm(file, { force: true });
      removed += 1;
    }
    return { ok: true, removed, scanned: names.length };
  }

  async function readPendingActions() {
    await ensure();
    const text = await readText(join(dirs.events, 'pending-actions.jsonl'));
    const byAction = new Map();
    if (!text) return [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row?.op === 'pending' && row.entry?.actionId) {
          byAction.set(row.entry.actionId, row.entry);
        } else if (row?.op === 'resolved' && row.actionId) {
          byAction.delete(row.actionId);
        }
      } catch {
        // 损坏行忽略；不删原文件。
      }
    }
    return [...byAction.values()];
  }

  async function readDiary(id) {
    await ensure();
    const got = readJournalDiary(root, id);
    if (got.ok) return got.text;
    // 兼容旧布局：diary/<id>.md 没有 index.json。
    return readText(join(dirs.diary, `${id}.md`));
  }

  async function listDiaries() {
    await ensure();
    const rows = scanDiaries(root);
    if (rows.length > 0) return rows;
    const at = clock();
    return (memory.diaryIndex ?? []).map(row => ({
      id: row.id,
      date: row.date,
      title: row.title,
      revision: 0,
      bytes: 0,
      archived: false,
      createdAt: row.createdAt ?? at,
      updatedAt: row.updatedAt ?? at
    }));
  }

  // 验收需要：每次循环的阶段摘要单独存，失败时能定位断在召回还是决策。
  async function appendTrace(trace) {
    await ensure();
    const at = Number.isFinite(trace?.at) ? trace.at : clock();
    const entry = { schema: 1, ...slimTrace(trace), at };
    const file = await pickPart(dirs.trace, at, Buffer.byteLength(JSON.stringify(entry)));
    await appendJsonl(file, entry);
    return entry;
  }

  async function readTraces({ limit = 20 } = {}) {
    await ensure();
    const size = Math.min(Math.max(Number(limit) || 20, 1), 500);
    const files = await listJsonlFiles(dirs.trace);
    const rows = [];
    for (const file of files) {
      const text = await readText(file.path);
      if (!text) continue;
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          rows.push(JSON.parse(line));
        } catch {
          // 单行损坏不拖垮验收读取；文件本身仍按 jsonl 追加。
        }
      }
    }
    return rows.sort((a, b) => Number(a?.at ?? 0) - Number(b?.at ?? 0)).slice(-size);
  }

  // 归档不是删除：行原样写进 archive/YYYY-MM.jsonl，之后从活跃池移走。
  async function archiveMemories(entries, { at = clock() } = {}) {
    await ensure();
    const list = Array.isArray(entries) ? entries.filter(entry => entry?.id) : [];
    if (list.length === 0) return { archived: [] };
    return serialize(async () => {
      const reasons = new Map(list.map(entry => [entry.id, entry.reason || 'maintenance']));
      const rows = memory.memories.filter(row => reasons.has(row.id));
      if (rows.length === 0) return { archived: [] };
      for (const row of rows) {
        await appendJsonl(join(dirs.archive, `${monthOf(at)}.jsonl`), {
          schema: 1,
          kind: 'memory',
          archivedAt: at,
          reason: reasons.get(row.id),
          memory: row
        });
      }
      const archivedIds = new Set(rows.map(row => row.id));
      memory.memories = memory.memories.filter(row => !archivedIds.has(row.id));
      memory.counters.archived = (Number(memory.counters.archived) || 0) + rows.length;
      memory.counters.lastMaintenanceAt = at;
      memory.updatedAt = nowIso();
      await writeJsonAtomic(paths.memory, memory);
      return { archived: rows.map(row => row.id), at };
    });
  }

  async function dispose() {
    await tail.catch(() => undefined);
    await lockHandle?.release();
    lockHandle = null;
  }

  // 从磁盘重新加载三份状态（导入备份后使用）。
  async function reload() {
    await ensure();
    return serialize(async () => {
      const [loadedSelf, loadedMemory, loadedBehavior] = await Promise.all([
        readJson(paths.self),
        readJson(paths.memory),
        readJson(paths.behavior)
      ]);
      self = loadedSelf === null ? blankSelf() : normalizeSelf(loadedSelf);
      memory = loadedMemory === null ? blankMemory() : normalizeMemory(loadedMemory);
      behavior = loadedBehavior === null ? blankBehavior(clock()) : normalizeBehavior(loadedBehavior);
    });
  }

  return {
    root,
    paths,
    dirs,
    ensure,
    saveSelf,
    saveMemory,
    beginCoalesce,
    flushCoalesce,
    saveBehavior,
    readSkills,
    saveSkills,
    readQueryState,
    writeQueryState,
    readAlarms,
    saveAlarms,
    appendExperience,
    readExperience,
    appendEventRecord,
    readEventLog,
    appendAssociationEvent,
    appendPersonalityRevision,
    readAssociationEvents,
    loadAssociationGraph,
    rebuildAssociations,
    appendPendingAction,
    appendPendingResolved,
    readPendingActions,
    compactPendingActions,
    pruneEventLogs,
    appendActivity,
    readDiary,
    listDiaries,
    appendTrace,
    readTraces,
    archiveMemories,
    reload,
    dispose,
    get self() {
      return self;
    },
    get memory() {
      return memory;
    },
    get behavior() {
      return behavior;
    }
  };
}

