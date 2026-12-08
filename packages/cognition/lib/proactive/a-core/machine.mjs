// machine.mjs — 调度层：四态机 + 边沿触发 + 单执行者宏步 + impasse 主闸
// 不含 timer：所有入口都是真实事件（boot / idle.entered / activity.done / receipt / external）
import { settle } from './state.mjs';
import { preferWith, normalizePrefs } from './prefs.mjs';

export const MAX_STEPS = 3;        // 每次闲置期最多活动请求（REST 不计）
export const MAX_MACRO = 8;        // 宏步上限，超限即死信
export const EPS = 0.01;           // 支配者所需的领先幅度
export const PENDING_TTL = 120_000; // 在途活动的最长等待（到期惰性判定，不是轮询）

/** REST 的成因分类：只有 chose-rest 是「她自己选的休息」 */
export const REST_CAUSE = {
  CHOSE: 'chose-rest',
  POLICY: 'policy-pick',
  NO_CANDIDATE: 'no-candidates',
  BUDGET: 'budget',
  OVERFLOW: 'macro-overflow',
  FAILED: 'activity-failed',
  BOOT: 'boot-quiet',
  PARSE: 'parse-failure',
};

/** REST 成因 → 一句人话（activity 流水里写自然语言，不写枚举） */
const WHY_TEXT = {
  'chose-rest': '没有想做的事，就先歇着',
  'policy-pick': '两个差不多，随手挑了一个',
  'no-candidates': '手上没有可做的事',
  'budget': '这一轮做得够多了，先停',
  'macro-overflow': '一次涌进来太多事，先停',
  'boot-quiet': '刚醒过来，先静一会儿',
  'parse-failure': '想法没成形，先搁着',
  'activity-failed': '那件事没做成',
};

/** 偏好语义（Soar）：winner / pick（全平局）/ impasse。见 049 §2.3 */
export function compare(cands, st) {
  const ok = (cands ?? []).filter(c => c && c.allowed !== false);
  if (!ok.length) return { impasse: 'constraint-failure' };
  if (ok.length === 1) return { winner: ok[0] };

  const dom = ok.find(a => ok.every(b => a === b || (a.weight - b.weight) > EPS));
  if (dom) return { winner: dom };

  const allIndiff = ok.every(a => ok.every(b => a === b || Math.abs(a.weight - b.weight) <= EPS));
  if (allIndiff) return { pick: policyPick(ok, st) };

  return { impasse: 'tie' };
}

/** 全平局择一：确定性轮换，不用随机（随机会让「人格」在平局处消失） */
function policyPick(ok, st) {
  const sorted = [...ok].sort((a, b) => (a.lastUsed ?? 0) - (b.lastUsed ?? 0) || String(a.id).localeCompare(String(b.id)));
  const i = (st.pick ?? 0) % sorted.length;
  st.pick = (st.pick ?? 0) + 1;
  return sorted[i];
}

