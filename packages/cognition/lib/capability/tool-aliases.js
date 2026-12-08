// 工具名兼容：0.4.0 合并/改名后，旧记录、旧提示、用户白名单里可能仍是旧名。
// 这里只做“名字归一”，不改变权限或参数。
export const TOOL_ALIASES = Object.freeze({
  // 总线旧名
  'bilibili.browse': 'bili.browse',
  'bilibili.discover': 'bili.discover',
  'bilibili.video': 'bili.audience',
  'bilibili.audience': 'bili.audience',
  'bilibili.subtitles': 'bili.watch',
  'bilibili.watch': 'bili.watch',
  // 宿主旧名
  dshai_swim: 'bili_discover',
  dshai_discover: 'bili_discover',
  dshai_read_video: 'bili_audience',
  dshai_audience: 'bili_audience',
  dshai_subtitles: 'bili_watch',
  dshai_watch: 'bili_watch',
  dshai_media_status: 'bili_media_status',
  dshai_draft_comment: 'bili_comment',
  dshai_list_drafts: 'bili_comment'
});

export function canonicalToolName(name) {
  const key = String(name ?? '').trim();
  return TOOL_ALIASES[key] || key;
}

export function isLegacyToolName(name) {
  const key = String(name ?? '').trim();
  return Boolean(TOOL_ALIASES[key]);
}
