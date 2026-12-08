// queue.mjs — 常驻服务里的写队列（单写者）
//
// 为什么队列必须住在这里、不能住插件里：
//   plugins/her.mjs 会被热重载，模块级变量一 reload 就清空 → 队列里排队的事件全丢。
//   所以：插件只 `submit()`，队列与处理器都在**常驻进程**这一侧。
//
// 没有定时器：enqueue 只入队并返回 queued；drain 由宿主在本次事件处理末尾显式调用。
// 这与"不用 tick"一致——推进靠真实事件，不靠 setInterval。

export function createWriter({ store, now = () => Date.now() }) {
  const queue = [];
  let draining = false;
  const stats = { queued: 0, stored: 0, reused: 0, failed: 0, drains: 0 };

  const writer = {
    /** 插件唯一能做的事：递交一个事件。绝不在这里写库。 */
    enqueue(event) {
      const ticket = 'q_' + (queue.length + 1) + '_' + now();
      queue.push({ ticket, event, at: now() });
      stats.queued += 1;
      return { status: 'queued', ticket };
    },

    /** 宿主在本次事件末尾调用：把队列一次性消费掉 */
    drain() {
      if (draining) return { drained: 0, busy: true };
      draining = true;
      const out = [];
      try {
        stats.drains += 1;
        while (queue.length) {
          const item = queue.shift();
          try {
            const r = store.putExperience(item.event);
            if (r.stored) {
              stats.stored += 1;
              store.log('experience-stored', r.id, item.event.eventId);
            } else {
              stats.reused += 1;
              store.log('experience-replay-skip', r.id, item.event.eventId);
            }
            out.push({ ticket: item.ticket, status: r.stored ? 'stored' : 'reused', id: r.id });
          } catch (e) {
            stats.failed += 1;
            store.log('experience-failed', null, String(e?.message ?? e));
            out.push({ ticket: item.ticket, status: 'failed', error: String(e?.message ?? e) });
          }
        }
      } finally { draining = false; }
      return { drained: out.length, results: out };
    },

    pending() { return queue.length; },
    snapshot() { return { ...stats, pending: queue.length, draining }; },
  };
  return writer;
}
