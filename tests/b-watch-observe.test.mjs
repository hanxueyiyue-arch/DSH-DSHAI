// 看视频 → B 记忆/进度 的接线回归：
//   1) 总线 tool-result 不带顶层 text，B 桥也要能落经历并把观察写进 B；
//   2) 模型输入的 recentObservations 要能读到 B 里的观察；
//   3) 没有活动时，第一条观看回执要自动开活动并写检查点。
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createBMemory } from '../packages/cognition/lib/memory/b-memory/bridge.js';
import { createCognitionService } from '../packages/cognition/lib/api/service.js';
import { createStore } from '../packages/cognition/lib/state/store.js';
import { recentObservationsOf } from '../packages/cognition/lib/decide/model-decide.js';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
};
const NOW = Date.UTC(2026, 11, 8, 7, 0, 0);

const dir = mkdtempSync(join(tmpdir(), 'dsh-b-watch-'));
const root = join(dir, 'state');
const bridge = createBMemory({
  file: join(dir, 'b.sqlite'),
  workingFile: join(dir, 'working.sqlite'),
  now: () => NOW
});
try {
  // 真实总线 tool-result 形状：没有 payload.text / payload.tool，正文在 result.items 里。
  const receipt = {
    id: 'bus-tool-1', type: 'tool-result', at: NOW, actor: { kind: 'tool' },
    payload: {
      correlationId: 'corr-1', ok: true, intentType: 'invoke',
      result: {
        ok: true, tool: 'bili.watch', from: 1100, to: 1160, nextFrom: 1160, done: false,
        items: [{
          title: '听懂视频 BV1is411y7NN：18:20–19:20',
          excerpt: '转写：叠层石往大气里排氧，三十度，一天十八小时。画面（镜头切点 12 个）：水下岩石特写……',
          tags: ['转写', '画面']
        }]
      }
    }
  };
  const recorded = bridge.record(receipt);
  check('tool-result 经历能落库（不是 empty-text）', recorded?.ok === true && recorded?.stored === true, JSON.stringify(recorded));
  const observed = bridge.observe({
    title: '听懂视频 BV1is411y7NN：18:20–19:20',
    text: receipt.payload.result.items[0].excerpt,
    eventId: receipt.id,
    at: NOW
  });
  check('观察能写进 B', observed?.ok === true && Boolean(observed?.memoryId), JSON.stringify(observed));
  const recent = bridge.recentObservations({ limit: 3 });
  check('B 能读出最近观察', recent.length === 1 && recent[0].kind === 'observation', JSON.stringify(recent));
  check('观察标题与正文没有互相覆盖', recent[0].title.startsWith('听懂视频') && recent[0].content.includes('叠层石'), JSON.stringify(recent[0]));
  const modelInput = recentObservationsOf(recent);
  check('模型能拿到 recentObservations', modelInput.length === 1 && modelInput[0].text.includes('叠层石'), JSON.stringify(modelInput));

  // 没有预先 focus 时，观看回执要自动建 B 工作记忆并写检查点。
  const store = createStore({ root, clock: () => NOW, lock: false });
  await store.appendExperience({
    id: 'ev-call-2', type: 'tool-call', at: NOW, channel: 'bili-dm', actor: { kind: 'system' },
    payload: { tool: 'bili.watch', correlationId: 'corr-2', target: 'BV1is411y7NN', args: { bvid: 'BV1is411y7NN', from: 1100 } }
  });
  const svc = createCognitionService({
    stateRoot: root, store, clock: () => NOW, timeZone: 'Asia/Shanghai',
    memoryBridge: bridge, memoryMode: 'b', focusWriter: 'b', loop: true,
    decide: async () => ({ intents: [], reason: 'stub' }),
    onIntent: async () => ({ ok: true })
  });
  await svc.onEvent({
    id: 'bus-tool-2', type: 'tool-result', at: NOW, channel: 'bili-dm', actor: { kind: 'tool' },
    payload: {
      correlationId: 'corr-2', ok: true, intentType: 'invoke',
      result: {
        ok: true, tool: 'bili.watch', from: 1100, to: 1160, nextFrom: 1160, done: false,
        items: [{ title: '听懂视频 BV1is411y7NN：18:20–19:20', excerpt: '转写：叠层石往大气里排氧' }]
      }
    }
  });
  await svc.idle();
  const focus = await svc.focusView();
  check('第一条观看回执自动开活动', Boolean(focus?.activityId), JSON.stringify(focus));
  check('检查点写进 B 工作记忆', focus?.checkpoint === '看到 19:20', JSON.stringify(focus?.checkpoint));
  check('活动记住了视频编号', focus?.videoId === 'BV1is411y7NN', JSON.stringify(focus?.videoId));
  await svc.dispose();
  store.close?.();
} finally {
  bridge.close();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exit(1);
