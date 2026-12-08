// 认知内核的服务窗口（S2）。
// 只做：加载状态、收事件（校验/幂等/有界队列/回执）、只读 API、身份写入。
// 不跑七阶段、不发消息、不起定时器、不联网。

import { existsSync, mkdirSync, readdirSync, renameSync, readFileSync, copyFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { createStore } from '../state/store.js';
import { ACTIVITY_TAIL_MAX, RECENT_EVENT_IDS_MAX } from '../state/schema.js';
import { normalizeEvent, normalizeIdentity } from './validate.js';
import { normalizeOwnerLabel, DEFAULT_OWNER_LABEL } from '../state/owner-label.js';
import { createCycle } from '../loop/cycle.js';
import { createAEngine } from '../proactive/a-engine.js';
import { normalizeHostDecision } from '../proactive/model-proposer.js';
import { book, dueOf, consume } from '../proactive/a-core/alarm.mjs';
import { createModelDecide } from '../decide/model-decide.js';
import { planMaintenance } from '../memory/maintenance.js';
import { planProposals, planDedupe, applyProposal as applyProposalToState, dismissProposal as dismissProposalToState } from '../memory/consolidate.js';
import { createExtractor } from '../memory/extract.js';
import { createDistiller } from '../memory/distill.js';
import { ensurePersona, personaView } from '../state/persona.js';
import { maybeAppendChronicle, listChronicle, readChronicle, documentsRoot } from '../state/chronicle.js';
import { createAssociationRuntime } from '../memory/assoc-runtime.js';
import { createReflector } from '../self/reflection.js';
import {
  readEvolved,
  writeEvolved,
  planPromotions,
  applyPromotions,
  appendPersonaTraitArchive,
  matchEvolved
} from '../self/persona-evolve.js';
import { trimTraitHistory, appendTraitHistoryArchive } from '../self/trait-history.js';
import { createDiary, reviseDiary, readDiaryHistory, readDiaryIndex } from '../memory/journal-store.js';
import { activeTraits, disableTrait, revertTrait, mergeSimilarTraits, TRAIT_LIMIT, normalizeLabel } from '../self/traits.js';
import { readTendencySeed } from '../self/tendency-seed.js';
import { readDormantTraits, appendDormantTraits, writeDormantTraits, mergeDormantIntoActive, readReconcileState, writeReconcileState } from '../state/dormant-traits.js';
import { driveSummary } from '../self/drives.js';
import { settleIdle } from '../self/mood.js';
import { exportArchive, previewImport, importArchive, SIBLING_NAMES } from '../data/archive.js';
import { addAlarm, removeAlarm, listAlarms, dueAlarms, markFired, markChecked, localClock } from '../schedule/alarms.js';
import { timeSlot } from '../decide/presence.js';
import { queryHistory } from '../memory/history-query.js';
import { normalizeFocus, startFocus, checkpointFocus, suspendFocus, resumeFocus, releaseFocus, validateFocusRefs, applyReceiptToFocus, formatNextFrom } from '../state/focus.js';
import { applyLayering } from '../memory/layering.js';
import { planReflectionWake, planMemoryWake, ReflectionWakeLedger, selfTurnEventIdForWake } from '../self/trigger-policy.js';
import { readOwnerList, readOwnerLists, addOwnerItem, updateOwnerItem, removeOwnerItem, OWNER_KIND_LABEL } from '../owner/owner-lists.js';

export const COGNITION_SERVICE = 'cognition';
// 内存队列只负责调度；已确认接收的事件必须先落 events/log.jsonl 再入队。
// 超过硬上限时在“确认接收”之前明确拒绝，绝不先回 accepted 再丢弃。
export const QUEUE_LIMIT = 32;
export const HARD_QUEUE_LIMIT = 1024;
export const EVENT_RETRY_MAX = 3;

export function createCognitionService({
  stateRoot,
  timeZone = '',
  identity = null,
  capacity = 5000,
  clock = () => Date.now(),
  logger = console,
  lock = true,
  loop = false,
  onIntent = null,
  decide = null,
  model = null,
  modelTimeoutMs = 15_000,
  budgetGate = null,
  fallbackText,
  extractor = null,
  distiller = null,
  distillTurn = null,
  extractTurn = null,
  recallMode = 'legacy',
  recallRouter = false,
  // 批次 1 临时接线：传入 B-记忆层桥后，事件同时写入 B，history.query 从 B 读。
  memoryBridge = null,
  openMemoryBridge = null,
  startWithMemoryBridge = true,
  focusWriter = 'legacy',
  memoryMode = 'legacy',
  aPropose = null,
  aModel = null,
  aAuto = false,
  aAlarmMinutes = 15,
  aState = null,
  association = false,
  reflection = false,
  reflectTurn = null,
  autoConsolidate = false,
  personality = false,
  // 启动迁移：behavior.personality.items 为空时采纳包内倾向种子（只采纳一次）。
  backfillTraits = true,
  queueLimit = HARD_QUEUE_LIMIT,
  // 闹钟：Cognition 自己的分钟级检查器（不走总线调度）。
  alarmEnabled = true,
  alarmPollMs = 60_000,
  capabilityProvider = null,
  store: injectedStore = null
} = {}) {
  if (!stateRoot) throw new Error('createCognitionService: 缺少 stateRoot');

  const store = injectedStore ?? createStore({ root: stateRoot, clock, lock });
  let ownsMemoryBridge = false;
  let memorySwitch = null;
  const legacyWorkersCanRun = () => !memorySwitch && memoryMode !== 'b';
  // 批次 1：所有事件落盘都过桥，包含循环内部直接写的出站 speech-out。
  // recordBridgeEvent 是函数声明，提升到本作用域，可在定义前绑定。
  let restoreExperienceWriter = null;
  function connectMemoryBridge() {
    if (!memoryBridge || restoreExperienceWriter || typeof store.appendExperience !== 'function') return;
    const appendOriginal = store.appendExperience.bind(store);
    store.appendExperience = async event => {
      const out = await appendOriginal(event);
      try { await recordBridgeEvent(event); } catch { /* 桥失败不影响事件落盘 */ }
      return out;
    };
    restoreExperienceWriter = () => { store.appendExperience = appendOriginal; };
  }
  // A 主动引擎：主动判断归 A，执行仍走宿主 onIntent / 待办 / 回执。
  const aPending = new Map();
  let aEngine = null;
  let aTimer = null;
  let aIdlePromise = null;
  const effectivePropose = typeof aPropose === 'function'
    ? aPropose
    : (typeof aModel === 'function'
      ? async () => {
        const decision = normalizeHostDecision(await aModel({
          focus: memoryBridge?.focusProjection?.() ?? null,
          now: clock()
        }));
        if (!decision || decision.action === 'rest') {
          const minutes = Number(decision?.reviewMinutes);
          if (Number.isFinite(minutes) && minutes > 0 && aEngine) {
            book(aEngine.state, { minutes, now: clock(), reason: 'model-review' });
            await saveAState();
            scheduleAAlarm();
          }
          return [];
        }
        return [{
          id: decision.id ?? `model-${clock()}`,
          kind: 'ACT', weight: 1,
          tool: decision.tool,
          args: decision.args ?? {},
          goalText: decision.goalText ?? '模型提议'
        }];
      }
      : null);
  function startAEngine() {
    if (typeof effectivePropose !== 'function') return;
    aEngine = createAEngine({
      state: aState ?? store.memory?.aState,
      now: () => clock(),
      propose: effectivePropose,
      execute: dispatchAAction,
    });
  }
  const resolvedExtractor =
    extractor ??
    (typeof extractTurn === 'function'
      ? createExtractor({ extractTurn, store, clock, capacity, timeZone, logger, canRun: legacyWorkersCanRun })
      : null);
  const resolvedDistiller =
    distiller ??
    (typeof distillTurn === 'function'
      ? createDistiller({ distillTurn, store, clock, capacity, timeZone, logger, canRun: legacyWorkersCanRun })
      : null);
  const resolvedDecide =
    typeof decide === 'function'
      ? decide
      : typeof model === 'function'
        ? createModelDecide({ model, timeoutMs: modelTimeoutMs, logger })
        : undefined;
  const resolvedAssociation = association
    ? createAssociationRuntime({ store, clock, logger })
    : null;
  // 反思批次去重台账：同步占位（并发只有一路成功）+ memory.json 持久环（重启回放仍拒绝）。
  let reflectionLedger = null;
  function reflectionLedgerRef() {
    if (!reflectionLedger) {
      const persisted = Array.isArray(store.memory?.reflectionQueuedBatches) ? store.memory.reflectionQueuedBatches : [];
      reflectionLedger = new ReflectionWakeLedger(persisted);
    }
    return reflectionLedger;
  }
  function queuedReflectionKeys() {
    const persisted = Array.isArray(store.memory?.reflectionQueuedBatches) ? store.memory.reflectionQueuedBatches : [];
    return new Set([...persisted, ...reflectionLedgerRef().snapshot(64)]);
  }
  async function rememberReflectionKey(key) {
    if (!key) return;
    reflectionLedgerRef().reserve(key);
    await store.saveMemory(memory => {
      const list = Array.isArray(memory.reflectionQueuedBatches) ? memory.reflectionQueuedBatches : [];
      if (!list.includes(key)) memory.reflectionQueuedBatches = list.concat([key]).slice(-64);
    });
  }

  // 被拒的唤醒意图：入队失败不等于"该醒的没醒"，保留意图，恢复后按原事件 ID 补排一次。
  const pendingWakesOf = memory => (Array.isArray(memory?.pendingSelfWakes) ? memory.pendingSelfWakes : []);
  async function savePendingWake(intent) {
    await store.saveMemory(memory => {
      const list = pendingWakesOf(memory).filter(item => item.eventId !== intent.eventId);
      memory.pendingSelfWakes = list.concat([{ ...intent, attempts: 0, at: clock() }]).slice(-8);
    });
  }
  async function dropPendingWake(eventId) {
    await store.saveMemory(memory => {
      memory.pendingSelfWakes = pendingWakesOf(memory).filter(item => item.eventId !== eventId);
    });
  }

  let drainingWakes = false;
  const PENDING_WAKE_WINDOW_MS = 6 * 60 * 60 * 1000; // 待办可自动补排的有效窗口

  /**
   * 补排被拒的唤醒。
   * 顺序很重要：占位必须在任何 await 之前，否则两路并发都能越过检查。
   * 边界：超过窗口的待办不再自动重放，记 self-turn-expired 后清除（避免"证据已清、状态未知"时盲目排一轮）。
   */
  async function drainSelfWakes() {
    if (drainingWakes) return { drained: 0, kept: 0, skipped: 'busy' };
    drainingWakes = true;
    let drained = 0;
    let kept = 0;
    let expired = 0;
    let duplicate = 0;
    try {
      if (!loop) return { drained: 0, kept: 0, skipped: 'no-cycle' };
      await ensureReady();
      const list = pendingWakesOf(store.memory ?? {});
      if (list.length === 0) return { drained: 0, kept: 0 };
      for (const intent of list) {
        const age = clock() - Number(intent.at);
        if (!Number.isFinite(age) || age > PENDING_WAKE_WINDOW_MS) {
          await dropPendingWake(intent.eventId);
          await store.appendActivity({
            at: clock(), kind: 'self-turn-expired', selfEventId: intent.eventId,
            age: Number.isFinite(age) ? age : null,
            ...(intent.causalityKey ? { causalityKey: intent.causalityKey } : {})
          });
          expired += 1;
          continue;
        }
        // 我们自己持久化的批次键是"已接受过"的可靠证据：键还在就说明排过，直接清待办、不再排。
        const queuedKeys = queuedReflectionKeys();
        if (intent.causalityKey && queuedKeys.has(intent.causalityKey)) {
          await dropPendingWake(intent.eventId);
          await store.appendActivity({
            at: clock(), kind: 'self-turn-duplicate', selfEventId: intent.eventId,
            causalityKey: intent.causalityKey
          });
          duplicate += 1;
          continue;
        }
        const queued = await cycle.queueSelfTurn(intent.reason, {
          capabilities: capabilityProvider?.() ?? null,
          ...(intent.hasCue ? { recallCue: intent.recallCue ?? null } : {}),
          eventId: intent.eventId
        });
        if (queued?.accepted && queued?.duplicate) {
          // 事件日志里已有同 ID 的 done 记录：这是重复确认，不是新补排。
          await rememberReflectionKey(intent.causalityKey);
          await dropPendingWake(intent.eventId);
          await store.appendActivity({
            at: clock(), kind: 'self-turn-duplicate', selfEventId: intent.eventId,
            ...(intent.causalityKey ? { causalityKey: intent.causalityKey } : {})
          });
          duplicate += 1;
          continue;
        }
        if (queued?.accepted) {
          await rememberReflectionKey(intent.causalityKey);
          await dropPendingWake(intent.eventId);
          await store.appendActivity({ at: clock(), kind: 'self-turn-drained', selfEventId: intent.eventId });
          drained += 1;
          continue;
        }
        kept += 1;
        const attempts = (Number(intent.attempts) || 0) + 1;
        await store.saveMemory(memory => {
          memory.pendingSelfWakes = pendingWakesOf(memory)
            .map(item => item.eventId === intent.eventId
              ? { ...item, attempts, lastReason: String(queued?.reason ?? 'rejected').slice(0, 80) }
              : item)
            .filter(item => (Number(item.attempts) || 0) < 3);
        });
        if (attempts >= 3) {
          // 放弃记录留在活动日志里，不依赖会被过滤掉的待办字段。
          await store.appendActivity({
            at: clock(), kind: 'self-turn-abandoned', selfEventId: intent.eventId,
            attempts, lastReason: String(queued?.reason ?? 'rejected').slice(0, 80)
          });
        }
      }
    } finally {
      drainingWakes = false;
    }
    return { drained, kept, expired, duplicate };
  }

  // 反思先于 cycle 创建，这里用引用在提交后把"内在状态变了"转成一次自触发回合。
  let cycleRef = null;
  const resolvedReflector =
    typeof reflectTurn === 'function'
      ? createReflector({
          reflectTurn,
          store,
          clock,
          logger,
          canRun: legacyWorkersCanRun,
          onCommitted: async info => {
            if (!cycleRef || !Array.isArray(info?.insights) || info.insights.length === 0) return;
            // 反思之后，沉底里如果有同义条目，把证据并回来（沉底回升）。
            try { await promoteDormantNow(); } catch (error) { logger?.warn?.('[cognition] 沉底回升失败', { error: error?.message }); }
            // 2026-12-01：一批一轮。第一人称说明进 reason，标题单独作 recallCue 供检索；
            // 同一 batchId 用过即记住，避免回调重试/重启回放再排一次。
            const ledger = reflectionLedgerRef();
            const plan = planReflectionWake({
              batchId: info?.batchId,
              titles: info.insights.map(row => row?.title),
              queuedKeys: ledger.keys
            });
            if (!plan.queue) {
              await store.appendActivity({
                at: clock(),
                kind: 'self-turn-skipped',
                reason: 'reflection',
                detail: plan.skipped ?? 'not-queued',
                ...(plan.key ? { causalityKey: plan.key } : {})
              });
              return;
            }
            // 同步占位：并发两路只有一路拿到键。入队被拒时释放，保持可重试。
            if (!ledger.reserve(plan.key)) {
              await store.appendActivity({
                at: clock(),
                kind: 'self-turn-skipped',
                reason: 'reflection',
                detail: 'batch-reserved',
                ...(plan.key ? { causalityKey: plan.key } : {})
              });
              return;
            }
            const queued = await cycleRef.queueSelfTurn(plan.reason, {
              capabilities: capabilityProvider?.() ?? null,
              // null 表示"明确没有线索"：wakeQueryOf 会返回空串并跳过检索，而不是回落到提示语。
              recallCue: plan.recallCue,
              // 稳定事件 ID：同批重排仍是同一个 id，交给事件日志去重。
              eventId: selfTurnEventIdForWake({ batchId: info?.batchId })
            });
            if (!queued?.accepted) {
              ledger.release(plan.key);
              // 保留可恢复意图：恢复后按原事件 ID 补排一次，无需重跑反思或重写 insight。
              await savePendingWake({
                eventId: selfTurnEventIdForWake({ batchId: info?.batchId }),
                reason: plan.reason,
                recallCue: plan.recallCue,
                hasCue: true,
                causalityKey: plan.key
              });
              await store.appendActivity({
                at: clock(),
                kind: 'self-turn-rejected',
                reason: 'reflection',
                detail: String(queued?.reason ?? 'enqueue-rejected').slice(0, 120),
                ...(plan.key ? { causalityKey: plan.key } : {})
              });
              return;
            }
            await rememberReflectionKey(plan.key);
          }
        })
      : null;
  let cycle = null;
  function startCycle() {
    if (!loop) return;
    cycle = createCycle({
        store,
        clock,
        onIntent,
        // 内在触发：自触发事件直接压回内核队列（不经过计时器与总线）。
        enqueue: raw => onEvent(raw),
        // 自触发/回执事件没有总线 payload 时，用它补当前能力目录。
        capabilitiesProvider: capabilityProvider,
        capacity,
        timeZone,
        fallbackText,
        logger,
        recallMode,
        recallRouter,
        memoryBridge,
        memoryMode,
        proactiveOwner: aEngine ? 'a' : null,
        focusProvider: focusWriter === 'b' ? () => memoryBridge?.focusProjection?.() : null,
        ...(resolvedExtractor && memoryMode !== 'b' ? { extractor: resolvedExtractor } : {}),
        ...(resolvedDistiller ? { distiller: resolvedDistiller } : {}),
        ...(resolvedAssociation ? { association: resolvedAssociation } : {}),
        ...(resolvedReflector ? { reflection: resolvedReflector } : {}),
            personality,
        ...(resolvedDecide ? { decide: resolvedDecide } : {})
      });
    cycleRef = cycle;
  }
  const pending = [];
  let eventLog = new Map();
  let recent = new Set();
  let running = false;
  let disposed = false;
  let dropped = 0;
  let processed = 0;
  let failures = 0;
  let recovered = 0;
  let lastDroppedId = null;
  let idleWaiters = [];
  let readyPromise = null;

  async function init() {
    await store.ensure();
    await prepareMemoryBackend();
    connectMemoryBridge();
    if (memoryMode !== 'b' && memoryMigration?.status !== 'fallback') await migrateMemoryLayering();
    startAEngine();
    startCycle();
    // V-A-E 开机结算：关机期间只做自然平复与精力恢复，不模拟活动。
    // 迁移只对旧版 affect（version < 2）发生一次，日志也只记一次。
    let affectMigratedFrom = null;
    await store.saveBehavior(behavior => {
      const settled = settleIdle(behavior.affect, { now: clock() });
      if (settled.flags.migrated) affectMigratedFrom = settled.flags.fromVersion;
      behavior.affect = settled.affect;
    });
    if (affectMigratedFrom !== null) {
      await store.appendActivity({ at: clock(), kind: 'affect-migrated', fromVersion: affectMigratedFrom });
    }
    // 启动迁移：倾向为空时采纳包内种子。
    // 放在这里而不是插件 apply 里，是因为 apply 是同步的、拿不到 await；
    // 而这里保证在第一次写入之前、且只跑一次。
    await reconcileTendencyLibrary();
    recent = new Set(store.memory.recentEventIds);
    eventLog = await store.readEventLog();    // 重启恢复：pending/processing/failed 且未完成的事件重新入队；done 只用于幂等判定。
    for (const [id, row] of eventLog) {
      if (!row?.event) continue;
      if (row.status === 'done') {
        recent.add(id);
        continue;
      }
      if (row.status === 'processing') {
        await store.appendEventRecord(row.event, { status: 'pending', detail: 'recovered-after-restart' });
        recovered += 1;
      } else if (row.status === 'failed' && Number(row.detail?.attempts ?? 0) >= EVENT_RETRY_MAX) {
        continue;
      } else if (row.status === 'pending') {
        recovered += 1;
      }
      if (!pending.some(item => item.id === id)) pending.push(row.event);
      recent.add(id);
    }
    if (identity && !store.self.identity) {
      await writeIdentity({ ...identity, source: 'config' });
    }
    await cycle?.hydrate?.();
    if (memoryMode !== 'b') resolvedExtractor?.catchUp?.();
    // 2026-11-29 移除：启动补跑反思。
    // 原因：正常关闭前她都已经不活动，补跑补不到真有用的对话，却会提交新的"感悟"
    // 并触发"你想明白了一件事"的自发回合，于是每次重启她都被叫醒一次。
    // 反思仍然在正常回合里由 cycle 入队触发，这条只影响"重启时补一次"。
    if (pending.length > 0) scheduleDrain();
    if (alarmEnabled) startAlarms();
  }

  // 闹钟检查器：每分钟一次；错过的只补最近一次（>2h 不补）。
  let alarmTimer = null;
  let alarmBusy = false;
  let lastRevisionCount = null;
  function startAlarms() {
    if (alarmTimer || !(alarmPollMs > 0)) return;
    alarmTimer = setInterval(() => {
      if (alarmBusy || disposed) return;
      alarmBusy = true;
      void checkAlarms()
        .catch(error => logger?.warn?.('[cognition] 闹钟检查失败', { error: error?.message }))
        .finally(() => { alarmBusy = false; });
    }, alarmPollMs);
    if (typeof alarmTimer.unref === 'function') alarmTimer.unref();
  }

  // 习惯到点：时段内一次（旧习惯是时段粒度，没有精确时间）。
  async function checkHabitTrigger() {
    if (!cycle || typeof cycle.queueSelfTurn !== 'function') return;
    const now = clock();
    const day = localClock(now, timeZone).day;
    const slot = timeSlot(now, timeZone);
    const habits = Array.isArray(store.self.habits) ? store.self.habits : [];
    const triggered = store.memory.habitTriggers && typeof store.memory.habitTriggers === 'object' ? store.memory.habitTriggers : {};
    const hit = habits.find(habit => {
      const parts = String(habit?.key ?? '').split('|');
      if ((parts[2] ?? '') !== slot) return false;
      if ((Number(habit?.confidence) || 0) < 0.5) return false;
      return triggered[habit.key] !== day;
    });
    if (!hit) return;
    await store.saveMemory(memory => {
      memory.habitTriggers = { ...(memory.habitTriggers ?? {}), [hit.key]: day };
    });
    await cycle.queueSelfTurn(`习惯到点：${hit.key}`, { capabilities: capabilityProvider?.() ?? null });
  }

  // 倾向变化：revisions.jsonl 行数增加一次，就给她一次自省后的回合。
  async function checkTendencyTrigger() {
    if (!cycle || typeof cycle.queueSelfTurn !== 'function') return;
    const file = join(store.root, 'personality', 'revisions.jsonl');
    let count = 0;
    try { count = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).length; } catch { count = 0; }
    if (lastRevisionCount === null) { lastRevisionCount = count; return; }
    if (count <= lastRevisionCount) { lastRevisionCount = count; return; }
    lastRevisionCount = count;
    await cycle.queueSelfTurn('倾向有变化', { capabilities: capabilityProvider?.() ?? null });
  }

  // 新记忆：fact/insight/inference/uncertain 落盘后给她一次回合；她自己行动产生的不算。
  async function maybeInitiateFromMemory(event, beforeIds) {
    if (!cycle || typeof cycle.queueSelfTurn !== 'function') return;
    if (event.type === 'self-turn' || event.type === 'tool-result') return;
    const fresh = store.memory.memories.filter(row => !beforeIds.has(row.id));
    // 2026-12-01：先按批次键去重与 staged 过滤，再按来源过滤；反思派生条目交给 onCommitted。
    // 理由改成第一人称；标题已在 reason 里，所以不再额外传 recallCue（走旧事件回落路径）。
    const keys = queuedReflectionKeys();
    for (const row of fresh) {
      const plan = planMemoryWake({ row, queuedKeys: keys });
      if (!plan.queue) continue;
      await cycle.queueSelfTurn(plan.reason, {
        capabilities: capabilityProvider?.() ?? null
      });
      return;
    }
  }

  async function checkAlarms() {
    await ensureReady();
    await checkHabitTrigger();
    await checkTendencyTrigger();
    const now = clock();
    const state = await store.readAlarms();
    const due = dueAlarms(state, { now, timeZone });
    if (due.length === 0) {
      await store.saveAlarms(current => markChecked(current, { now }));
      return {
      healed,
      walKept: compacted?.kept ?? null,
      walDropped: compacted?.dropped ?? null,
      logsRemoved: pruned?.removed ?? null, fired: [] };
    }
    const latest = due.slice().sort((a, b) => b.time.localeCompare(a.time))[0];
    await store.saveAlarms(current => markFired(current, latest.id, { now, timeZone }));
    const event = {
      id: `alarm-${latest.id}-${now}`,
      type: 'tick',
      at: now,
      actor: { kind: 'system' },
      payload: {
        source: 'alarm',
        allowBrowse: true,
        reason: `闹钟：${latest.label || latest.time}`,
        ...(typeof capabilityProvider === 'function' ? { capabilities: capabilityProvider() } : {})
      }
    };
    await onEvent(event);
    return { fired: [latest.id] };
  }

  async function alarmToolSet(input = {}) {
    await ensureReady();
    const now = clock();
    const result = addAlarm(await store.readAlarms(), { time: input.time, label: input.label, now });
    if (!result.ok) return result;
    await store.saveAlarms(() => result.state);
    return { ok: true, alarm: result.alarm };
  }

  async function alarmToolList() {
    await ensureReady();
    return { ok: true, alarms: listAlarms(await store.readAlarms()) };
  }

  async function alarmToolRemove(input = {}) {
    await ensureReady();
    const result = removeAlarm(await store.readAlarms(), input.id, { now: clock() });
    if (!result.ok) return result;
    await store.saveAlarms(() => result.state);
    return { ok: true, removed: String(input.id ?? '') };
  }

  // ---- 约定与偏好（她自己维护的两份清单）----
  const ownerSummary = () => {
    const lists = readOwnerLists(stateRoot);
    return {
      rules: { label: OWNER_KIND_LABEL.rules, items: lists.rules.items, count: lists.rules.items.length },
      preferences: { label: OWNER_KIND_LABEL.preferences, items: lists.preferences.items, count: lists.preferences.items.length }
    };
  };

  async function ownerToolList(input = {}) {
    await ensureReady();
    const kind = String(input.kind ?? '').trim();
    const all = ownerSummary();
    if (kind === 'rules') return { ok: true, ...all.rules, kind: 'rules' };
    if (kind === 'preferences') return { ok: true, ...all.preferences, kind: 'preferences' };
    return { ok: true, ...all };
  }

  function ownerFeedback(kind, extra) {
    const all = ownerSummary();
    const list = kind === 'rules' ? all.rules : all.preferences;
    return { ...extra, list: { kind, label: list.label, count: list.count, items: list.items.map(row => ({ id: row.id, text: row.text })) } };
  }

  async function ownerToolAdd(input = {}) {
    await ensureReady();
    const kind = String(input.kind ?? '').trim();
    const result = addOwnerItem(stateRoot, kind, { text: input.text, evidence: input.evidence, now: clock() });
    if (!result.ok) return result;
    return ownerFeedback(kind, { ok: true, added: result.item });
  }

  async function ownerToolUpdate(input = {}) {
    await ensureReady();
    const kind = String(input.kind ?? '').trim();
    const result = updateOwnerItem(stateRoot, kind, { id: input.id, text: input.text, evidence: input.evidence, note: input.note, now: clock() });
    if (!result.ok) return result;
    return ownerFeedback(kind, { ok: true, updated: result.item });
  }

  async function ownerToolRemove(input = {}) {
    await ensureReady();
    const kind = String(input.kind ?? '').trim();
    const result = removeOwnerItem(stateRoot, kind, { id: input.id, reason: input.reason, now: clock() });
    if (!result.ok) return result;
    return ownerFeedback(kind, { ok: true, removed: result.removed });
  }

  // 注入用：只读两份清单（不含引用/时间/次数）
  async function ownerLists() {
    await ensureReady();
    const lists = readOwnerLists(stateRoot);
    return {
      rules: lists.rules.items.map(row => String(row.text ?? '')).filter(Boolean),
      preferences: lists.preferences.items.map(row => String(row.text ?? '')).filter(Boolean)
    };
  }

  // 老布局 <root>/diary → 新布局 <root>/documents/diary（统一文档根）。
  function migrateDiaryLayout() {
    try {
      const oldDir = join(stateRoot, 'diary');
      const newDir = join(documentsRoot({ root: stateRoot }), 'diary');
      if (!existsSync(oldDir)) return;
      mkdirSync(newDir, { recursive: true });
      for (const name of readdirSync(oldDir)) {
        const from = join(oldDir, name);
        const to = join(newDir, name);
        if (existsSync(to)) continue;
        renameSync(from, to);
      }
    } catch { /* 迁移失败不影响启动，旧数据仍可读 */ }
  }

  // 启动整理（幂等）：
  //   1) 补齐种子里缺的倾向（只加不覆盖，跳过停用/沉底/已合并的标签）
  //   2) 合并近义标签（同一件事换个说法，不该长成两条）
  //   3) 超出活跃池上限的按价值挤出 → 沉底文件，绝不删除
  // 放在启动而不是外部改文件，是因为 behavior.json 由内存副本整份重写，运行中改会被覆盖。
  async function reconcileTendencyLibrary({ force = false } = {}) {
    if (!backfillTraits && !force) return { status: 'disabled' };
    try {
      const seed = readTendencySeed({ logger });
      const dormant = await readDormantTraits(store.root);
      const reconcile = await readReconcileState(store.root);
      const retired = new Set(reconcile.retiredLabels.map(normalizeLabel));
      const known = new Set(
        [...(store.behavior?.personality?.items ?? []), ...dormant]
          .map(item => normalizeLabel(item?.label))
          .filter(Boolean)
      );
      const seedVersion = Number(seed?.version) || 0;
      const mayRestore = Boolean(seed) && (force || seedVersion > (reconcile.restoredSeedVersion || 0));
      const report = { restored: [], merges: [], evicted: [], before: 0, after: 0, dormantTotal: null, seedVersion, revived: [], mergedBack: [] };
      let changed = false;
      const dormantBefore = await readDormantTraits(store.root);
      let dormantAfterRevival = dormantBefore;

      await store.saveBehavior(behavior => {
        const items = Array.isArray(behavior.personality?.items) ? behavior.personality.items : [];
        report.before = items.length;
        const next = [...items];
        if (mayRestore) {
          for (const seedItem of seed.items) {
            const key = normalizeLabel(seedItem.label);
            if (!key || known.has(key) || retired.has(key)) continue;
            next.push(JSON.parse(JSON.stringify(seedItem)));
            known.add(key);
            report.restored.push(seedItem.label);
          }
        }
        const merged = mergeSimilarTraits(next, { limit: TRAIT_LIMIT });
        // 沉底回升：同义的把证据并回来；有空位的新条目直接回来。
        const revival = mergeDormantIntoActive(merged.items, dormantBefore, { limit: TRAIT_LIMIT });
        const final = mergeSimilarTraits(revival.active, { limit: TRAIT_LIMIT });
        dormantAfterRevival = revival.dormant;
        report.revived = revival.promoted;
        report.mergedBack = revival.merged;
        report.merges = [...merged.merges, ...final.merges];
        // 两轮 partition 挤出的都要沉底：先合并/补种那一轮，和回升之后再收口那一轮。
        const evictedById = new Map();
        for (const row of [...merged.evicted, ...final.evicted]) evictedById.set(row.id, row);
        report.evicted = [...evictedById.values()];
        report.after = final.items.length;
        changed = report.restored.length > 0 || report.merges.length > 0 || report.evicted.length > 0
          || report.revived.length > 0 || report.mergedBack.length > 0;
        if (changed) {
          behavior.personality = {
            items: final.items,
            revision: (Number(behavior.personality?.revision) || 0) + 1,
            updatedAt: clock()
          };
        }
      });

      if (!changed) return { ...report, status: 'noop' };

      if (report.revived.length > 0 || report.mergedBack.length > 0) {
        await writeDormantTraits(store.root, dormantAfterRevival);
      }
      if (report.evicted.length > 0) {
        const res = await appendDormantTraits(store.root, report.evicted);
        report.dormantTotal = res.total;
      }
      // 被合并掉的标签记进 retired，避免下次启动又从种子补回来、再被合并（来回抖动）
      await writeReconcileState(store.root, {
        restoredSeedVersion: mayRestore ? seedVersion : reconcile.restoredSeedVersion,
        retiredLabels: [...reconcile.retiredLabels, ...report.merges.map(row => row.mergedLabel)]
      });
      await store.appendActivity({
        at: clock(),
        kind: 'traits-reconciled',
        before: report.before,
        after: report.after,
        restored: report.restored,
        merges: report.merges,
        evicted: report.evicted.map(item => item.label),
        dormantTotal: report.dormantTotal
      });
      await store.appendPersonalityRevision?.({
        at: clock(),
        kind: 'reconcile',
        count: report.after,
        revision: store.behavior.personality.revision,
        items: store.behavior.personality.items
      });
      logger?.info?.('[cognition] 倾向整理完成', {
        before: report.before,
        after: report.after,
        restored: report.restored.length,
        merged: report.merges.length,
        dormant: report.evicted.length
      });
      return { ...report, status: 'reconciled' };
    } catch (error) {
      logger?.warn?.('[cognition] 倾向整理失败，跳过', { error: error?.message });
      return { status: 'error', error: String(error?.message ?? error).slice(0, 200) };
    }
  }

  // 反思提交后调用：把沉底里同义的倾向证据并回活跃池；有空位时让沉底条目回来。
  async function promoteDormantNow() {
    if (!store.behavior?.personality) return { status: 'noop' };
    const dormantRaw = await readDormantTraits(store.root);
    if (dormantRaw.length === 0) return { status: 'noop' };
    // 2026-11-30：已经晋升成人设的标签，不再从沉底复活（否则会和人设双记账）。
    const evolvedForDormant = await readEvolved(store.root);
    const dormant = dormantRaw.filter(row => !matchEvolved(evolvedForDormant.entries, row.label));
    if (dormant.length === 0) return { status: 'noop' };
    const result = mergeDormantIntoActive(store.behavior.personality.items ?? [], dormant, { limit: TRAIT_LIMIT });
    if (result.merged.length === 0 && result.promoted.length === 0) return { status: 'noop' };
    const merged = mergeSimilarTraits(result.active, { limit: TRAIT_LIMIT });
    await store.saveBehavior(behavior => {
      behavior.personality = {
        items: merged.items,
        revision: (Number(behavior.personality?.revision) || 0) + 1,
        updatedAt: clock()
      };
    });
    await writeDormantTraits(store.root, [
      ...result.dormant,
      ...merged.evicted.map(item => ({ ...item, dormantAt: clock() }))
    ]);
    await store.appendActivity({
      at: clock(),
      kind: 'dormant-revived',
      merged: result.merged.length,
      promoted: result.promoted.length,
      evicted: merged.evicted.length
    });
    return { status: 'revived', merged: result.merged.length, promoted: result.promoted.length };
  }

  // 人工补倾向：走和启动整理同一条路径（force 时忽略种子版本标记）。
  async function backfillPersonalityTraits({ force = false } = {}) {
    await ensureReady();
    return reconcileTendencyLibrary({ force: force === true });
  }

  // 旧版 memory.json 没有 subject/temporalScope/traceLevel；升级后首次启动补齐并留备份。
  async function migrateMemoryLayering() {
    const rows = store.memory?.memories;
    const missing = rows?.filter(row => row && !(row.subject && row.temporalScope && row.traceLevel)) ?? [];
    if (!missing.length) return;
    try {
      const file = join(stateRoot, 'memory.json');
      if (existsSync(file)) copyFileSync(file, join(stateRoot, `memory.json.bak-layering-${Date.now()}`));
    } catch (error) {
      logger?.warn?.('[cognition] 分层备份失败，保留旧档', { error: error?.message });
      return;
    }
    await store.saveMemory(() => {
      for (const row of missing) Object.assign(row, applyLayering(row, { now: clock() }));
    });
    logger?.info?.('[cognition] 旧记忆已补齐分层字段', { rows: missing.length });
  }

  let memoryMigration = null;
  async function migrateToMemoryBridge(bridge, { working }) {
    const rows = store.memory.memories;
    const focus = normalizeFocus(store.memory.focus);
    if (rows.length || focus) {
        const file = join(stateRoot, 'memory.json');
        const snapshot = JSON.stringify({ rows, focus });
        const fingerprint = createHash('sha256').update(snapshot).digest('hex').slice(0, 16);
        const backup = join(stateRoot, `memory.json.bak-b-import-${fingerprint}`);
        if (!existsSync(backup)) copyFileSync(file, backup);
        const backedUp = JSON.parse(readFileSync(backup, 'utf8').replace(/^\uFEFF/, ''));
        if (JSON.stringify({ rows: backedUp.memories, focus: normalizeFocus(backedUp.focus) }) !== snapshot) {
          throw new Error('旧记忆备份校验失败');
        }
    }
    const result = bridge.importLegacy(rows, {
      records: await store.readExperience(),
      episodes: store.memory.episodes,
      now: clock()
    });
    if (!result?.ok) throw new Error(result?.error ?? 'import-failed');
    if (working) bridge.importLegacyFocus?.(focus);
    return { status: 'ready', ...result };
  }

  function recordMigrationFailure(error) {
    memoryMigration = { status: 'fallback', error: String(error?.message ?? error).slice(0, 200) };
    logger?.warn?.('[cognition] 旧记忆导入 B 失败，继续使用旧库', memoryMigration);
  }

  // 启动时先准备记忆，再创建循环。失败时整个进程保留旧记忆路径。
  async function prepareMemoryBackend() {
    if (store.memory.memoryBackendPreference === 'b') {
      memoryMode = 'b';
      focusWriter = 'b';
      startWithMemoryBridge = true;
    }
    try {
      if (!memoryBridge && startWithMemoryBridge && openMemoryBridge) {
        memoryBridge = openMemoryBridge({ working: focusWriter === 'b' });
        ownsMemoryBridge = true;
      }
      if (typeof memoryBridge?.importLegacy !== 'function') return;
      memoryMigration = await migrateToMemoryBridge(memoryBridge, { working: focusWriter === 'b' });
      if (memoryMigration.imported || memoryMigration.linked) logger?.info?.('[cognition] 旧记忆已导入 B', memoryMigration);
    } catch (error) {
      if (ownsMemoryBridge) memoryBridge?.close?.();
      ownsMemoryBridge = false;
      memoryBridge = null;
      memoryMode = 'legacy';
      focusWriter = 'legacy';
      recordMigrationFailure(error);
    }
  }

  async function activateBMemory() {
    let bridge;
    try {
      await Promise.all([
        aIdlePromise, resolvedExtractor?.idle?.(), resolvedDistiller?.idle?.(), resolvedReflector?.idle?.()
      ]);
      bridge = openMemoryBridge({ working: true });
      const result = await migrateToMemoryBridge(bridge, { working: true });
      const previous = store.memory.memoryBackendPreference;
      try {
        await store.saveMemory(memory => { memory.memoryBackendPreference = 'b'; });
      } catch (error) {
        if (previous === undefined) delete store.memory.memoryBackendPreference;
        else store.memory.memoryBackendPreference = previous;
        throw error;
      }
      const previousBridge = ownsMemoryBridge ? memoryBridge : null;
      memoryBridge = bridge;
      ownsMemoryBridge = true;
      memoryMode = 'b';
      focusWriter = 'b';
      memoryMigration = result;
      cycle?.useBMemory(bridge);
      connectMemoryBridge();
      try { previousBridge?.close?.(); } catch (error) {
        logger?.warn?.('[cognition] 关闭前一个记忆连接失败', { error: error?.message });
      }
      return { ...result, mode: 'b' };
    } catch (error) {
      try { bridge?.close?.(); } catch { /* 保留原迁移错误 */ }
      recordMigrationFailure(error);
      return { ok: false, mode: memoryMode, error: memoryMigration.error };
    }
  }

  async function switchToBMemory() {
    await ensureReady();
    if (disposed) throw new Error('认知内核已关闭');
    if (memoryMode === 'b') return { ok: true, mode: 'b', alreadyActive: true };
    if (!openMemoryBridge) return { ok: false, mode: memoryMode, error: '此实例未提供 B 库' };
    if (!memorySwitch) {
      memorySwitch = Promise.withResolvers();
      scheduleDrain();
    }
    return memorySwitch.promise;
  }

  async function ensureReady() {
    if (!readyPromise) {
      migrateDiaryLayout();
      readyPromise = init();
    }
    return readyPromise;
  }

  function scheduleDrain() {
    if (running) return;
    queueMicrotask(drain);
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (memorySwitch || pending.length > 0) {
        if (memorySwitch) {
          const job = memorySwitch;
          const result = await activateBMemory();
          memorySwitch = null;
          if (!result.ok) {
            resolvedExtractor?.catchUp?.();
            resolvedDistiller?.resume?.();
          }
          job.resolve(result);
          continue;
        }
        const event = pending.shift();
        const known = eventLog.get(event.id);
        if (known?.status === 'done') {
          processed += 1;
          continue;
        }
        const attempts = Number(known?.detail?.attempts ?? 0);
        try {
          await store.appendEventRecord(event, { status: 'processing' });
          eventLog.set(event.id, { status: 'processing', event, detail: { attempts } });
          await process(event);
          await store.appendEventRecord(event, { status: 'done' });
          eventLog.set(event.id, { status: 'done', event, detail: { attempts } });
          processed += 1;
          try { await drainSelfWakes(); } catch (error) { logger?.warn?.('[cognition] 补排被拒唤醒失败', { error: error?.message }); }
        } catch (error) {
          failures += 1;
          const nextAttempts = attempts + 1;
          logger?.error?.('[cognition] 事件处理失败', {
            eventId: event.id,
            attempts: nextAttempts,
            error: error?.message
          });
          try {
            await store.appendEventRecord(event, {
              status: 'failed',
              detail: { attempts: nextAttempts, error: String(error?.message ?? '').slice(0, 200) }
            });
          } catch (persistError) {
            logger?.error?.('[cognition] 事件失败状态落盘失败', {
              eventId: event.id,
              error: persistError?.message
            });
          }
          eventLog.set(event.id, {
            status: 'failed',
            event,
            detail: { attempts: nextAttempts, error: String(error?.message ?? '').slice(0, 200) }
          });
          if (nextAttempts < EVENT_RETRY_MAX && !disposed) {
            pending.push(event);
            setTimeout(() => scheduleDrain(), Math.min(30_000, 500 * nextAttempts)).unref?.();
            break;
          }
        }
      }
    } finally {
      running = false;
      if (memorySwitch) scheduleDrain();
      if (!memorySwitch && pending.length === 0) {
        const waiters = idleWaiters;
        idleWaiters = [];
        for (const resolve of waiters) resolve();
      }
    }
  }

  async function recordBridgeEvent(event) {
    if (!memoryBridge) return;
    let recorded = false;
    let terminal = false;
    try {
      const bridged = memoryBridge.record(event, { scope: event.channel });
      recorded = bridged?.ok === true && (bridged.stored === true || bridged.reused === true);
      terminal = bridged?.conflict === true || Boolean(bridged?.skipped)
        || bridged?.error === 'empty-text' || bridged?.error === 'event-id-required';
      if (bridged?.conflict) {
        logger?.warn?.('[cognition] 记忆桥冲突：同 eventId 不同内容', { eventId: event.id });
        await store.appendActivity({ at: event.at, kind: 'memory-bridge-conflict', eventId: event.id }).catch(() => {});
      }
    } catch (error) {
      logger?.warn?.('[cognition] 记忆桥写入失败', { error: String(error?.message ?? error).slice(0, 200) });
    }
    if (!recorded && !terminal) {
      await queueMemoryBridgePending(event).catch(() => {});
      await store.appendActivity({ at: event.at, kind: 'memory-bridge-pending', eventId: event.id }).catch(() => {});
    }
    // 规则门（零模型）：明确承诺/更正直接进 B，不触发模型。
    if (recorded && typeof memoryBridge.remember === 'function') {
      try {
        const remembered = memoryBridge.remember(event);
        if (remembered?.admitted) await store.appendActivity({ at: event.at, kind: 'memory-bridge-admitted', eventId: event.id }).catch(() => {});
        if (remembered?.corrected) await store.appendActivity({ at: event.at, kind: 'memory-bridge-corrected', eventId: event.id }).catch(() => {});
      } catch (error) {
        logger?.warn?.('[cognition] 规则门写入失败', { error: String(error?.message ?? error).slice(0, 200) });
      }
    }
  }

  async function saveAState() {
    if (!aEngine) return;
    await store.saveMemory(memory => { memory.aState = aEngine.state; });
  }

  async function dispatchAAction(act, done) {
    const activityId = String(act?.id ?? '').trim();
    if (!activityId) return;
    const correlationId = `a:${activityId}`;
    aPending.set(correlationId, done);
    const intent = {
      type: 'invoke',
      tool: act.tool,
      args: act.args ?? {},
      intentId: activityId,
      correlationId,
      at: clock()
    };
    await store.appendPendingAction({
      actionId: correlationId, correlationId, intent,
      event: { id: `a:${activityId}`, type: 'self-turn', at: clock() },
      status: 'pending', createdAt: clock()
    });
    try { cycle?.registerPending?.({ actionId: correlationId, correlationId, intent, event: { id: `a:${activityId}`, type: 'self-turn', at: clock() }, status: 'pending' }); } catch { /* ignore */ }
    try { await onIntent?.(intent); } catch { /* 宿主不受理时保留待办 */ }
    await store.appendActivity({ at: clock(), kind: 'a-dispatched', activityId, correlationId, tool: act.tool ?? null });
    await saveAState();
  }

  async function aIdle() {
    await ensureReady();
    if (!aEngine || disposed || memorySwitch) return null;
    if (aIdlePromise) return aIdlePromise;
    aIdlePromise = (async () => {
      const result = await aEngine.idle();
      await saveAState();
      scheduleAAlarm();
      return result;
    })().finally(() => { aIdlePromise = null; });
    return aIdlePromise;
  }

  function scheduleAAlarm() {
    if (!aEngine || aTimer || disposed) return;
    const st = aEngine.state;
    if (!st?.pendingAlarm) return; // 只有她明确约了才醒；休息本身不自动安排下一次
    const due = dueOf(st, clock());
    if (!due?.alarm) return;
    const delay = Math.max(0, Number(due.alarm.dueAt) - clock());
    aTimer = setTimeout(() => {
      aTimer = null;
      if (memorySwitch) {
        memorySwitch.promise.then(scheduleAAlarm);
        return;
      }
      try { consume(st); } catch { /* ignore */ }
      aIdle().catch(() => {});
    }, delay);
    aTimer.unref?.();
  }

  async function aBook({ minutes = 15, dueAt = null, reason = 'self-review' } = {}) {
    await ensureReady();
    if (!aEngine) return null;
    const booked = dueAt
      ? (aEngine.state.pendingAlarm = { dueAt: Number(dueAt), minutes: 0, scope: 'self', bookedAt: clock(), raw: '', reason, recovery: false })
      : book(aEngine.state, { minutes, now: clock(), reason });
    await saveAState();
    if (aTimer) { clearTimeout(aTimer); aTimer = null; }
    scheduleAAlarm();
    return booked;
  }

  async function aStatus() {
    await ensureReady();
    return aEngine ? { state: aEngine.stateName, pendingAlarm: aEngine.state.pendingAlarm ?? null } : null;
  }

  async function retryMemoryBridgePending() {
    if (!memoryBridge) return;
    const list = Array.isArray(store.memory?.memoryBridgePending) ? store.memory.memoryBridgePending : [];
    if (!list.length) return;
    const remain = [];
    for (const item of list) {
      try {
        const r = memoryBridge.record(item.event, { scope: item.event?.channel });
        if (r?.ok && (r.stored || r.reused)) {
          // 补写成功后走同一套准入规则：承诺/偏好/更正不能只补原话。
          try { if (typeof memoryBridge.remember === 'function') memoryBridge.remember(item.event); } catch { /* 规则失败不影响原话 */ }
          continue;
        }
        if (r?.conflict || r?.skipped) continue;
      } catch { /* 保留待办，下次事件再试 */ }
      remain.push({ ...item, attempts: (item.attempts || 0) + 1 });
    }
    await store.saveMemory(memory => { memory.memoryBridgePending = remain; });
  }

  async function queueMemoryBridgePending(event) {
    await store.saveMemory(memory => {
      const list = Array.isArray(memory.memoryBridgePending) ? memory.memoryBridgePending : [];
      if (!list.some(item => item.eventId === event.id)) {
        list.push({ eventId: event.id, event, at: event.at, attempts: 0 });
      }
      memory.memoryBridgePending = list.slice(-200);
    });
  }

  async function process(event) {
    // 一轮内多次状态改动合并成一次落盘（回合结束 flush）。
    try { store.beginCoalesce?.(); } catch { /* 老 store 没有这个接口 */ }
    try {
      return await processEvent(event);
    } finally {
      try { await store.flushCoalesce?.(); } catch (error) { logger?.warn?.('[cognition] 状态落盘失败', { error: error?.message }); }
      // 聊天回合结束 → 把闲置边沿交给 A；A 自己决定做/停。
      if (event.type === 'owner-message' && aEngine && !disposed) {
        try { await aIdle(); } catch (error) { logger?.warn?.('[cognition] A 闲置判断失败', { error: error?.message }); }
      }
    }
  }

  async function processEvent(event) {
    // 自触发维护：不再依赖外部 maintenance 事件（实测线上从未有人投过）。
    // 失败必须留痕：否则只会看到"维护就是不跑"，查不到原因。
    try {
      const last = Number(store.memory?.counters?.lastMaintenanceAt) || 0;
      const nowMs = Number(event.at) || clock();
      if (!last || nowMs - last >= MAINTENANCE_INTERVAL_MS) {
        try {
          await maintain({ now: nowMs });
          await store.saveMemory(memory => {
            memory.counters.lastMaintenanceError = null;
            memory.counters.lastMaintenanceTriedAt = nowMs;
          });
        } catch (error) {
          const message = String(error?.message ?? error).slice(0, 300);
          logger?.error?.('[cognition] 自触发维护失败', { error: message });
          await store.saveMemory(memory => {
            memory.counters.lastMaintenanceTriedAt = nowMs;
            memory.counters.lastMaintenanceError = message;
          }).catch(() => {});
          await store.appendActivity({ at: nowMs, kind: 'maintenance-failed', error: message }).catch(() => {});
        }
      }
    } catch (error) {
      logger?.error?.('[cognition] 维护触发失败', { error: String(error?.message ?? error).slice(0, 200) });
    }
    await retryMemoryBridgePending();
    await store.appendExperience(event);
    await store.appendActivity({
      at: event.at,
      kind: 'event-received',
      eventId: event.id,
      type: event.type
    });
    await store.saveMemory(memory => {
      memory.recentEventIds.push(event.id);
      memory.recentEventIds = memory.recentEventIds.slice(-RECENT_EVENT_IDS_MAX);
      memory.counters.events += 1;
      memory.counters.lastEventAt = event.at;
    });
    if (event.type === 'maintenance') {
      try {
        await maintain({
          now: event.at,
          receipts: Array.isArray(event?.payload?.receipts) ? event.payload.receipts : []
        });
      } catch (error) {
        logger?.error?.('[cognition] 维护失败', { eventId: event.id, error: error?.message });
      }
      return;
    }
    // D3：用户插话时挂起当前活动；说"继续/接着"时沿同一活动 ID 恢复。
    const bFocus = focusWriter === 'b' ? memoryBridge?.focusProjection?.() : null;
    if (event.type === 'owner-message' && (bFocus || store.memory?.focus)) {
      const text = String(event.payload?.text ?? '');
      const RESUME_CUE = /(继续|接着|回到刚才|刚才那个|接着说)/;
      try {
        if (focusWriter === 'b') {
          if (bFocus) {
            if (RESUME_CUE.test(text)) memoryBridge.resumeActivity({ activityId: bFocus.activityId, at: clock() });
            else if (bFocus.status === 'active') memoryBridge.suspendActivity({ activityId: bFocus.activityId, at: clock() });
          }
        } else {
          await store.saveMemory(memory => {
            if (!memory.focus) return;
            if (RESUME_CUE.test(text)) {
              // 恢复时重新校验引用：已删除的引用丢弃，再沿同一活动 ID 恢复。
              const checked = validateFocusRefs(memory.focus, memory.memories);
              if (checked) memory.focus = { ...checked, status: 'active', resumedAt: clock(), updatedAt: clock() };
            } else if (memory.focus.status === 'active') {
              suspendFocus(memory, { now: clock() });
            }
          });
        }
      } catch (error) {
        logger?.warn?.('[cognition] focus 状态更新失败', { error: error?.message });
      }
    }
    if (cycle) {
      const beforeMemoryIds = new Set(store.memory.memories.map(row => row.id));
      try {
        const result = await cycle.run(event);
        if (aEngine && event.type === 'tool-result') {
          const cid = String(event.payload?.correlationId ?? '');
          const done = cid ? aPending.get(cid) : null;
          if (done) {
            aPending.delete(cid);
            try { await done({ ok: event.payload?.ok === true, result: event.payload?.result ?? {} }); } catch { /* A 结算失败不阻断宿主 */ }
            await saveAState();
          } else if (aEngine && cid.startsWith('a:')) {
            // 重启后没有内存回调，但 A 的 pending 还在：按活动 ID 结算一次。
            try { await aEngine.receipt({ activityId: cid.slice(2), ok: event.payload?.ok === true, result: event.payload?.result ?? {} }); } catch { /* ignore */ }
            await saveAState();
          }
          scheduleAAlarm();
        }
        // D3：观看类回执自动记录进度；视频编号从**匹配的工具调用**里取。
        if (event.type === 'tool-result') {
          try {
            let videoId = null;
            const correlationId = String(event.payload?.correlationId ?? '');
            if (correlationId) {
              const records = await store.readExperience();
              const call = records.find(record => record?.event?.type === 'tool-call'
                && (record?.event?.id === correlationId || record?.event?.payload?.correlationId === correlationId));
              const callPayload = call?.event?.payload ?? {};
              videoId = String(callPayload.target ?? callPayload.args?.videoId ?? callPayload.args?.bvid
                ?? callPayload.args?.id ?? callPayload.videoId ?? '').trim() || null;
            }
            if (!videoId) videoId = String(event.payload?.target ?? event.payload?.result?.videoId ?? '').trim() || null;
            if (focusWriter === 'b') {
              let proj = memoryBridge?.focusProjection?.();
              const next = event.payload?.result?.nextFrom;
              if (next !== undefined && next !== null && String(next).trim() !== '') {
                // 没有活动时按视频自动开一条观看活动：否则第一条回执只会被
                // "activity-missing" 丢掉，检查点永远写不进 B 工作记忆。
                if (!proj && videoId && typeof memoryBridge.startActivity === 'function') {
                  const activityId = `watch-${String(videoId).slice(0, 40)}-${Number(event.at) || Date.now()}`;
                  memoryBridge.startActivity({
                    activityId,
                    goal: `看 ${videoId}`,
                    videoId,
                    at: event.at
                  });
                  proj = memoryBridge?.focusProjection?.();
                }
                if (proj) {
                  memoryBridge.applyWatchReceipt({
                    activityId: proj.activityId,
                    videoId,
                    checkpoint: `看到 ${formatNextFrom(next)}`,
                    at: event.at
                  });
                }
              }
            } else {
              await store.saveMemory(memory => applyReceiptToFocus(memory, event, { videoId }));
            }
          } catch (error) {
            logger?.warn?.('[cognition] 自动记录检查点失败', { error: error?.message });
          }
        }
        await maybeInitiateFromMemory(event, beforeMemoryIds).catch(error => {
          logger?.warn?.('[cognition] 内在触发失败', { error: error?.message });
        });
        if (result?.trace) {
          await store.appendTrace({
            at: event.at,
            eventId: event.id,
            type: event.type,
            traceId: result.trace.id,
            stages: result.trace.stages
          });
        }
      } catch (error) {
        logger?.error?.('[cognition] 循环执行失败', { eventId: event.id, error: error?.message });
      }
    }
  }

  // 维护：maintenance 事件触发，或内核自触发（距上次超过 MAINTENANCE_INTERVAL_MS）。
  const MAINTENANCE_INTERVAL_MS = 24 * 3600_000;
  const WAL_STALE_MS = 3600_000;

  // WAL 自愈：只接受"可证明结算"的证据。
  // 2026-12-01 收紧（ChatGPT 015）：
  //   - 外部回执**不能单独**结算；必须有本地处理记录（`processedActionIds`）；
  //   - 待办已有 correlationId 时，回执缺该字段或不一致都判为证据不足；
  //   - 原始 ok:true 交给正常回执处理流程，不在这里终结待办。
  async function healStalePendingActions({ now = clock(), receipts = [] } = {}) {
    const pending = await store.readPendingActions();
    const settled = new Map();
    for (const receipt of receipts) {
      if (!receipt || typeof receipt.actionId !== 'string') continue;
      if (receipt.settled === true || receipt.ok === true) settled.set(receipt.actionId, receipt);
    }
    const processed = new Set(Array.isArray(store.memory?.processedActionIds) ? store.memory.processedActionIds : []);
    const healed = [];
    for (const entry of pending) {
      const at = Number(entry?.at ?? entry?.createdAt) || 0;
      if (!at || now - at < WAL_STALE_MS) continue;
      // 1) 本地已处理是结算的必要条件。
      if (!processed.has(entry.actionId)) continue;
      // 2) 待办带 correlationId 时，任何外部回执必须身份一致；缺字段也算证据不足。
      const receipt = settled.get(entry.actionId);
      if (receipt && entry.correlationId) {
        const identityOk = typeof receipt.correlationId === 'string'
          && receipt.correlationId === entry.correlationId;
        if (!identityOk) continue;
      }
      await store.appendPendingResolved({
        actionId: entry.actionId,
        correlationId: entry.correlationId ?? entry.actionId,
        outcome: 'resolved',
        backfilled: true
      });
      healed.push(entry.actionId);
    }
    return healed;
  }

  async function maintain({ now = clock(), receipts = [] } = {}) {
    const plan = planMaintenance(store.memory.memories, {
      now,
      capacity,
      // 用真实日记索引（memory.diaryIndex 是迁移前的旧索引，只剩 1 条），
    // 否则"日记里引用过的记忆"会被当普通记忆归档掉。
    diaryIndex: (() => {
      try {
        const entries = readDiaryIndex(store.root)?.entries;
        if (Array.isArray(entries) && entries.length > 0) return entries;
      } catch { /* 读不到就用旧值 */ }
      return store.memory.diaryIndex;
    })()
    });
    const result = plan.archive.length
      ? await store.archiveMemories(plan.archive, { at: now })
      : { archived: [] };
    const dedupe = autoConsolidate ? planDedupe(store.memory.memories, { now }) : [];
    let proposals = [];
    await store.saveMemory(memory => {
      const byId = new Map(memory.memories.map(row => [row.id, row]));
      for (const op of dedupe) {
        const duplicate = byId.get(op.duplicateId);
        if (duplicate && !duplicate.supersededBy) {
          duplicate.supersededBy = op.keepId;
          duplicate.supersededAt = now;
          duplicate.updatedAt = now;
        }
      }
      memory.counters.lastMaintenanceAt = now;
      proposals = planProposals(memory.memories, { now });
      memory.proposals = proposals;
    });
    let promoted = [];
    let historyArchived = 0;
    await store.appendActivity({
      at: now,
      kind: 'maintenance',
      archived: result.archived.length,
      proposals: proposals.length,
      deduped: dedupe.length,
      ...(promoted.length > 0 ? { promoted: promoted.length } : {}),
      ...(historyArchived > 0 ? { historyArchived } : {})
    });
    for (const row of promoted) {
      await store.appendActivity({ at: now, kind: 'persona-promoted', id: row.id, label: row.label });
    }

    // 人设演化（2026-11-30）：支持数达标的倾向晋升为人设条目。
    promoted = [];
    try {
      const evolved = await readEvolved(store.root);
      const plan = planPromotions(store.behavior.personality?.items ?? [], evolved, { now });
      if (plan.length > 0) {
        const applied = applyPromotions(store.behavior.personality, evolved, plan, { now });
        await store.saveBehavior(behavior => { behavior.personality = applied.personality; });
        await writeEvolved(store.root, applied.evolved);
        await appendPersonaTraitArchive(store.root, applied.archived, { now });
        promoted = plan.map(row => ({ id: row.entry.id, label: row.entry.label, statement: row.entry.statement }));
      }
    } catch (error) {
      logger?.warn?.('[cognition] 人设晋升失败', { error: error?.message });
    }

    // 与人设同名的倾向/沉底条目：清理掉（人设已经代表它，防双记账）。
    try {
      const evo = await readEvolved(store.root);
      if (evo.entries.length > 0) {
        const itemsNow = store.behavior.personality?.items ?? [];
        const keptItems = itemsNow.filter(row => !row?.promotedTo && !matchEvolved(evo.entries, String(row?.label ?? '')));
        if (keptItems.length !== itemsNow.length) {
          await store.saveBehavior(behavior => { behavior.personality = { ...behavior.personality, items: keptItems }; });
        }
        const dormantNow = await readDormantTraits(store.root);
        const keptDormant = dormantNow.filter(row => !matchEvolved(evo.entries, String(row?.label ?? '')));
        if (keptDormant.length !== dormantNow.length) await writeDormantTraits(store.root, keptDormant);
      }
    } catch (error) {
      logger?.warn?.('[cognition] 人设同名清理失败', { error: error?.message });
    }

    // 倾向的表述修订历史截断（2026-11-30）：每条只留最近 12 条，更早的归档。
    historyArchived = 0;
    try {
      const trimmed = trimTraitHistory(store.behavior.personality?.items ?? [], { limit: 12 });
      if (trimmed.dropped.length > 0) {
        await store.saveBehavior(behavior => { behavior.personality = { ...behavior.personality, items: trimmed.items }; });
        historyArchived = await appendTraitHistoryArchive(store.root, trimmed.dropped, { now });
      }
    } catch (error) {
      logger?.warn?.('[cognition] 倾向历史截断失败', { error: error?.message });
    }

    // WAL 自愈 + 压缩 + 旧档清理（2026-11-29）
    let healed = [];
    let compacted = null;
    let pruned = null;
    try {
      healed = await healStalePendingActions({ now, receipts });
      compacted = await store.compactPendingActions({ now, keepDays: 7 });
      pruned = await store.pruneEventLogs({ now, keepDays: 14 });
    } catch (error) {
      logger?.error?.('[cognition] WAL 维护失败', { error: error?.message });
    }
    return {
      archived: result.archived.length,
      proposals,
      deduped: dedupe,
      promoted
    };
  }

  async function proposals() {
    await ensureReady();
    return (store.memory.proposals ?? []).map(item => ({ ...item }));
  }

  async function applyProposal(id) {
    if (disposed) throw new Error('认知内核已关闭');
    await ensureReady();
    const result = applyProposalToState(store.memory, id, { now: clock(), capacity, timeZone });
    if (result.ok) await store.saveMemory(() => undefined);
    return result;
  }

  async function dismissProposal(id) {
    await ensureReady();
    const result = dismissProposalToState(store.memory, id);
    if (result.ok) await store.saveMemory(() => undefined);
    return result;
  }

  function idle() {
    if (!running && !memorySwitch && pending.length === 0) return Promise.resolve();
    return new Promise(resolve => idleWaiters.push(resolve));
  }

  async function onEvent(raw) {
    if (disposed) throw new Error('认知内核已关闭');
    const checked = normalizeEvent(raw);
    if (!checked.ok) {
      return { accepted: false, eventId: typeof raw?.id === 'string' ? raw.id : null, error: checked.error };
    }
    await ensureReady();
    const event = checked.event;

    // 预算打标：只有会触发付费决策的事件才读预算状态（读失败按可用处理）。
    if (budgetGate && (event.type === 'owner-message' || event.type === 'tick')) {
      try {
        const digest = await budgetGate.peek();
        if (digest) event.budget = digest;
      } catch { /* 预算状态不可读时不影响事件接收 */ }
    }

    const known = eventLog.get(event.id);
    if (recent.has(event.id) || known?.status === 'done') {
      // 重复事件仍要过桥做一次内容比对：同 ID 异正文必须显式冲突，不能静默当重传。
      let conflict = false;
      if (memoryBridge) {
        try {
          const bridged = memoryBridge.record(event, { scope: event.channel });
          conflict = bridged?.conflict === true;
        } catch { /* 桥不可用不影响重复事件回执 */ }
        if (conflict) {
          logger?.warn?.('[cognition] 记忆桥冲突：重复事件正文不同', { eventId: event.id });
          await store.appendActivity({ at: event.at, kind: 'memory-bridge-conflict', eventId: event.id }).catch(() => {});
        }
      }
      return { accepted: true, eventId: event.id, duplicate: true, queued: pending.length, ...(conflict ? { conflict: true } : {}) };
    }
    if (known && (known.status === 'pending' || known.status === 'processing' || known.status === 'failed')) {
      if (!pending.some(item => item.id === event.id)) {
        pending.push(known.event ?? event);
        scheduleDrain();
      }
      recent.add(event.id);
      return { accepted: true, eventId: event.id, duplicate: true, queued: pending.length };
    }

    // 容量不足时在确认接收之前拒绝；不先回 accepted 再丢弃。
    if (pending.length >= queueLimit) {
      return { accepted: false, eventId: event.id, error: 'EVENT_QUEUE_FULL', queued: pending.length };
    }

    try { maybeAppendChronicle(store, { now: clock() }); } catch { /* 编年史失败不影响事件 */ }
    try {
      await store.appendEventRecord(event, { status: 'pending' });
    } catch (error) {
      return {
        accepted: false,
        eventId: event.id,
        error: 'EVENT_PERSIST_FAILED',
        detail: String(error?.message ?? '').slice(0, 200)
      };
    }
    eventLog.set(event.id, { status: 'pending', event, detail: {} });
    pending.push(event);
    recent.add(event.id);
    scheduleDrain();

    return {
      accepted: true,
      eventId: event.id,
      duplicate: false,
      queued: pending.length
    };
  }

  // 称呼配置：只影响"提示词与记忆里的称呼"，不改变 DSH 宿主自身的显示名。
  function ownerLabel() {
    return normalizeOwnerLabel(store.self?.settings?.ownerLabel);
  }

  async function setOwnerLabel(label) {
    await ensureReady();
    const next = normalizeOwnerLabel(label);
    await store.saveSelf(self => {
      self.settings = { ...(self.settings ?? {}), ownerLabel: next };
    });
    await store.appendActivity({ at: clock(), kind: 'owner-label-changed', label: next });
    return { ok: true, ownerLabel: next, default: DEFAULT_OWNER_LABEL };
  }

  async function writeIdentity(input) {
    const checked = normalizeIdentity(input);
    if (!checked.ok) throw new Error(`identity.${checked.error}`);
    await store.saveSelf(self => {
      const previous = self.identity;
      self.identity = {
        ...checked.identity,
        revision: (previous?.revision ?? 0) + 1,
        updatedAt: new Date(clock()).toISOString(),
        ...(input.source ? { source: input.source } : {})
      };
    });
    return { ...store.self.identity };
  }

  async function setIdentity(input) {
    await ensureReady();
    const persona = ensurePersona(store, { now: clock() });
    if (persona.locked === true) {
      return { ok: false, locked: true, reason: 'persona-locked', persona: personaView(store, { now: clock() }) };
    }
    return writeIdentity(input);
  }

  async function status() {
    await ensureReady();
    const self = store.self;
    const memory = store.memory;
    const behavior = store.behavior;
    // 真实日记篇数：扫 documents/diary（失败时退回旧索引，不让面板崩）。
    let diaryCount = memory.diaryIndex.length;
    try {
      const diaries = await store.listDiaries();
      if (Array.isArray(diaries)) diaryCount = diaries.length;
    } catch { /* 保持旧值 */ }
    return {
      schema: 1,
      state: 'ready',
      version: '0.5.0',
      memoryBackend: { mode: memoryMode, migration: memoryMigration, canSwitch: Boolean(openMemoryBridge) },
      ownerLabel: ownerLabel(),
      identity: self.identity ? { name: self.identity.name, gender: self.identity.gender } : null,
      counts: {
        memories: memoryMode === 'b' && typeof memoryBridge?.countMemories === 'function'
          ? memoryBridge.countMemories()
          : memory.memories.length,
        // 2026-11-30 修：memory.diaryIndex 是迁移前的旧索引（只剩 1 条），
        // 面板概览因此一直显示"日记 1 篇"。真实篇数以 documents/diary/index.json 为准。
        diary: diaryCount,
        archived: Number(memory.counters.archived) || 0,
        events: memory.counters.events
      },
      // 只暴露展示需要的字段；processedEventIds 是内部去重记录，不发给 UI。
      affect: (() => {
        const { processedEventIds, ...rest } = behavior.affect ?? {};
        return { ...rest, tired: Number(rest.energy) < 20 };
      })(),
      drives: driveSummary(behavior, { limit: 8 }),
      association: resolvedAssociation ? resolvedAssociation.stats() : { enabled: false },
      personality: {
        enabled: personality === true,
        revision: Number(store.behavior.personality?.revision) || 0,
        traits: activeTraits(store.behavior.personality, { limit: 5 })
      },
      // 约定与偏好：她自己维护的两份清单（面板只读展示，含引用与时间；注入只用 text）。
      owner: (() => {
        const lists = readOwnerLists(stateRoot);
        const mapRow = (row, withCount) => ({
          id: row.id,
          text: String(row.text ?? ''),
          evidence: String(row.evidence ?? ''),
          at: Number(row.at) || null,
          updatedAt: Number(row.updatedAt) || null,
          ...(withCount ? { count: Number(row.count) || 1 } : {})
        });
        return {
          rules: { label: OWNER_KIND_LABEL.rules, items: lists.rules.items.map(row => mapRow(row, false)) },
          preferences: { label: OWNER_KIND_LABEL.preferences, items: lists.preferences.items.map(row => mapRow(row, true)) }
        };
      })(),
      // 她自己的倾向：当前生效的 traits + 说话习惯（只读预览）。
      tendencies: (() => {
        const traits = activeTraits(store.behavior.personality, { limit: 40 })
          .map(row => ({ id: row.id, label: row.label, statement: row.statement, confidence: row.confidence, support: Array.isArray(row.support) ? row.support.length : 0 }));
        const habits = Array.isArray(store.self?.speakHabits) ? store.self.speakHabits : [];
        return {
          traits,
          speakHabits: habits.map(row => ({ id: row.id, label: row.label, statement: row.statement, confidence: row.confidence, scope: row.scope }))
        };
      })(),
      feedback: {
        evidence: (Array.isArray(memory.feedbackEvidence) ? memory.feedbackEvidence : []).slice(-8)
      },
      reflection: resolvedReflector
        ? { enabled: true, ...resolvedReflector.status() }
        : { enabled: false },
      habits: { active: self.habits.length, dormant: self.habitsDormant.length },
      loop: cycle
        ? { enabled: true, pending: cycle.pendingCount(), model: Boolean(model) }
        : { enabled: false, pending: 0, model: false },
      queue: {
        pending: pending.length,
        dropped,
        processed,
        failures,
        recovered,
        persisted: eventLog.size,
        limit: queueLimit,
        hardLimit: queueLimit
      },
      lastEventAt: memory.counters.lastEventAt,
      proactive: aEngine
        ? { enabled: true, state: aEngine.stateName, alarm: aEngine.state.pendingAlarm ?? null }
        : { enabled: false },
      budget: budgetGate ? await budgetGate.peek() : null
    };
  }

  async function memories({ limit = 20, offset = 0, kind = null, layer = null, includeArchived = false } = {}) {
    await ensureReady();
    const size = Math.min(Math.max(Number(limit) || 20, 1), 200);
    const start = Math.max(Number(offset) || 0, 0);
    if (memoryMode === 'b' && typeof memoryBridge?.listMemories === 'function') {
      return memoryBridge.listMemories({ limit: size, offset: start, kind, layer });
    }
    const timeOfRow = row => {
      const created = Date.parse(row?.createdAt || '');
      if (Number.isFinite(created)) return created;
      const occurred = Number(row?.occurredAt);
      return Number.isFinite(occurred) ? occurred : 0;
    };
    const rows = store.memory.memories.filter(row => {
      if (kind && row.kind !== kind) return false;
      if (layer && row.layer !== layer) return false;
      if (!includeArchived && row.archivedAt) return false;
      return true;
    });
    // 最新优先：否则 limit 截断总是切掉刚发生的事（界面因此看不到新记忆）。
    const ordered = rows.slice().sort((a, b) => timeOfRow(b) - timeOfRow(a));
    return ordered.slice(start, start + size).map(row => ({ ...row }));
  }

  async function diaryList() {
    await ensureReady();
    const rows = await store.listDiaries();
    return rows;
  }

  async function diaryRead(id) {
    await ensureReady();
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(id)) {
      throw new Error('diaryRead: 非法日记 id');
    }
    const text = await store.readDiary(id);
    return text === null ? null : { id, text };
  }

  // ---------- 日记工具（给她本人用）----------
  function diaryToday() {
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: timeZone || 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
      }).format(new Date(clock()));
    } catch {
      return new Date(clock()).toISOString().slice(0, 10);
    }
  }

  // 日记条目的 at / createdAt 必须是真实写入时间。
  // 旧实现把每条都写成"那天 12:00+08:00"，于是 index.json 里 11-22/23/24 全是
  // 2026-11-xxT04:00:00.000Z（本地正午），和文件实际写入时间（08:00 / 22:00）对不上。
  // 归属哪一天由条目自带的 day 字段决定，不靠时间戳反推，所以这里可以直接用真实时间。
  function diaryStampForDay(day) {
    // 保留函数名（调用方与返回值里还有 stamp 字段），但只作为"这一天"的展示锚点，
    // 不再写进 at。真实写入时间由 clock() 提供。
    return new Date(`${day}T12:00:00+08:00`).toISOString();
  }

  async function diaryToolWrite(input = {}) {
    await ensureReady();
    const mode = ['create', 'append', 'revise'].includes(input.mode) ? input.mode : 'create';
    const today = diaryToday();
    const targetDay = /^\d{4}-\d{2}-\d{2}$/.test(String(input.day ?? '')) ? String(input.day) : today;
    const body = String(input.text ?? '').trim();
    if (!body) return { ok: false, reason: 'empty-text' };
    const diff = Math.round((Date.parse(`${today}T00:00:00+08:00`) - Date.parse(`${targetDay}T00:00:00+08:00`)) / 86400000);
    const rows = await store.listDiaries();
    const dayRows = rows.filter(row => row.day === targetDay && !row.archived);

    if (mode === 'create') {
      if (diff < 0) return { ok: false, reason: 'future-day', detail: '不能写未来的日记' };
      if (diff > 1) return { ok: false, reason: 'too-old', detail: '只能补写前一天的日记' };
      const baseId = `d-${targetDay.replaceAll('-', '')}`;
      let id = /^d-[0-9a-z-]{6,64}$/.test(String(input.id ?? '')) ? String(input.id) : null;
      if (!id) {
        id = baseId;
        for (let i = 2; dayRows.some(row => row.id === id); i += 1) id = `${baseId}-${i}`;
      }
      const writtenAt = new Date(clock()).toISOString();
      const result = createDiary(store.root, { id, day: targetDay, text: body, mood: String(input.mood ?? ''), at: writtenAt });
      return { ...result, day: targetDay, stamp: writtenAt };
    }

    if (diff !== 0) return { ok: false, reason: 'locked', detail: '只有当天的日记可以修改' };
    const entry = dayRows[dayRows.length - 1] ?? null;
    if (!entry) return { ok: false, reason: 'no-diary-today' };
    const current = await store.readDiary(entry.id);
    if (current === null) return { ok: false, reason: 'read-failed' };
    const nextText = mode === 'append' ? `${String(current).trimEnd()}\n\n${body}` : body;
    return reviseDiary(store.root, { reviseOf: entry.id, text: nextText, mood: String(input.mood ?? ''), at: new Date(clock()).toISOString() });
  }

  async function diaryToolList({ limit = 30 } = {}) {
    await ensureReady();
    const today = diaryToday();
    const rows = await store.listDiaries();
    return rows.slice(0, Math.max(1, Math.min(100, Number(limit) || 30))).map(row => ({
      id: row.id,
      day: row.day,
      chars: row.chars ?? null,
      revision: row.revision ?? null,
      archived: row.archived === true,
      writable: row.day === today
    }));
  }

  async function diaryToolRead({ id, history = false } = {}) {
    await ensureReady();
    const text = await store.readDiary(String(id ?? ''));
    if (text === null) return { ok: false, reason: 'not-found' };
    const entry = (await store.listDiaries()).find(row => row.id === id) ?? null;
    const hist = history
      ? readDiaryHistory(store.root, String(id)).slice(-5).map(row => ({
          at: row.at ?? null,
          revision: row.revision ?? null,
          action: row.action ?? null,
          body: String(row.body ?? '').slice(0, 1200)
        }))
      : undefined;
    return { ok: true, id, day: entry?.day ?? null, updatedAt: entry?.updatedAt ?? null, revision: entry?.revision ?? null, text, ...(history ? { history: hist } : {}) };
  }

  async function activity({ limit = 50 } = {}) {
    await ensureReady();
    const size = Math.min(Math.max(Number(limit) || 50, 1), ACTIVITY_TAIL_MAX);
    return store.memory.activity.slice(-size).map(row => ({ ...row }));
  }

  // 翻记录：按日期或关键字从事件台账里取她说过的、用户说过的、她做过的。
  // 纯逻辑在 memory/history-query.js（可单测）；这里只负责读台账、存状态。
  async function historyQuery(options = {}) {
    await ensureReady();
    const records = memoryBridge ? memoryBridge.records() : await store.readExperience();
    const state = await store.readQueryState();
    const { result, state: nextState } = queryHistory(records, options, { now: clock(), state });
    // 按引用读取不参与搜索进度，不写查询状态。
    if (options?.ref === undefined) await store.writeQueryState(nextState);
    return result;
  }

  // D3 工作记忆：focus 的读写都走现有 store；动作是否已发出仍以 pendingActions 与回执为准。
  async function focusView() {
    await ensureReady();
    if (focusWriter === 'b') return memoryBridge?.focusProjection?.() ?? null;
    return normalizeFocus(store.memory?.focus);
  }
  // B 工作记忆的只读投影（批次 1）；写入权仍在旧 focus。
  // B 长期记忆召回（插件启动验收用；未接入对话循环）。
  async function legacyRecall({ query = '', limit = 3 } = {}) {
    await ensureReady();
    return memoryBridge?.recall?.(query, { limit, now: clock() }) ?? [];
  }

  async function focusProjectionView() {
    await ensureReady();
    return memoryBridge?.focusProjection?.() ?? null;
  }
  async function pendingActions() {
    await ensureReady();
    return store.readPendingActions();
  }
  async function appendPendingAction(entry) {
    await ensureReady();
    return store.appendPendingAction(entry);
  }
  async function focusStart(input = {}) {
    await ensureReady();
    if (focusWriter === 'b') {
      const r = memoryBridge?.startActivity?.({ activityId: input.activityId, goal: input.goal, checkpoint: input.checkpoint, videoId: input.videoId, at: clock() });
      return { ok: r?.ok !== false, focus: memoryBridge?.focusProjection?.() ?? null };
    }
    let result = null;
    await store.saveMemory(memory => { result = startFocus(memory, input, { now: clock() }); });
    return result;
  }
  async function focusCheckpoint(input = {}) {
    await ensureReady();
    if (focusWriter === 'b') {
      const current = memoryBridge?.focusProjection?.();
      const r = current ? memoryBridge.updateActivity({ activityId: current.activityId, checkpoint: input.checkpoint, at: clock() }) : { ok: false, error: 'focus-missing' };
      return { ok: r?.ok !== false, focus: memoryBridge?.focusProjection?.() ?? null };
    }
    let result = null;
    await store.saveMemory(memory => { result = checkpointFocus(memory, input, { now: clock() }); });
    return result;
  }
  async function focusSuspend() {
    await ensureReady();
    if (focusWriter === 'b') {
      const current = memoryBridge?.focusProjection?.();
      const r = current ? memoryBridge.suspendActivity({ activityId: current.activityId, at: clock() }) : { ok: false, error: 'focus-missing' };
      return { ok: r?.ok !== false, focus: memoryBridge?.focusProjection?.() ?? null };
    }
    let result = null;
    await store.saveMemory(memory => { result = suspendFocus(memory, { now: clock() }); });
    return result;
  }
  async function focusResume() {
    await ensureReady();
    if (focusWriter === 'b') {
      const current = memoryBridge?.focusProjection?.();
      const r = current ? memoryBridge.resumeActivity({ activityId: current.activityId, at: clock() }) : { ok: false, error: 'focus-missing' };
      return { ok: r?.ok !== false, focus: memoryBridge?.focusProjection?.() ?? null };
    }
    let result = null;
    await store.saveMemory(memory => {
      const checked = validateFocusRefs(memory.focus, memory.memories);
      if (checked) {
        memory.focus = { ...checked, status: 'active', resumedAt: clock(), updatedAt: clock() };
        result = { ok: true, focus: memory.focus };
      } else {
        result = { ok: false, error: 'focus-missing' };
      }
    });
    return result;
  }
  async function focusRelease({ reason = 'completed' } = {}) {
    await ensureReady();
    if (focusWriter === 'b') {
      const current = memoryBridge?.focusProjection?.();
      const r = current ? memoryBridge.releaseActivity({ activityId: current.activityId, at: clock() }) : { ok: false, error: 'focus-missing' };
      return { ok: r?.ok !== false };
    }
    let result = null;
    await store.saveMemory(memory => { result = releaseFocus(memory, { reason, now: clock() }); });
    return result;
  }

  // 只读诊断：取最近若干次循环的阶段摘要，可按 eventId 过滤。
  async function trace({ eventId = null, limit = 20 } = {}) {
    await ensureReady();
    const size = Math.min(Math.max(Number(limit) || 20, 1), 200);
    const rows = await store.readTraces({ limit: 500 });
    const filtered = eventId ? rows.filter(row => row.eventId === eventId) : rows;
    return filtered.slice(-size);
  }

  // 备份/迁移：导出 ZIP；导入前先预览，目标非空时默认拒绝。
  async function exportData({ includeActivity = false, includeTrace = false, includeSiblings = true } = {}) {
    await ensureReady();
    const { buffer, manifest } = await exportArchive({
      root: stateRoot,
      includeActivity,
      includeTrace,
      // 默认把 bilibili / budget / bus 的数据一起打包，否则搬走会丢观察记录和预算账本
      siblings: includeSiblings ? [...SIBLING_NAMES] : [],
      clock
    });
    const stamp = new Date(clock()).toISOString().slice(0, 10).replace(/-/g, '');
    return {
      filename: `cognition-backup-${stamp}.zip`,
      base64: buffer.toString('base64'),
      bytes: buffer.length,
      manifest
    };
  }

  async function previewDataImport({ base64 } = {}) {
    await ensureReady();
    if (typeof base64 !== 'string' || !base64) throw new Error('previewDataImport: 缺少备份内容');
    const buffer = Buffer.from(base64, 'base64');
    return previewImport({ root: stateRoot, buffer });
  }

  async function importData({ base64, mode = 'empty-only', restoreSiblingsRaw = false } = {}) {
    if (disposed) throw new Error('认知内核已关闭');
    if (running || pending.length > 0) throw new Error('导入前需要内核空闲：请等待当前事件处理完成');
    await ensureReady();
    if (typeof base64 !== 'string' || !base64) throw new Error('importData: 缺少备份内容');
    const buffer = Buffer.from(base64, 'base64');
    const result = await importArchive({ root: stateRoot, buffer, mode, restoreSiblingsRaw, clock });
    await store.reload();
    recent = new Set(store.memory.recentEventIds);
    return result;
  }

  // 费用可观测：只记录，不设配额、不阻断正常实验。
  async function recordModelCall(entry = {}) {
    if (disposed) return;
    try {
      await ensureReady();
      await store.appendActivity({
        at: new Date(clock()).toISOString(),
        kind: 'model-call',
        provider: entry.provider ?? null,
        model: entry.model ?? null,
        ok: entry.ok === true,
        ms: Number.isFinite(entry.ms) ? entry.ms : null,
        usage: entry.usage ?? null,
        error: entry.error ?? null
      });
    } catch (error) {
      logger?.warn?.('[cognition] 模型费用记录失败', { error: error?.message });
    }
  }

  async function reflectNow() {
    await ensureReady();
    if (!resolvedReflector) return { status: 'disabled', calls: 0 };
    return resolvedReflector.processNow();
  }

  async function traits() {
    await ensureReady();
    return activeTraits(store.behavior.personality, { limit: 24, minConfidence: 0 });
  }

  async function revertPersonalityTrait(id, toRevision = null) {
    await ensureReady();
    let reverted = null;
    let target = null;
    await store.saveBehavior(behavior => {
      const out = revertTrait(behavior.personality, id, { now: clock(), toRevision });
      behavior.personality = out.personality;
      reverted = out.reverted;
      target = out.toRevision ?? null;
    });
    if (!reverted) return { reverted: null };
    await store.appendActivity({ at: clock(), kind: 'trait-reverted', traitId: reverted, toRevision: target });
    await store.appendPersonalityRevision?.({
      at: clock(),
      kind: 'revert',
      traitId: reverted,
      toRevision: target,
      revision: store.behavior.personality.revision,
      items: store.behavior.personality.items
    });
    return { reverted, toRevision: target };
  }

  async function disablePersonalityTrait(id, reason = 'manual') {
    await ensureReady();
    let disabled = null;
    await store.saveBehavior(behavior => {
      const out = disableTrait(behavior.personality, id, { now: clock(), reason });
      behavior.personality = out.personality;
      disabled = out.disabled;
    });
    if (!disabled) return { disabled: null };
    await store.appendActivity({ at: clock(), kind: 'trait-disabled', traitId: disabled, reason });
    await store.appendPersonalityRevision?.({
      at: clock(),
      kind: 'disable',
      traitId: disabled,
      reason,
      revision: store.behavior.personality.revision,
      items: store.behavior.personality.items
    });
    return { disabled };
  }

  async function dispose() {
    if (disposed) return;
    await idle();
    disposed = true;
    if (alarmTimer) { clearInterval(alarmTimer); alarmTimer = null; }
    if (aTimer) { clearTimeout(aTimer); aTimer = null; }
    try { await aIdlePromise; } catch { /* ignore */ }
    if (aTimer) { clearTimeout(aTimer); aTimer = null; }
    resolvedExtractor?.dispose?.();
    resolvedReflector?.dispose?.();
    restoreExperienceWriter?.();
    if (ownsMemoryBridge) memoryBridge?.close?.();
    await store.dispose();
  }

  return {
    schema: 1,
    onEvent,
    status,
    switchToBMemory,
    persona: async () => {
      await ensureReady();
      const view = personaView(store, { now: clock() });
      const items = Array.isArray(store.behavior?.personality?.items) ? store.behavior.personality.items : [];
      return {
        ...view,
        tendencies: items.slice(-24).map(item => ({
          label: item.label,
          statement: item.statement,
          confidence: item.confidence,
          status: item.status,
          support: Array.isArray(item.support) ? item.support.length : 0,
          updatedAt: item.updatedAt ?? null
        }))
      };
    },
    chronicleList: async ({ limit = 30 } = {}) => {
      await ensureReady();
      return listChronicle(store, { limit });
    },
    chronicleRead: async id => {
      await ensureReady();
      return readChronicle(store, id);
    },
    ownerLabel,
    setOwnerLabel,
    identity: async () => {
      await ensureReady();
      return store.self.identity ? { ...store.self.identity } : null;
    },
    setIdentity,
    memories,
    diaryList,
    diaryRead,
    diaryToolWrite,
    diaryToolList,
    diaryToolRead,
    alarmToolSet,
    alarmToolList,
    alarmToolRemove,
    ownerToolList,
    ownerToolAdd,
    ownerToolUpdate,
    ownerToolRemove,
    ownerLists,
    // 工具使用统计：给 tools.list 做展示层合并（定义在 catalog，次数在这里）。
    historyQuery,
    toolUsage: async () => {
      await ensureReady();
      return store.readSkills();
    },
    checkAlarms,
    activity,
    trace,
    proposals,
    applyProposal,
    dismissProposal,
    exportData,
    previewDataImport,
    importData,
    recordModelCall,
    reflectNow,
    focusView,
    focusProjectionView,
    legacyRecall,
    pendingActions,
    appendPendingAction,
    aIdle,
    aBook,
    aStatus,
    closeMemoryBridge: () => memoryBridge?.close?.(),
    focusStart,
    focusCheckpoint,
    focusSuspend,
    focusResume,
    focusRelease,
    drainSelfWakes,
    traits,
    backfillTraits: backfillPersonalityTraits,
    revertTrait: revertPersonalityTrait,
    disableTrait: disablePersonalityTrait,
    idle,
    dispose,
    get queueLimit() {
      return queueLimit;
    },
    get capacity() {
      return capacity;
    }
  };
}
