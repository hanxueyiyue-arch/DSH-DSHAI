// history.query：让她能翻自己和你过去说过的话、做过的事。
//
// 语义（用户拍板的 B 方案）：
//   - 只给日期：那天全部，按时间间隔分组（先给全貌）
//   - 只给关键字：全时段由近到远
//   - 两个都给：当天全貌，命中的段落排前面
//
// 三种重查模式解决"把想要的排除掉了"：
//   reshow（默认）不排除，标 seenBefore
//   retry 排除已展示；候选不足 3 条时回补（宁可重复也不让她无话可说）
//   more  排除已展示、不回补，翻完就 exhausted
export function registerHistoryTools(bus, getService) {
  if (!bus || typeof bus.registerTool !== 'function') return false;

  bus.registerTool('history.query', {
    readOnly: true,
    selfService: true,
    cost: 'free',
    description: '翻自己过去的记录：用户说过什么、自己说过什么、做过什么。按日期查那天（先给全貌，按时间段分组），按关键字查（由近到远）。用户说"不对"时用 mode=retry 换方向，说"还有呢"时用 mode=more 往后翻。要核对原话时，把结果里的 ref 原样传回来（配 offset 继续往后读）。',
    args: {
      channel: '可选：bili-dm / qq；省略=全部通道',
      date: '可选：YYYY-MM-DD（北京时间）',
      keyword: '可选：关键字，最长 40 字',
      limit: '返回条数，默认 8，最多 12',
      mode: 'reshow（默认，不排除）| retry（换方向，排除已看过）| more（继续往后翻）',
      scope: 'chat（默认：对话）| action（做过的事）| all',
      ref: '可选：搜索结果里的 ref 原样传回，按引用读取逐字原文',
      offset: '可选：按引用读取时的字符串偏移，默认 0'
    },
    async invoke(args = {}) {
      const service = getService?.();
      if (!service || typeof service.historyQuery !== 'function') {
        return JSON.stringify({ ok: false, error: { code: 'history-unavailable', message: '记录暂时读不到' } });
      }
      try {
        const result = await service.historyQuery(args ?? {});
        return JSON.stringify(result);
      } catch (error) {
        return JSON.stringify({ ok: false, error: { code: 'history-query-failed', message: String(error?.message ?? error).slice(0, 200) } });
      }
    }
  });

  return true;
}
