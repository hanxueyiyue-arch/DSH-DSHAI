export const stringOutput = {
  schema: { type: 'string' },
  render(_args, value) { return [{ type: 'text', text: String(value) }]; },
};

import { wrapToolErrors } from './tool-errors.js';

const present = value => JSON.stringify(value, null, 2);
const clamp = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
};

/** v0.4.0：合并后的五个工具（bili_*）。 */
export function bilibiliTools(service) {
  return [
    {
      name: 'bili_discover',
      description: '发现 B 站视频：mode=hot 看热门（最多 5 条元数据），mode=search 按关键词搜索（最多 5 条候选，带规则挡下原因）；只读，不下载、不播放。',
      parameters: {
        mode: { type: 'string', enum: ['hot', 'search'], description: 'hot（默认）看热门；search 按关键词搜' },
        keyword: { type: 'string', description: 'search 模式必填，最多 80 字' },
        limit: { type: 'integer', description: '返回条数 1-5，默认 3' },
        order: { type: 'string', description: 'search 排序：totalrank（默认）/ click / pubdate' },
      },
      async execute({ mode = 'hot', keyword, limit, order } = {}, exec) {
        const n = clamp(limit, 1, 5, 3);
        if (mode === 'search') {
          const q = String(keyword ?? '').trim().slice(0, 80);
          if (!q) throw new Error('search 模式需要 keyword');
          const result = await service.discover({ keyword: q, limit: n, order, signal: exec?.signal });
          return present({ mode: 'search', keyword: q, ...result });
        }
        const result = await service.swim({ count: n, signal: exec?.signal });
        return present({ mode: 'hot', ...result });
      },
    },
    {
      name: 'bili_audience',
      description: '看一个视频“是什么 + 观众在说什么”：公开元数据（标题/简介/UP/统计）+ 最多 5 条评论（正文完整）+ 弹幕统计与样本（不返回弹幕全量原文）。只读。',
      parameters: {
        bvid: { type: 'string', required: true, description: '例如 BV1... 格式的 12 位视频编号' },
        cid: { type: 'integer', description: '分 P 的 cid；省略时取视频首页' },
        aid: { type: 'integer', description: 'av 号；省略时取视频首页' },
        commentLimit: { type: 'integer', description: '评论条数 1-5，默认 5' },
        danmakuLimit: { type: 'integer', description: '最多解析弹幕条数 1-50000，默认 2000' },
      },
      async execute({ bvid, cid, aid, commentLimit, danmakuLimit } = {}, exec) {
        const id = String(bvid ?? '').trim();
        const meta = await service.readVideo({ bvid: id, signal: exec?.signal });
        const audience = await service.readAudience({
          bvid: id, cid, aid,
          danmakuLimit: clamp(danmakuLimit, 1, 50000, 2000),
          commentLimit: clamp(commentLimit, 1, 5, 5),
          signal: exec?.signal,
        });
        return present({
          meta,
          comments: audience?.comments ?? meta?.comments ?? [],
          danmaku: audience?.danmaku ?? null,
        });
      },
    },
    {
      name: 'bili_comment',
      description: 'B 站评论草稿（仅本地）：action=list 查看最近草稿；action=draft 新建评论/动态草稿。发布功能暂未开放，任何情况都不会发送。',
      parameters: {
        action: { type: 'string', enum: ['list', 'draft'], description: 'list 或 draft，默认 list' },
        kind: { type: 'string', description: 'draft 时：comment 或 dynamic' },
        targetBvid: { type: 'string', description: 'draft 评论时的目标 BV 号；动态可留空' },
        text: { type: 'string', description: 'draft 时的正文' },
        isTest: { type: 'boolean', description: '仅显式 true 会作为可清理的测试草稿' },
      },
      async execute({ action = 'list', kind, targetBvid, text, isTest } = {}) {
        if (action === 'draft') {
          const result = await service.draftComment({ kind: kind || 'comment', targetBvid, text, isTest });
          return present({ ...result, note: '仅本地草稿，未发布' });
        }
        return present(await service.listDrafts());
      },
    },
    {
      name: 'bili_watch',
      description: '真正“看/听”视频：字幕覆盖率够就用官方字幕，否则本地转写；画面按镜头切点取帧并描述；可做情绪/环境声/分离/说话人/多 P。'
        + '默认读 3 分钟（seconds 可调 60-600），同一个 bvid 再调用且不传 from 会接着上次读。'
        + 'textOnly=true 时只取字幕全文（from/to/maxChars/full 控制），不取画面/音频。只读。',
      timeoutMs: 900_000,
      parameters: {
        bvid: { type: 'string', required: true, description: '例如 BV1... 格式的 12 位视频编号' },
        page: { type: 'integer', description: '多 P 视频的页码（从 1 开始）；省略时从首页/上次进度继续' },
        from: { type: 'number', description: '起始秒；textOnly 时也用作字幕起点；省略时接着上次读到的位置' },
        to: { type: 'number', description: 'textOnly 时的字幕结束秒；省略表示到结尾' },
        seconds: { type: 'integer', description: '本段读多久（秒），60-600，默认 180' },
        textOnly: { type: 'boolean', description: '只读字幕全文（不取画面/音频），默认 false' },
        full: { type: 'boolean', description: 'textOnly 时返回全部字幕正文' },
        maxChars: { type: 'integer', description: 'textOnly 正文字数上限 500-12000，默认 4000' },
        cid: { type: 'integer', description: 'textOnly 时的分 P cid；省略取首页' },
        frames: { type: 'boolean', description: '是否取关键帧并描述画面（需要视觉模型），默认 true' },
        mode: { type: 'string', description: '取帧路线：auto（默认）/ video / sprite / off' },
        textSource: { type: 'string', description: '文本源：auto（默认）/ subtitle / asr' },
        binge: { type: 'boolean', description: '连看模式：一次调用连续读多段（默认 false）' },
        maxWindows: { type: 'integer', description: '连看最多读几段，1-6，默认 4' },
        diarize: { type: 'boolean', description: '做说话人分离（需配置模型）' },
        asrEngine: { type: 'string', enum: ['sensevoice', 'whisper'], description: 'sensevoice 快 / whisper 精读（慢）' },
        stems: { type: 'boolean', description: '四轨分离比例（Demucs 4-stem，慢）' },
        events: { type: 'boolean', description: '环境声事件（PANNs，需模型）' },
        segmented: { type: 'boolean', description: '长视频强制分段下载（5 分钟块 + manifest 续传）' },
        autoNextPage: { type: 'boolean', description: '自动跨 P：当前 P 读完继续下一 P（最多 3 个，默认关）' },
        maxPages: { type: 'integer', description: '自动跨 P 最多连几个 P（1-3，默认 3）' },
        readText: { type: 'boolean', description: '读字模式：1080p + 帧宽 1280 + 文字优先提示词' },
        emotionModel: { type: 'string', enum: ['sensevoice', 'emotion2vec'], description: '情绪模型：sensevoice 快（4 类）/ emotion2vec 细（8 类）' },
        profile: { type: 'boolean', description: '声音证据：librosa 测速度/调性/响度/结构（默认开）' },
        lyrics: { type: 'boolean', description: '音乐视频歌词：Demucs 分离人声 + Whisper 转写（慢）' },
        quality: { type: 'string', description: '画面清晰度：auto（默认 ≤480p）/ 360 / 480 / 720 / 1080' },
      },
      async execute({ bvid, page, from, to, seconds, textOnly, full, maxChars, cid, frames, mode, textSource, binge, maxWindows, diarize, quality, lyrics, profile, asrEngine, stems, events, emotionModel, readText, segmented, autoNextPage, maxPages } = {}, exec) {
        if (textOnly) {
          return present(await service.readSubtitles({
            bvid, cid, from, to,
            maxChars: clamp(maxChars, 500, 12000, 4000),
            full: full === true,
            signal: exec?.signal,
          }));
        }
        return present(await service.watchVideo({
          bvid, page, from, seconds, frames, mode, textSource, binge, maxWindows, diarize, quality,
          lyrics, profile, asrEngine, stems, events, emotionModel, readText, segmented,
          autoNextPage, maxPages, signal: exec?.signal,
        }));
      },
    },
    {
      name: 'bili_media_status',
      description: '自检“看视频”能力：ffmpeg、本地语音识别模型、视觉模型通道、缓存目录是否就绪；不联网。仅在取帧/转写失败时排障用。',
      parameters: {},
      async execute() {
        return present(await service.mediaStatus());
      },
    },
  ].map(tool => wrapToolErrors(tool));
}
