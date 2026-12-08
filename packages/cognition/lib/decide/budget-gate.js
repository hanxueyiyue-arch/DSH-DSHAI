// 预算闸门：把宿主的 budget 服务包在一次付费模型调用外面（预留 → 调用 → 结算）。
//
// 设计约束：
//   1. budget 插件**没装或用户主动禁用**时整体透传，cognition 行为与之前完全一致
//      —— 预算不是强制依赖，不装也能正常调模型。
//   2. budget **已启用但服务拿不到**（get 抛错、或返回的接口不全）时，**拒绝付费调用**，
//      抛 BUDGET_BLOCKED。绝不能把"预算服务坏了"当成"没有预算"来处理 —— 那等于静默放行。
//   3. 估算输入 token 不靠人工填写：按调用类型记住上次实耗，用 ceil(上次 × 1.2) 当本次预估；
//      首次没有历史时用保守常量（依据历史最坏预留 23359）。
//   4. 预留失败（额度不足 / 未配置 / 账本损坏）不执行付费调用，抛 BUDGET_BLOCKED，
//      由 decide/model-decide 回落确定性策略，并记录 decision-fallback。
//   5. 结算只认真实 usage；拿不到 usage 时**不释放预留**，保持 pending 交给 Budget
//      的 TTL / recover / 对账处理。绝不能把"未取得 usage"等同于"费用为零"。

import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

const BOOTSTRAP_ESTIMATE_TOKENS = 24_000;
const ESTIMATE_GROWTH = 1.2;
const MIN_ESTIMATE_TOKENS = 512;
const USAGE_KEYS = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'];

