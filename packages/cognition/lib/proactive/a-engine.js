// A 主动引擎适配层：沿用 A 的 machine（状态机、在途、上限、休息），
// 把决策交给注入的 propose，把动作交给宿主的 execute。
import { createMachine } from './a-core/machine.mjs';
import { createState } from './a-core/state.mjs';

export function createAEngine({ state, now = () => Date.now(), propose, execute, onActivity } = {}) {
  const st = state ?? createState();
  const machine = createMachine({
    state: st,
    now,
    propose: async () => (typeof propose === 'function' ? (await propose(st)) ?? [] : []),
    execute,
    extraCandidates: () => [],
    onActivity
  });
  let disposed = false;
  return {
    state: st,
    get stateName() { return machine.state; },
    idle() {
      if (disposed) return null;
      return machine.dispatch({ type: 'idle.entered', external: true, id: `idle-${now()}-${st.revision}` });
    },
    receipt({ activityId, ok, result = {} } = {}) {
      if (disposed) return null;
      return machine.dispatch({
        type: 'receipt', activityId, external: false,
        id: `rcpt-${activityId}-${now()}`,
        result: { ok, ...result }
      });
    },
    boot() {
      if (disposed) return null;
      return machine.dispatch({ type: 'boot', id: 'boot', external: true });
    },
    dispose() { disposed = true; }
  };
}