export function createMachine({
  state, propose, execute,
  now = () => Date.now(), audit = () => {}, onActivity = () => {},
  proposerId = 'stub',          // 'model' 时才算模型的选择
  extraCandidates = () => [],   // 系统提供的候选（如「逛」），与模型候选一起比较
} = {}) {
  const S = state;
  const queue = [];
  let draining = false;
  let drainPromise = null;
  let overlap = 0, maxOverlap = 0;

  S.pending ??= {};

  const raise = (ev) => queue.push(ev);

  /** 活动流水：cognition 形状（kind 开放 + reason 自然语言），滚动 200 条 */
  function logActivity(kind, { reason = '', eventId = null, extra = {} } = {}) {
    S.activity ??= [];
    const row = { schema: 1, at: now(), kind, eventId, reason: String(reason ?? ''), ...extra };
    S.activity.push(row);
    S.activity = S.activity.slice(-200);
    onActivity(row);
  }

  /* ── 边沿 ─────────────────────────────────── */
  function enterIdle() {
    if (S.idle.settled) return false;
    S.idle.settled = true;
    S.idle.epoch += 1;
    raise({ type: 'idle.entered', id: `idle-${S.idle.epoch}` });
    return true;
  }
  function leaveIdle() { S.idle.settled = false; }

  function resting(why) {
    S.state = 'resting';
    enterIdle();
    logActivity('rest', { reason: WHY_TEXT[why] ?? String(why) });
    audit({ kind: 'rest', why, epoch: S.idle.epoch, revision: S.revision });
    return { state: S.state, why };
  }

  /* ── 在途活动的惰性到期（不是轮询：只在事件到来时读一次）── */
  function expirePending() {
    const t = now();
    for (const [id, p] of Object.entries(S.pending)) {
      if (p.deadline > t) continue;
      delete S.pending[id];
      if (!S.done.includes(id)) S.done.push(id);
      audit({ kind: 'pending-expired', activityId: id, waited: t - p.at });
    }
  }

  /* ── 单执行者宏步 ─────────────────────────── */
  async function dispatch(ev) {
    if (ev.external) { leaveIdle(); S.chain.steps = 0; S.chain.id = `c-${S.revision}`; }
    raise({ id: `${ev.type}-${S.revision}-${queue.length}`, ...ev });
    if (draining) return drainPromise;            // 只入队，不重入
    draining = true;
    drainPromise = drain();
    return drainPromise;
  }

  async function drain() {
    let n = 0;
    try {
      while (queue.length) {
        if (++n > MAX_MACRO) {
          const dropped = queue.splice(0);
          S.deadLetter.push(...dropped.map(e => ({ ...e, why: REST_CAUSE.OVERFLOW })));
          audit({ kind: 'macro-overflow', dropped: dropped.length, ids: dropped.map(e => e.id) });
          resting(REST_CAUSE.OVERFLOW);
          return;
        }
        const ev = queue.shift();
        overlap++; maxOverlap = Math.max(maxOverlap, overlap);
        try { await step(ev); } finally { overlap--; }
      }
    } finally {
      // 查到队列为空后立即交还处理权，避免回执进队时误以为还有人在处理。
      draining = false;
      drainPromise = null;
    }
  }

  async function step(ev) {
    if (S.seenEvents.includes(ev.id)) { audit({ kind: 'replay-skip', id: ev.id }); return; }
    expirePending();

    switch (ev.type) {
      case 'boot':
        settle(S, now());
        return resting(REST_CAUSE.BOOT);

      case 'idle.entered':
        // 整个闲置期只有这一次；不再 leaveIdle，避免自激
        if (ev.external) {
          S.idle.settled = true;
          S.idle.epoch += 1;
        }
        return decide('idle-once');

      case 'activity.done':
      case 'receipt': {
        // 只认在途活动：没派发过的回执一律拒收，不改状态
        if (!ev.activityId || !S.pending[ev.activityId]) {
          audit({ kind: 'unknown-receipt', activityId: ev.activityId ?? null });
          return { state: S.state, rejected: 'unknown-receipt' };
        }
        leaveIdle();
        settle(S, now());
        delete S.pending[ev.activityId];

        if (ev.result?.ok === false) {
          // 失败不重试同一件
          if (!S.done.includes(ev.activityId)) S.done.push(ev.activityId);
          audit({ kind: 'activity-failed', activityId: ev.activityId, code: ev.result.code ?? null });
          logActivity('activity-failed', {
            eventId: ev.id, reason: WHY_TEXT[REST_CAUSE.FAILED],
            extra: { activityId: ev.activityId, code: ev.result.code ?? null },
          });
          return resting(ev.result.code ?? REST_CAUSE.FAILED);
        }
        commit(ev);
        return decide(ev.type);
      }

      case 'external':
        return decide('external');

      default:
        return;
    }
  }

  function commit(ev) {
    S.seenEvents.push(ev.id);
    S.revision += 1;
    if (ev.activityId && !S.done.includes(ev.activityId)) S.done.push(ev.activityId);
    if (ev.result?.nudge) for (const [dim, d] of Object.entries(ev.result.nudge)) applyNudge(dim, d);

    // 「逛」的产物：试过什么、有没有试出想做的事
    const art = ev.result?.artifact;
    if (art && (art.tried || art.found !== undefined)) {
      const ep = S.chain.id;                 // 按因果链记：一次外部事件内的多次休息共享同一本账
      S.toolTries ??= {};
      S.toolExhausted ??= {};
      if (Array.isArray(art.tried) && art.tried.length) {
        S.toolTries[ep] = [...(S.toolTries[ep] ?? []), ...art.tried.map(t => t.id)];
        const keys = Object.keys(S.toolTries).slice(-5);   // 键是链 id，不能按数字排
        S.toolTries = Object.fromEntries(keys.map(k => [k, S.toolTries[k]]));
      }
      if (art.found && art.proposal) {
        S.material = { ...(S.material ?? {}), found: { ...art.proposal, tool: art.tool } };
        delete S.toolExhausted[ep];               // 找到了，下次闲置期还能再逛
      } else if (art.found !== undefined) {
        S.toolExhausted[ep] = true;               // 本次闲置期试穿了
      }
    }

    // 「想」的产物：一段内部想法（滚动 20 条，不是记忆库）
    if (art?.note) {
      S.thoughts ??= [];
      S.thoughts.push({ at: now(), note: art.note, activityId: ev.activityId });
      S.thoughts = S.thoughts.slice(-20);
    }

    // 做完一件事之后，本次闲置期不再翻工具（已经有事做了，不用再逛）
    if (ev.activityId?.startsWith('action:')) {
      S.toolExhausted ??= {};
      S.toolExhausted[S.chain.id] = true;
      if (S.material?.found) { const { found, ...restMat } = S.material; S.material = restMat; }
    }

    S.goals = S.goals.map(g => g.id === ev.goalId ? { ...g, receipt: ev.result?.receipt ?? 'ok' } : g);
    S.log.push({ at: now(), kind: 'commit', activityId: ev.activityId, rev: S.revision, found: Boolean(art?.found) });

    // 活动流水：做完了什么、试过什么、想到了什么
    if (art?.tried) for (const t of art.tried) {
      logActivity('tool-try', { reason: t.note ?? '', extra: { tool: t.id, found: Boolean(t.found) } });
    }
    logActivity('activity-done', {
      eventId: ev.id,
      reason: art?.found ? `翻到一件事：${String(art.proposal?.goalText ?? '').slice(0, 30)}`
        : art?.found === false ? (art.note || '探索后没有新发现')
          : art?.note ? `想出一点东西：${String(art.note).slice(0, 30)}`
          : art?.id ? `写下一段：${String(art.id)}`
            : '做完了',
      extra: { activityId: ev.activityId, receipt: ev.result?.receipt ?? null },
    });
  }

  function applyNudge(dim, delta) {
    const lo = dim === 'v' ? -1 : 0;
    S.x[dim] = Math.min(1, Math.max(lo, S.x[dim] + delta));
  }

  /* ── 决策 ────────────────────────────────── */
  /** 把一次决策写进活动流水（自然语言，不写枚举） */
  function logDecision(entry) {
    const text = entry.decision === 'REST' ? (WHY_TEXT[entry.why] ?? '先歇着')
      : entry.decision === 'ACTION' ? `想做一件事：` + String(entry.goalText ?? entry.activityId ?? '')
      : entry.decision === 'EXPLORE' ? '想翻翻看有没有可做的事'
      : entry.decision === 'THINK' ? '心里有点事，先想想'
      : String(entry.decision ?? '');
    logActivity('decision', {
      reason: text,
      extra: {
        decision: entry.decision, why: entry.why ?? null, goalText: entry.goalText ?? null,
        activityId: entry.decision === 'REST' ? null : (entry.activityId ?? null),
        candidates: entry.candidates?.length ?? 0,
      },
    });
  }

  async function decide(reason) {
    const fromModel = (await propose(S)) ?? [];
    const fromSystem = (extraCandidates(S) ?? []).filter(Boolean);
    // 在途或已做过的候选一律剔除：防止同一件事被派发两次
    const cands = [...fromModel, ...fromSystem].filter(c => c && !S.pending[c.id] && !S.done.includes(c.id));

    // 偏好关系：只在两个候选都带 topic 时生效（把更想的一方略微抬高，不改语义）
    const pairs = normalizePrefs(S.prefs).pairs;
    if (pairs.length) {
      for (const a of cands) for (const b of cands) {
        if (a !== b && a.topic && b.topic && preferWith(pairs, a.topic, b.topic)) a.weight = Number(a.weight ?? 0) + 0.06;
      }
    }

    const r = compare(cands, S);
    const entry = {
      at: now(), kind: 'decide', reason, revision: S.revision, epoch: S.idle.epoch,
      decidedBy: proposerId,
      budgetRemaining: Math.max(0, MAX_STEPS - S.chain.steps),
      candidates: cands.map(c => ({ id: c.id, kind: c.kind, weight: Number((c.weight ?? 0).toFixed(3)) })),
    };

    // 没有任何可用候选 = 没有理由做事 → 休息（不是探索）
    if (r.impasse === 'constraint-failure') {
      entry.decision = 'REST'; entry.why = REST_CAUSE.NO_CANDIDATE;
      S.log.push(entry); logDecision(entry);
      return resting(REST_CAUSE.NO_CANDIDATE);
    }

    if (r.impasse) {
      if (S.chain.steps >= MAX_STEPS) { entry.decision = 'REST'; entry.why = REST_CAUSE.BUDGET; S.log.push(entry); logDecision(entry); return resting(REST_CAUSE.BUDGET); }
      S.chain.steps += 1;
      S.state = 'exploring';
      const target = { id: `act-${S.chain.id}-${S.chain.steps}`, kind: 'EXPLORE', impasse: r.impasse };
      entry.decision = 'EXPLORE'; entry.activityId = target.id; entry.impasse = r.impasse;
      S.log.push(entry); logDecision(entry);
      return run(target);
    }

    const chosen = r.winner ?? r.pick;
    entry.decision = chosen.kind;
    entry.goalText = chosen.goalText ?? null;
    entry.activityId = chosen.kind === 'REST' ? null : chosen.id;
    if (r.pick) entry.pickedBy = 'policy';
    // 平局由程序择一 ≠ 模型的选择：成因单独标记，判分不算命中
    if (chosen.kind === 'REST') entry.why = r.pick ? REST_CAUSE.POLICY : REST_CAUSE.CHOSE;

    if (chosen.kind === 'REST') { S.log.push(entry); logDecision(entry); return resting(entry.why); }
    if (S.chain.steps >= MAX_STEPS) { entry.decision = 'REST'; entry.why = REST_CAUSE.BUDGET; S.log.push(entry); logDecision(entry); return resting(REST_CAUSE.BUDGET); }

    S.chain.steps += 1;
    S.state = chosen.kind === 'EXPLORE' ? 'exploring' : 'acting';
    S.log.push(entry); logDecision(entry);
    return run(chosen);
  }

  function run(activity) {
    // EXPLORE / THINK 需要拿到当前状态（试工具、想事情都要看状态）
    const act = (activity.kind === 'EXPLORE' || activity.kind === 'THINK')
      ? {
          ...activity,
          epoch: activity.epoch ?? S.idle.epoch,
          previouslyTried: activity.previouslyTried ?? (S.toolTries?.[S.chain.id] ?? []),
          state: S,
        }
      : activity;

    const at = now();
    S.pending[act.id] = { at, deadline: at + PENDING_TTL };
    const done = (result) => dispatch({
      type: result?.receipt ? 'receipt' : 'activity.done',
      activityId: act.id,
      goalId: act.goalId ?? null,
      result,
      external: false,
    });
    execute(act, done);
    return { state: S.state, activity: act };
  }

  return {
    dispatch,
    compare: (c) => compare(c, S),
    get state() { return S.state ?? 'resting'; },
    stats: () => ({
      maxOverlap, queue: queue.length, deadLetter: S.deadLetter.length,
      epoch: S.idle.epoch, steps: S.chain.steps, pending: Object.keys(S.pending).length,
      busy: draining,                       // 宏步在跑（含正在决策）；观察用，不参与逻辑
    }),
    _S: S,
  };
}
