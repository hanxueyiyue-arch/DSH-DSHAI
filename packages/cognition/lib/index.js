// dsh-dshai-cognition 单入口（S2）。
// 目标：能开机、能收信、能查档案；不思考、不发信、不联网、不起定时器。

import { normalizeConfig } from './host/config.js';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { resolveStateRoot } from './host/root.js';
import { createCognitionService, COGNITION_SERVICE } from './api/service.js';
import { createBMemory } from './memory/b-memory/bridge.js';
import { createHostAProposer } from './proactive/model-proposer.js';
import { createHostAgentModel } from './decide/host-agent-model.js';
import { createHostExtractTurn } from './decide/host-extract.js';
import { createHostDistillTurn } from './decide/host-distill.js';
import { createHostReflectTurn } from './decide/host-reflect.js';
import { createBudgetGate } from './decide/budget-gate.js';
import { registerDiaryTools } from './tools/diary-bus.js';
import { registerAlarmTools } from './tools/alarm-bus.js';
import { registerOwnerTools } from './tools/owner-bus.js';
import { registerCatalogTools } from './tools/catalog-bus.js';
import { registerHistoryTools } from './tools/history-bus.js';

export const name = 'dsh-dshai-cognition';
export const version = '0.5.0';
export const COGNITION_SCHEMA = 1;

export { COGNITION_SERVICE };

export function apply(ctx, rawConfig = {}, deps = {}) {
  const config = normalizeConfig(rawConfig);
  const stateRoot = resolveStateRoot({ stateRoot: config.stateRoot, home: config.home });
  const modelConfig = config.cognition.model;
  // 预算闸门：宿主装了 budget 插件才生效；没有时整体透传，行为与之前一致。
  const budgetGate = createBudgetGate({
    getBudget: () => (typeof ctx.get === 'function' ? ctx.get('budget') : null),
    logger: console,
    runBudget: config.runBudget ?? null
  });
  let model = modelConfig.enabled ? deps.model : null;
  let extractTurn = typeof deps.extractTurn === 'function' ? deps.extractTurn : null;
  let distillTurn = typeof deps.distillTurn === 'function' ? deps.distillTurn : null;
  let reflectTurn = typeof deps.reflectTurn === 'function' ? deps.reflectTurn : null;
  let service = null;
  if (modelConfig.enabled && typeof model !== 'function') {
    if (typeof ctx.get !== 'function') {
      throw new Error(
        'dsh-dshai-cognition 配置错误：cognition.model.enabled=true 但没有提供模型适配器（apply 第三个参数 deps.model，或宿主 ctx.get("agents")）'
      );
    }
    model = createHostAgentModel({
    // 称呼配置：模型提示词里的默认称呼统一换成它。
    ownerLabelOf: () => service?.ownerLabel?.() ?? '用户',
      ctx,
      provider: modelConfig.provider,
      model: modelConfig.model,
      agentPreset: modelConfig.agentPreset,
      timeoutMs: modelConfig.timeoutMs,
      onCall: entry => {
        try { service?.recordModelCall?.(entry); } catch { /* 费用记录失败不影响主流程 */ }
      },
      budgetGate
    });
    if (!extractTurn) {
      extractTurn = createHostExtractTurn({
        ctx,
        provider: modelConfig.provider,
        model: modelConfig.model,
        timeoutMs: Math.max(modelConfig.timeoutMs, 120_000),
        budgetGate
      });
    }
    if (!distillTurn) {
      distillTurn = createHostDistillTurn({
        ctx,
        provider: modelConfig.provider,
        model: modelConfig.model,
        timeoutMs: Math.max(modelConfig.timeoutMs, 120_000),
        budgetGate
      });
    }
    if (!reflectTurn) {
      reflectTurn = createHostReflectTurn({
        ctx,
        provider: modelConfig.provider,
        model: modelConfig.model,
        timeoutMs: Math.max(modelConfig.timeoutMs, 120_000),
        budgetGate
      });
    }
    }
  const aConfig = config.aProactive;
  const bMemoryConfig = config.bMemory;
  const capabilityProvider = () => {
    try { return ctx.get?.('cognition-bus')?.capabilities?.(); }
    catch { return undefined; }
  };
  service = createCognitionService({
    stateRoot,
    timeZone: config.timeZone,
    identity: config.identity,
    capacity: config.memory.capacity,
    loop: config.cognition.loop === true,
    recallMode: config.recall.mode,
    recallRouter: config.recall.router === true,
    openMemoryBridge: ({ working }) => createBMemory({
      file: bMemoryConfig?.file ?? join(stateRoot, 'memory-b.sqlite'),
      workingFile: bMemoryConfig?.workingFile ?? (working ? join(stateRoot, 'working-b.sqlite') : null)
    }),
    startWithMemoryBridge: bMemoryConfig?.enabled === true,
    memoryMode: bMemoryConfig?.enabled && bMemoryConfig.sole ? 'b' : 'legacy',
    focusWriter: bMemoryConfig?.enabled && bMemoryConfig.focusWriter === 'b' ? 'b' : 'legacy',
    association: config.recall.association === true,
    personality: config.personality?.enabled === true,
    autoConsolidate: config.journal.autoConsolidate === true,
    model,
    modelTimeoutMs: modelConfig.timeoutMs,
    budgetGate,
    capabilityProvider,
    ...(extractTurn ? { extractTurn } : {}),
    ...(distillTurn ? { distillTurn } : {}),
    ...(reflectTurn ? { reflectTurn } : {}),
    ...(typeof deps.decide === 'function' ? { decide: deps.decide } : {}),
    ...(aConfig?.enabled === true && typeof deps.aPropose === 'function' ? { aPropose: deps.aPropose } : {}),
    ...(aConfig?.enabled === true && typeof deps.aPropose !== 'function' && typeof deps.aModel === 'function' ? { aModel: deps.aModel } : {}),
    ...(aConfig?.enabled === true && typeof deps.aPropose !== 'function' && typeof deps.aModel !== 'function' && typeof model === 'function' ? { aModel: createHostAProposer({ model, capabilityProvider }) } : {}),
    onIntent: (intent) => {
      const sink = ctx.get('cognition-intents');
      if (sink && typeof sink.submit === 'function') return sink.submit(intent);
      return null;
    }
  });

  ctx.provide(COGNITION_SERVICE, service);

  // 把日记 / 闹钟 / 工具目录注册进总线能力目录（她才能在对话里用它们）。
  const tryRegisterDiaryTools = () => {
    try {
      const bus = typeof ctx.get === 'function' ? ctx.get('cognition-bus') : null;
      if (!bus || typeof bus.registerTool !== 'function') return false;
      const diary = registerDiaryTools(bus, () => service);
      const alarm = registerAlarmTools(bus, () => service);
  const owner = registerOwnerTools(bus, () => service);
      const catalog = registerCatalogTools(bus, () => service);
      const history = registerHistoryTools(bus, () => service);
      return diary || alarm || catalog || history;
    } catch {
      return false;
    }
  };
  if (!tryRegisterDiaryTools()) {
    const timer = setTimeout(() => { tryRegisterDiaryTools(); }, 3000);
    if (typeof timer.unref === 'function') timer.unref();
  }

  return () => {
    service.dispose().catch(() => undefined);
  };
}
