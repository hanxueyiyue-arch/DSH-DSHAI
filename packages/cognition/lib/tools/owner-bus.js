// 约定与偏好工具：让她自己增删改两份清单（2026-11-29）。
// 权限：写操作，但只影响她自己的判断依据（selfService），不对外界产生副作用。
//
// 设计要点：
//   1. add / update / remove 的返回里**都带当前完整清单**，她不用额外再调一次 list；
//   2. update 只改已有条目，新增必须走 add（语义分开，避免"它到底改没改"说不清）；
//   3. 每条都要求 evidence（原话或依据），方便以后回查"当初为什么写进去"。
export function registerOwnerTools(bus, getService) {
  if (!bus || typeof bus.registerTool !== 'function') return false;
  const service = () => getService();

  const kindArg = 'rules（和用户的约定）或 preferences（用户的偏好）';

  bus.registerTool('owner.list', {
    readOnly: true,
    selfService: true,
    cost: 'free',
    description: '看你现在记着的约定与偏好：和用户的约定、用户的偏好各有哪些（含 id、内容、加入时间、引用/依据、次数）。整理前先看这一份。',
    args: { kind: '可选：rules / preferences；不给就两个都列' },
    async invoke(args = {}) {
      return JSON.stringify(await service().ownerToolList(args));
    }
  });

  bus.registerTool('owner.add', {
    readOnly: false,
    selfService: true,
    cost: 'free',
    description: '新增一条约定或偏好。约定=用户明确要求、能检验你有没有做到的规则；偏好=用户的喜好与感受。必须带 evidence（用户原话或你观察到的依据）。返回里会带当前完整清单。',
    args: {
      kind: kindArg,
      text: '一句话写清楚（≤300 字）',
      evidence: '用户的原话引用，或你观察到这条偏好的依据'
    },
    async invoke(args = {}) {
      return JSON.stringify(await service().ownerToolAdd(args));
    }
  });

  bus.registerTool('owner.update', {
    readOnly: false,
    selfService: true,
    cost: 'free',
    description: '修改已有的一条约定或偏好（不改已有条目请用 owner.add）。要写清 note：为什么改。返回里会带当前完整清单。',
    args: {
      kind: kindArg,
      id: 'owner.list 返回的 id',
      text: '可选：新的表述（不给就只改 evidence/note）',
      evidence: '可选：新的原话/依据',
      note: '为什么改（≤200 字）'
    },
    async invoke(args = {}) {
      return JSON.stringify(await service().ownerToolUpdate(args));
    }
  });

  bus.registerTool('owner.remove', {
    readOnly: false,
    selfService: true,
    cost: 'free',
    description: '删掉一条不再适用的约定或偏好。要写清 reason：为什么删（过时/记错/用户要求删）。返回里会带当前完整清单。',
    args: {
      kind: kindArg,
      id: 'owner.list 返回的 id',
      reason: '为什么删（≤200 字）'
    },
    async invoke(args = {}) {
      return JSON.stringify(await service().ownerToolRemove(args));
    }
  });

  return true;
}
