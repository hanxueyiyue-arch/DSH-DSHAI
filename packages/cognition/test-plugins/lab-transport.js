// 试跑用测试 transport（2026-12-01）
// 作用：接管总线发送，记录意图到文件并返回成功回执；不触达任何真实通道。
// 只在隔离试跑期加载，跑完从 profile 移除本插件条目。
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const name = 'lab-transport';

export function apply(ctx, config = {}) {
  const bus = typeof ctx?.get === 'function' ? ctx.get('cognition-bus') : null;
  if (!bus || typeof bus.setTransport !== 'function') {
    console.warn('[lab-transport] 没有找到 cognition-bus.setTransport，未接管发送');
    return;
  }
  const outFile = typeof config?.outFile === 'string' && config.outFile
    ? config.outFile
    : 'D:/AI-Data/dsh-data/dsh-dshai/cognition-lab-2026-12-02/lab-transport.jsonl';
  let seq = 0;
  try { mkdirSync(dirname(outFile), { recursive: true }); } catch { /* 目录已存在 */ }

  bus.setTransport(async intent => {
    seq += 1;
    const messageId = `lab-${seq}`;
    const record = {
      at: new Date().toISOString(),
      messageId,
      intentId: intent?.intentId ?? null,
      correlationId: intent?.correlationId ?? null,
      type: intent?.type ?? null,
      text: String(intent?.text ?? '').slice(0, 500),
      blocked: 'dry-run'
    };
    try { appendFileSync(outFile, `${JSON.stringify(record)}\n`, 'utf8'); } catch { /* 记录失败不影响回执 */ }
    if (intent?.type === 'send' && String(intent.text ?? '').trim() === '') {
      return { ok: false, error: { code: 'send-text-empty', message: '发送文本为空' } };
    }
    return { ok: true, messageId, dryRun: true };
  });
  console.log(`[lab-transport] 已接管发送，记录写入 ${outFile}`);
}