/** 汇总 Provider 用量；字段缺失按 0，非法值返回 null（视为没有用量）。 */
export function totalUsageTokens(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  let total = 0;
  let present = false;
  for (const key of USAGE_KEYS) {
    const value = usage[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null;
    total += value;
    present = true;
  }
  return present ? total : null;
}

export class BudgetBlockedError extends Error {
  constructor(message, detail = null) {
    super(message);
    this.name = 'BudgetBlockedError';
    this.code = detail?.code ?? 'BUDGET_BLOCKED';
    this.detail = detail ?? null;
  }
}

export function createBudgetGate({
  getBudget = () => null,
  clock = () => Date.now(),
  logger = null,
  // 试跑运行级额度（2026-12-01）：不依赖 Budget 的按日桶，跨午夜、重启继续累计。
  // { file, tokens, required }  —— tokens 是"预留与停止后续调用的阈值"，不是实际计费硬顶。
  runBudget = null
} = {}) {
  // kind -> 上次成功结算的真实 token 总数
  const lastUsed = new Map();

  // ---- 试跑运行级账本（跨午夜/重启累计，原子预留）----
  let runLock = Promise.resolve();
  function withRunLock(fn) {
    const next = runLock.then(fn, fn);
    runLock = next.then(() => undefined, () => undefined);
    return next;
  }
  const isCount = value => Number.isSafeInteger(value) && value >= 0;
  function readRunState() {
    const strictCost = Number(runBudget?.costMicros) > 0;
    if (!runBudget?.file) return { settledTokens: 0, settledCostMicros: 0, pending: {}, existed: false };
    let text = null;
    try {
      text = readFileSync(runBudget.file, 'utf8');
    } catch (error) {
      // 文件不存在 = 首次创建；其它读失败 = 已有账本不可读，必须暂停。
      if (error?.code === 'ENOENT') return { settledTokens: 0, settledCostMicros: 0, pending: {}, existed: false };
      return { corrupt: true, reason: `read-error:${error?.code ?? error?.message}` };
    }
    let raw = null;
    try {
      raw = JSON.parse(text);
    } catch {
      return { corrupt: true, reason: 'parse-error' };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { corrupt: true, reason: 'shape-error' };
    // 已有账本：累计字段必须完整。启用金额上限时还要求 settledCostMicros 明确存在。
    const settledTokens = raw.settledTokens === undefined ? 0 : raw.settledTokens;
    const settledCostMicros = raw.settledCostMicros === undefined ? 0 : raw.settledCostMicros;
    if (strictCost && raw.settledCostMicros === undefined) return { corrupt: true, reason: 'missing-settled-cost' };
    if (!isCount(settledTokens)) return { corrupt: true, reason: 'invalid-settled-tokens' };
    if (!isCount(settledCostMicros)) return { corrupt: true, reason: 'invalid-settled-cost' };
    const pendingRaw = raw.pending === undefined ? {} : raw.pending;
    if (!pendingRaw || typeof pendingRaw !== 'object' || Array.isArray(pendingRaw)) {
      return { corrupt: true, reason: 'invalid-pending' };
    }
    const pending = {};
    for (const [key, item] of Object.entries(pendingRaw)) {
      if (!item || typeof item !== 'object') return { corrupt: true, reason: `invalid-pending-entry:${key}` };
      const tokens = item.tokens;
      if (!isCount(tokens)) return { corrupt: true, reason: `invalid-pending-tokens:${key}` };
      // 启用金额上限时，每笔预留都必须带明确金额；缺字段不能按零读。
      if (strictCost && item.costMicros === undefined) return { corrupt: true, reason: `missing-pending-cost:${key}` };
      const costMicros = item.costMicros === undefined ? 0 : item.costMicros;
      if (!isCount(costMicros)) return { corrupt: true, reason: `invalid-pending-cost:${key}` };
      pending[key] = { ...item, tokens, costMicros };
    }
    return { settledTokens, settledCostMicros, pending, existed: true };
  }
  function writeRunState(state) {
    if (!runBudget?.file) return;
    mkdirSync(dirname(runBudget.file), { recursive: true });
    const tmp = `${runBudget.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    renameSync(tmp, runBudget.file);
  }
  const pendingSum = (state, key) => Object.values(state.pending || {})
    .reduce((sum, item) => sum + (Number(item?.[key]) || 0), 0);

  /** 只读快照：供看门狗/对账读取，不参与判断。 */
  function runBudgetSnapshot() {
    const state = readRunState();
    if (state.corrupt) return { corrupt: true, reason: state.reason, capTokens: runBudget?.tokens ?? null };
    return {
      settledTokens: state.settledTokens,
      settledCostMicros: state.settledCostMicros,
      reservedTokens: pendingSum(state, 'tokens'),
      reservedCostMicros: pendingSum(state, 'costMicros'),
      pending: Object.keys(state.pending || {}).length,
      capTokens: runBudget?.tokens ?? null,
      capCostMicros: runBudget?.costMicros ?? null
    };
  }

  /** 结算运行级账本：真实用量/金额入已结算；拿不到 usage 或宿主结算失败时保留原预留。 */
  async function settleRun(runId, outcome, settleResult = null, settleFailed = false) {
    if (!runBudget) return;
    await withRunLock(() => {
      const state = readRunState();
      if (state.corrupt) return; // 账本坏了不覆盖，留给人工排查
      const entry = state.pending?.[runId];
      if (!entry) return;
      delete state.pending[runId];
      const strictCost = Number(runBudget.costMicros) > 0;
      const usageTokens = totalUsageTokens(outcome?.usage ?? null);
      const settleTokens = settleResult?.tokens;
      const settleCost = settleResult?.cost?.micros;
      const tokensValid = !settleFailed && isCount(settleTokens);
      const costValid = !settleFailed && isCount(settleCost);
      const tokens = tokensValid ? settleTokens : usageTokens;
      // 只有明确、有效的结算金额才能替换预留；null/缺字段/非法都不算。
      if (settleFailed || (strictCost && !costValid)) {
        state.pending[`${runId}:unreconciled`] = {
          tokens: entry.tokens,
          costMicros: entry.costMicros,
          unknown: true,
          unreconciled: true,
          at: clock()
        };
        writeRunState(state);
        return;
      }
      if (tokens !== null) {
        state.settledTokens += tokens;
        state.settledCostMicros += costValid ? settleCost : 0;
        writeRunState(state);
        return;
      }
      state.pending[`${runId}:unknown`] = {
        tokens: entry.tokens,
        costMicros: entry.costMicros,
        unknown: true,
        at: clock()
      };
      writeRunState(state);
    });
  }

  /**
   * 解析预算服务，返回三态之一：
   *   { state: 'absent' }  —— 从未注册（没装 / 用户在 profile 里禁用）—— 允许付费调用
   *   { state: 'ok', budget } —— 已注册且提供者 ACTIVE —— 走预留/结算
   *   { state: 'broken', reason } —— 已注册但取不到可用的实现 —— 拒绝付费调用
   *
   * 为什么要读两次：
   * Cordis 的 ctx.get(name) 默认 strict=true，服务提供者 fiber 不是 ACTIVE 时同样返回
   * undefined —— 与"从未注册"结果一模一样。只读一次会把"失活的预算服务"误判成"没装"，
   * 于是静默放行付费调用。所以同时读 strict=false：拿得到实现说明注册过，
   * 再拿 strict=true 判断它当前是否可用。
   */
  function resolveService() {
    let loose;
    let strict;
    try {
      loose = getBudget(false);
    } catch (error) {
      logger?.warn?.('[cognition] 读取 budget 注册表失败，拒绝付费调用', { error: error?.message });
      return { state: 'broken', reason: `get-error:${error?.message ?? error}` };
    }
    // 宽松读取也拿不到 → 确实没有这个服务（没装或已禁用）。
    if (loose === null || loose === undefined) return { state: 'absent' };

    try {
      strict = getBudget(true);
    } catch (error) {
      logger?.warn?.('[cognition] 读取 budget 服务失败，拒绝付费调用', { error: error?.message });
      return { state: 'broken', reason: `get-error:${error?.message ?? error}` };
    }
    // 注册过但当前不是 ACTIVE（pending / disposing / failed）—— 视为故障，不放行。
    if (strict === null || strict === undefined) {
      logger?.warn?.('[cognition] budget 服务已注册但当前不可用（提供者非 ACTIVE），拒绝付费调用');
      return { state: 'broken', reason: 'service-inactive' };
    }
    if (typeof strict.reserve !== 'function' || typeof strict.settle !== 'function') {
      logger?.warn?.('[cognition] budget 服务接口不全（缺 reserve/settle），拒绝付费调用', {
        hasReserve: typeof strict.reserve === 'function',
        hasSettle: typeof strict.settle === 'function'
      });
      return { state: 'broken', reason: 'incomplete-interface' };
    }
    return { state: 'ok', budget: strict };
  }

  function estimateFor(kind) {
    const previous = lastUsed.get(kind);
    if (!Number.isFinite(previous) || previous <= 0) return BOOTSTRAP_ESTIMATE_TOKENS;
    return Math.max(MIN_ESTIMATE_TOKENS, Math.ceil(previous * ESTIMATE_GROWTH));
  }

  /** 事件打标用：预算不可读时返回 null，绝不让预算故障阻断认知循环本身。 */
  async function peek() {
    const resolved = resolveService();
    if (resolved.state !== 'ok') return null;
    const budget = resolved.budget;
    if (typeof budget.status !== 'function') return null;
    try {
      const status = await budget.status();
      const blocked = status?.guard?.blocked === true || status?.blocked === true;
      return {
        level: blocked ? 'blocked' : 'open',
        remaining: status?.remaining ?? null,
        asOf: new Date(clock()).toISOString()
      };
    } catch (error) {
      logger?.warn?.('[cognition] 预算状态读取失败，按可用处理', { error: error?.message });
      return null;
    }
  }

  /**
   * 包住一次付费调用。run 必须返回 { result, usage }。
   * 返回 { result, budget }；run 抛错时先结算再原样抛出。
   */
  async function wrap({ kind, provider, model, maxOutputTokens = null }, run) {
    const resolved = resolveService();
    if (resolved.state === 'broken') {
      // 预算装了但坏了：宁可这轮不调用，也不静默放行。
      throw new BudgetBlockedError(`预算服务不可用（${resolved.reason}），拒绝发起付费调用`, {
        reason: resolved.reason
      });
    }
    // 试跑模式：预算服务缺失时也拒绝付费调用（不能"没有预算就直通"）。
    if (resolved.state === 'absent' && runBudget?.required) {
      throw new BudgetBlockedError('试跑要求预算服务可用，但当前未检测到 budget 服务', {
        reason: 'budget-absent'
      });
    }

    const runId = `cognition-${kind}-${randomUUID()}`;
    const estimatedInputTokens = estimateFor(kind);
    const budget = resolved.state === 'ok' ? resolved.budget : null;

    // 1) 先向宿主预留，拿到本次的 Token 与金额上界（金额由宿主价目表算出）。
    let reservation = null;
    if (budget) {
      try {
        reservation = await budget.reserve({
          runId,
          provider,
          model,
          estimatedInputTokens,
          ...(Number.isFinite(maxOutputTokens) && maxOutputTokens > 0 ? { maxOutputTokens } : {}),
          caller: 'cognition',
          taskId: kind
        });
      } catch (error) {
        throw new BudgetBlockedError(`预算预留失败：${error?.message ?? error}`, {
          code: error?.code ?? null,
          runId,
          estimatedInputTokens
        });
      }
    }

    const requestUpper = Number(reservation?.tokens) > 0
      ? Number(reservation.tokens)
      : estimatedInputTokens + (Number.isFinite(maxOutputTokens) ? maxOutputTokens : 0);
    const reservationCost = reservation?.cost?.micros;
    const reservationCostValid = Number.isInteger(reservationCost) && reservationCost >= 0;
    // 配了整场金额上限却拿不到合法预留金额：拒绝，不能按零估算放行。
    if (runBudget && Number(runBudget.costMicros) > 0 && !reservationCostValid) {
      if (budget && typeof budget.release === 'function') {
        try { await budget.release({ runId }); } catch { /* 释放失败不影响拒绝 */ }
      }
      throw new BudgetBlockedError('试跑配置了金额上限，但预留阶段没有返回合法金额', {
        code: 'RUN_BUDGET_COST_UNKNOWN', runId, reservationCost: reservationCost ?? null
      });
    }
    const requestCostUpper = reservationCostValid ? reservationCost : 0;

    // 2) 运行级额度：原子比较"已结算 + 未结算预留 + 本次上界（Token 与金额）"，并占用。
    if (runBudget) {
      const check = await withRunLock(() => {
        const state = readRunState();
        if (state.corrupt) return { ok: false, corrupt: true, reason: state.reason };
        const committedTokens = state.settledTokens + pendingSum(state, 'tokens') + requestUpper;
        const committedCost = state.settledCostMicros + pendingSum(state, 'costMicros') + requestCostUpper;
        const capTokens = Number(runBudget.tokens);
        const capCost = Number(runBudget.costMicros);
        if (Number.isFinite(capTokens) && committedTokens > capTokens) {
          return { ok: false, kind: 'tokens', committed: committedTokens, cap: capTokens };
        }
        if (Number.isFinite(capCost) && capCost > 0 && committedCost > capCost) {
          return { ok: false, kind: 'cost', committed: committedCost, cap: capCost };
        }
        state.pending[runId] = { tokens: requestUpper, costMicros: requestCostUpper, at: clock(), kind };
        writeRunState(state);
        return { ok: true, committedTokens, committedCost };
      });
      if (!check.ok) {
        if (budget && typeof budget.release === 'function') {
          try { await budget.release({ runId }); } catch { /* 释放失败不影响拒绝 */ }
        }
        if (check.corrupt) {
          throw new BudgetBlockedError(`试跑账本无法读取（${check.reason}），拒绝付费调用`, {
            code: 'RUN_BUDGET_LEDGER_CORRUPT', runId, reason: check.reason
          });
        }
        const label = check.kind === 'cost' ? '金额' : 'Token';
        throw new BudgetBlockedError(
          `试跑${label}额度不足：已结算+已预留+本次上界 ${check.committed} > 上限 ${check.cap}`,
          { code: 'RUN_BUDGET_EXCEEDED', runId, kind: check.kind, committed: check.committed, cap: check.cap }
        );
      }
    }

    let outcome = null;
    let failure = null;
    try {
      outcome = await run();
    } catch (error) {
      failure = error;
    }

    const usage = outcome?.usage ?? null;
    const tokens = totalUsageTokens(usage);
    let settleResult = null;
    let settleFailed = false;
    if (budget) {
      try {
        if (tokens !== null) {
          settleResult = await budget.settle({ runId, usage });
          if (settleResult?.ok === false) settleFailed = true;
          else lastUsed.set(kind, tokens);
        } else {
          logger?.warn?.('[cognition] 模型调用未返回可信 usage，预留保持 pending 等待对账', { kind, runId });
        }
      } catch (error) {
        settleFailed = true;
        logger?.warn?.('[cognition] 预算结算失败，保留原预留等待对账', { error: error?.message, runId });
      }
    }
    await settleRun(runId, outcome, settleResult, settleFailed);

    if (failure) throw failure;
    return {
      result: outcome?.result ?? null,
      budget: budget
        ? { level: 'open', estimatedInputTokens, tokens, costMicros: settleResult?.cost?.micros ?? null, runId }
        : null
    };
  }

  return {
    wrap,
    peek,
    estimateFor,
    runBudgetSnapshot,
    /** 仅供测试与诊断读取，不参与业务判断。 */
    observed: () => new Map(lastUsed)
  };
}
