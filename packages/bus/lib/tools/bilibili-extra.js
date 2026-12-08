// B 站只读能力的总线适配器（bilibili.*）
//
// 目的：认知内核只能调用总线注册表里的工具，而 B 站的 7 个能力原来只注册在
// 宿主 agent 的 ctx.tools 上（dshai_*），她一个都用不了。这里把其中
// 只读的 4 个接进总线（bili.browse 已存在，它就是 swim）：
//   bili.audience      读 BV 详情 + 评论样本
//   bili.discover   按关键词搜视频
//   bili.watch  读官方字幕
//   bili.audience   读弹幕统计 + 评论样本
//
// 说明：
//  - 起草评论/动态（draft_comment）与草稿列表（drafts）按决定暂不接入；
//  - 全部 readOnly，只读公开数据，不改登录态、不发消息；
//  - 返回结构对齐认知内核的 observation 提取：{ ok, tool, items:[{title,excerpt,tags}] }。

const CLIP = (text, limit) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
const NUM = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);

function videoItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = CLIP(raw.title ?? raw.name, 120);
  if (!title) return null;
  const excerpt = CLIP(raw.desc ?? raw.description ?? raw.excerpt ?? '', 160);
  const tags = [];
  if (typeof raw.tname === 'string' && raw.tname) tags.push(CLIP(raw.tname, 20));
  if (raw.bvid) tags.push(String(raw.bvid));
  return { title, excerpt, tags };
}

function commentItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = CLIP(raw.content ?? raw.text ?? raw.message, 160);
  if (!text) return null;
  return { title: '评论', excerpt: text, tags: ['评论'] };
}

function unwrap(result) {
  // bilibili 服务可能返回 { ok, result } 包装，也可能直接返回结果
  if (result && typeof result === 'object' && !Array.isArray(result) && result.result && typeof result.result === 'object') {
    return result.result;
  }
  return result;
}

function errorOf(error) {
  return {
    code: String(error?.code ?? 'bilibili-tool-failed').slice(0, 60),
    message: CLIP(error?.message ?? error, 160)
  };
}

function normalizeVideoResult(result) {
  const src = unwrap(result) ?? {};
  const items = [];
  const video = videoItem(src.video ?? src);
  if (video) items.push(video);
  const comments = Array.isArray(src.comments) ? src.comments : (Array.isArray(src.comments?.items) ? src.comments.items : []);
  for (const raw of comments.slice(0, 3)) {
    const item = commentItem(raw);
    if (item) items.push(item);
  }
  return { items, stats: src.video?.stats ?? src.stats ?? null };
}

function normalizeDiscoverResult(result) {
  const src = unwrap(result) ?? {};
  const rows = Array.isArray(src.items) ? src.items
    : (Array.isArray(src.candidates) ? src.candidates
      : (Array.isArray(src.videos) ? src.videos : []));
  return {
    // 搜索结果要能"直接接着看"：把 bvid 放进标题，摘要压短，
    // 这样认知内核的观察记忆/最近观察里能带着 id，下一轮可以直接调 bili.audience。
    items: rows.slice(0, 5).map(row => {
      const item = videoItem(row);
      if (!item) return null;
      const bvid = typeof row?.bvid === 'string' ? row.bvid.trim() : '';
      return {
        ...item,
        title: bvid ? `[${bvid}] ${item.title}` : item.title,
        excerpt: ''
      };
    }).filter(Boolean),
    filtered: Array.isArray(src.filtered) ? src.filtered.length : null
  };
}

const fmtClock = seconds => {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};

function normalizeSubtitlesResult(result) {
  const src = unwrap(result) ?? {};
  if (src.available === false) {
    return { items: [], available: false, reason: CLIP(src.reason ?? '', 80) };
  }
  const rows = Array.isArray(src.items)
    ? src.items.map(row => ({
        text: CLIP(row?.text ?? row?.content ?? '', 200),
        from: Number(row?.from) || 0,
        to: Number(row?.to) || 0
      })).filter(row => row.text)
    : (typeof src.text === 'string' ? [{ text: CLIP(src.text, 700), from: 0, to: 0 }] : []);
  if (rows.length === 0) return { items: [], available: false, reason: 'empty' };

  // 一次只带回一段：带时间范围，并在标题里写清"下一段从哪秒开始"。
  // 800 字窗口放不下时，她会用 from=<nextFrom> 自己接着读。
  const BUDGET = 700;
  const parts = [];
  let used = 0;
  let end = rows[0].from;
  for (const row of rows) {
    if (parts.length > 0 && used + row.text.length > BUDGET) break;
    parts.push(row.text);
    used += row.text.length + 1;
    end = row.to || row.from;
  }
  const nextFrom = Math.max(0, Math.ceil(end));
  const bvid = CLIP(src.bvid ?? '', 20);
  return {
    items: [{
      title: `字幕：${bvid}（本段到 ${fmtClock(end)}，续读用 from=${nextFrom}）`,
      excerpt: `[${fmtClock(rows[0].from)}–${fmtClock(end)}] ${parts.join(' ')}`.slice(0, 760),
      tags: ['字幕']
    }],
    available: true,
    truncated: parts.length < rows.length || src.truncated === true,
    nextFrom,
    lang: CLIP(src.lang ?? '', 20)
  };
}

// 视频内容（转写 + 关键帧）：一次只带回一段，标题里写清"续读用 from=秒"。
// v0.3.18 起如实标注：没人声 / 转写疑似幻觉 / 画面走的是镜头切点还是低清缩略图。
// 没读到内容时明确返回可用性，不假装看过。
function normalizeWatchResult(result) {
  const src = unwrap(result) ?? {};
  const stamp = seconds => {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  };
  if (src.ok === false || src.available === false) {
    return {
      items: [],
      available: false,
      reason: CLIP(src.reason ?? 'WATCH_UNAVAILABLE', 64),
      message: CLIP(src.message ?? src.hint ?? '', 160),
      nextFrom: null,
      done: false,
    };
  }
  const bvid = CLIP(src.bvid ?? '', 20);
  const audio = src.audio && typeof src.audio === 'object' ? src.audio : {};
  const frames = src.frames && typeof src.frames === 'object' ? src.frames : {};
  const verdict = CLIP(audio.verdict ?? 'unknown', 32);
  const textSource = CLIP(audio.textSource ?? '', 16);
  const subtitle = audio.subtitle && typeof audio.subtitle === 'object' ? audio.subtitle : null;
  const subtitleCoverage = subtitle ? Number(subtitle.coverage) || 0 : 0;
  const suspect = verdict === 'suspect-duplicate' || verdict === 'suspect-uniform';
  const noSpeech = verdict === 'no-speech';
  const transcript = CLIP(audio.text ?? '', 700);
  const frameRows = Array.isArray(frames.items) ? frames.items : [];
  const frameText = frameRows
    .map(row => `[${stamp(row?.at)}${row?.cut ? '·切点' : ''}] ${CLIP(row?.text ?? '', 120)}`)
    .filter(row => row.length > 9)
    .join(' ');
  const routeLabel = frames.route === 'video'
    ? `镜头切点 ${Number(frames.cuts) || 0} 个`
    : (frames.route === 'sprite' ? '低清缩略图' : '未取画面');
  const speech = audio.speech && typeof audio.speech === 'object' ? audio.speech : {};
  const features = audio.features && typeof audio.features === 'object' ? audio.features : null;
  const speakers = Array.isArray(audio.speakers) ? audio.speakers : [];
  const windows = Array.isArray(src.windows) ? src.windows : null;
  const summaryLine = src.summary && typeof src.summary === 'object' ? String(src.summary.line ?? '') : '';
  const summaries = Array.isArray(src.summaries) ? src.summaries : null;
  const pages = Array.isArray(src.pages) ? src.pages : null;
  const nextPage = src.nextPage && typeof src.nextPage === 'object' ? src.nextPage : null;
  const corrections = Array.isArray(audio.corrections) ? audio.corrections : [];
  const audioProfile = audio.profile && typeof audio.profile === 'object' ? audio.profile : null;
  const emotion = audio.emotion && typeof audio.emotion === 'object' ? audio.emotion : null;
  const stems = audio.stems && typeof audio.stems === 'object' ? audio.stems : null;
  const panns = audio.events && Array.isArray(audio.events.events) ? audio.events.events : null;
  const emotion2vec = audio.emotion2vec && typeof audio.emotion2vec === "object" ? audio.emotion2vec : null;
  const eventTags = audio.eventTags && typeof audio.eventTags === 'object' ? audio.eventTags : null;
  const kindZh = audioProfile ? ({ music: "音乐", speech: "语音", mixed: "语音+音乐" }[audioProfile.kind] || audioProfile.kind) : null;
  const emotionZh = emotion ? ({ NEUTRAL: "平静", HAPPY: "愉快", SAD: "悲伤", ANGRY: "生气" }[emotion.dominant] || emotion.dominant) : null;
  const pct = n => Math.round((Number(n) || 0) * 100);
  const reasons = [];
  if (noSpeech) {
    reasons.push(`声学侦察：语音占比 ${Math.round((Number(speech.speechRatio) || 0) * 100)}%，底噪 ${Math.round(Number(speech.rmsDb) || 0)}dB` +
      (features ? `，响度 ${Math.round(Number(features.rmsDb) || 0)}dB，静音 ${Math.round((Number(features.silenceRatio) || 0) * 100)}%，纹理 ${CLIP(features.texture ?? 'unknown', 20)}` : ''));
  }
  if (suspect) {
    const dup = Array.isArray(audio.duplicates) ? audio.duplicates[0] : null;
    reasons.push(dup
      ? `互不重叠的两段输出了相同文本「${CLIP(dup.text, 24)}」`
      : `不同文本占比 ${Number(audio.uniqueRatio) || 0}（${Number(audio.segments?.length) || 0} 段）`);
  }
  if (audio.reason) reasons.push(`音频不可用：${CLIP(audio.reason, 40)}`);
  const sourceNote = textSource === 'music'
    ? '来源：音乐视频（已跳过语音转写）'
    : textSource === 'subtitle'
    ? `来源：官方字幕（覆盖 ${Math.round(subtitleCoverage * 100)}%）`
    : (subtitle && subtitle.available && subtitleCoverage > 0
      ? `来源：本地转写（字幕只覆盖 ${Math.round(subtitleCoverage * 100)}%，已改用转写）`
      : (textSource === 'asr' ? '来源：本地转写' : ''));
  const excerpt = [
    transcript ? `转写：${transcript}` : '',
    summaryLine ? `摘要：${summaryLine}` : '',
    summaries && summaries.length ? `分段摘要：${summaries.map((row, i) => `${i + 1}) ${row.line}`).join('；')}` : '',
    pages && pages.length ? `分P摘要：${pages.map(row => `P${row.page}：${row.summary?.line ?? ""}`).join("；")}` : '',
    sourceNote,
    speakers.length > 0 ? `说话人：${speakers.map(s => `${s.name || s.id} ${Math.round(Number(s.seconds) || 0)}s${s.visual ? `（画面：${CLIP(s.visual, 40)}）` : ''}`).join(' / ')}` : '',
    windows && windows.length > 1
      ? `分段：${windows.map(w => `${stamp(w.from)}–${stamp(w.to)}` + (w.textSource ? `(${w.textSource}/${w.chars}字)` : '')).join('；')}`
      : '',
    corrections.length > 0 ? `已校正专名 ${corrections.reduce((n, r) => n + (Number(r.count) || 0), 0)} 处` : '',
    kindZh ? `声音：${kindZh}${audioProfile.bpm ? ` · ${audioProfile.bpm} BPM` : ""}${audioProfile.key && audioProfile.key.name ? ` · ${audioProfile.key.name}` : ""}` : '',
    stems ? `分离：人声 ${pct(stems.vocalsRatio)}% · 音乐 ${pct(stems.musicRatio)}% · 环境 ${pct(stems.ambienceRatio)}%` : '',
    emotionZh ? `情绪：${emotionZh}（${Object.entries(emotion.counts || {}).map(([k, v]) => `${k}×${v}`).join("、")}）` : '',
    eventTags && eventTags.dominant ? `音频事件：${eventTags.dominant}（${Object.entries(eventTags.counts || {}).map(([k, v]) => `${k}×${v}`).join("、")}）` : '',
    emotion2vec && emotion2vec.emotionZh ? `细粒度情绪：${emotion2vec.emotionZh}（${(emotion2vec.scores && emotion2vec.scores[emotion2vec.emotion]) ?? "?"}）` : '',
    panns && panns.length ? `环境声：${panns.slice(0, 5).map(e => `${e.label} ${e.prob}`).join("、")}` : '',
    reasons.join('；'),
    frameText ? `画面（${routeLabel}）：${frameText}` : '',
    !frameText && frames.reason ? `画面不可用：${CLIP(frames.reason, 40)}${frames.detail ? `（${CLIP(frames.detail, 80)}）` : ''}` : '',
    nextPage ? `下一 P：「${CLIP(nextPage.title, 40)}」（调用时传 page=${Number(nextPage.page) || 1}）` : '',
  ].filter(Boolean).join(' ').slice(0, 760);
  const range = `${stamp(src.from)}–${stamp(src.to)}`;
  const tail = src.done === true ? '已到结尾' : `续读 from=${Math.round(Number(src.nextFrom) || 0)}`;
  const head = speakers.length > 1
    ? `多人（${speakers.length} 人）`
    : (windows && windows.length > 1
      ? `连看 ${windows.length} 段`
    : (noSpeech
      ? '没有人声'
      : (suspect
        ? '转写疑似幻觉（未采信）'
        : (textSource === 'music' ? '音乐视频（跳过转写）' : (textSource === 'whisper' ? '转写（Whisper 精读）' : (textSource === 'subtitle' ? '官方字幕' : (transcript ? '有转写' : '没听到')))))));
  const title = CLIP(`听懂视频 ${bvid}：${range}（${head}；${tail}）`, 80);
  const tags = [];
  if (transcript) tags.push('转写');
  if (summaryLine) tags.push('摘要');
  if (pages && pages.length) tags.push('跨P');
  if (audioProfile && audioProfile.kind === 'music') tags.push('音乐');
  else if (audioProfile && audioProfile.kind === 'mixed') tags.push('语音+音乐');
  if (emotion && emotion.dominant) tags.push("情绪");
  if (stems) tags.push("分离");
  if (panns && panns.length) tags.push("环境声");
  if (emotion2vec) tags.push("细粒度情绪");
  if (frameText) tags.push('画面');
  if (noSpeech) tags.push('无语音');
  if (suspect) tags.push('转写存疑');
  return {
    items: excerpt
      ? [{ title, excerpt, tags }]
      : [{ title, excerpt: '这一段没有识别出可用内容（可能是纯音乐/极短片段）。', tags: ['空段'] }],
    available: Boolean(excerpt),
    nextFrom: Number.isFinite(Number(src.nextFrom)) ? Number(src.nextFrom) : null,
    done: src.done === true,
    from: Number(src.from) || 0,
    to: Number(src.to) || 0,
    route: frames.route ?? null,
    audioVerdict: verdict,
    textSource: textSource || null,
    speakers: speakers.length ? speakers : null,
    windows: windows ?? null,
    nextPage,
    subtitleCoverage: subtitle ? subtitleCoverage : null,
    noSpeech,
    textRisk: frames.textRisk ?? null,
  };
}

function normalizeAudienceResult(result) {  const src = unwrap(result) ?? {};
  const items = [];
  // bilibili 服务返回的是 danmaku（不是 stats）：total/sampled/topWords/peaks/samples
  const danmaku = (src.danmaku && typeof src.danmaku === 'object') ? src.danmaku : null;
  if (danmaku) {
    const total = NUM(danmaku.total, null);
    const sampled = NUM(danmaku.sampled, null);
    const tops = Array.isArray(danmaku.topWords)
      ? danmaku.topWords.map(row => CLIP(row?.text ?? row?.word ?? row, 12)).filter(Boolean).slice(0, 5)
      : [];
    if (total !== null || sampled !== null || tops.length > 0) {
      items.push({
        title: '弹幕统计',
        excerpt: `${total !== null ? `共 ${total} 条` : ''}${sampled !== null ? `，采样 ${sampled}` : ''}${tops.length ? `；高频：${tops.join('、')}` : ''}`.trim(),
        tags: ['弹幕']
      });
    }
    const samples = Array.isArray(danmaku.samples) ? danmaku.samples : [];
    for (const row of samples.slice(0, 3)) {
      const text = CLIP(row?.text ?? '', 120);
      if (text) items.push({ title: '弹幕', excerpt: text, tags: ['弹幕'] });
    }
  }
  const comments = Array.isArray(src.comments) ? src.comments : (Array.isArray(src.comments?.items) ? src.comments.items : []);
  for (const raw of comments.slice(0, 3)) {
    const text = CLIP(raw?.text ?? raw?.content ?? '', 160);
    if (text) items.push({ title: '评论', excerpt: text, tags: ['评论'] });
  }
  return { items };
}

function normalizeAudienceMerged(result) {
  const src = unwrap(result) ?? {};
  const base = normalizeAudienceResult(src);
  const items = [];
  const meta = src.meta ?? {};
  const video = videoItem(meta.video ?? meta);
  if (video) {
    const bvid = typeof meta?.bvid === 'string' ? meta.bvid : '';
    items.push({ ...video, title: bvid ? `[${bvid}] ${video.title}` : video.title });
  }
  return { items: [...items, ...(base.items || [])].slice(0, 8) };
}

function makeTool({ name, description, args, invoke, normalize }) {
  return {
    name,
    readOnly: true,
    cost: 'free',
    description,
    args,
    async invoke(input = {}) {
      try {
        const raw = await invoke(input);
        const normalized = normalize(raw);
        return { ok: true, tool: name, ...normalized };
      } catch (error) {
        return { ok: false, error: errorOf(error) };
      }
    }
  };
}

export function createBilibiliExtraTools({ getService } = {}) {
  const service = () => {
    const found = typeof getService === 'function' ? getService() : null;
    if (!found) throw new Error('bilibili 服务不可用');
    return found;
  };
  const actor = { kind: 'tool' };

  const tools = [
    makeTool({
      name: 'bili.discover',
      description: '发现 B 站视频：mode=hot 看热门（最多 5 条），mode=search 按关键词搜（最多 5 条，带挡下原因）；只读，不下载、不播放。',
      args: {
        mode: 'hot（默认）或 search',
        keyword: 'search 模式必填，最多 80 字',
        limit: '返回条数 1-5，默认 3',
        order: 'search 排序：totalrank（默认）/ click / pubdate'
      },
      invoke: async input => {
        const mode = input?.mode === 'search' ? 'search' : 'hot';
        const limit = Math.max(1, Math.min(5, NUM(input?.limit, 3)));
        if (mode === 'search') {
          return service().discover({
            keyword: String(input?.keyword ?? '').trim().slice(0, 80),
            limit,
            order: ['totalrank', 'click', 'pubdate'].includes(input?.order) ? input.order : 'totalrank',
            actor
          });
        }
        return service().swim({ count: limit, actor });
      },
      normalize: normalizeDiscoverResult
    }),
    makeTool({
      name: 'bili.audience',
      description: '看视频“是什么 + 观众在说什么”：元数据（标题/简介/UP/统计）+ 最多 5 条评论 + 弹幕统计与样本；只读。',
      args: {
        bvid: 'BV 号',
        cid: '分 P 的 cid；省略取视频首页',
        aid: 'av 号；省略取视频首页',
        commentLimit: '评论条数 1-5，默认 5',
        danmakuLimit: '最多解析弹幕条数 1-50000，默认 2000'
      },
      invoke: async input => {
        const bvid = String(input?.bvid ?? '').trim();
        const [meta, audience] = await Promise.all([
          service().readVideo({ bvid, actor }),
          service().readAudience({
            bvid,
            ...(input?.cid !== undefined ? { cid: NUM(input.cid, 0) } : {}),
            ...(input?.aid !== undefined ? { aid: NUM(input.aid, 0) } : {}),
            danmakuLimit: NUM(input?.danmakuLimit, 2000),
            commentLimit: Math.max(1, Math.min(5, NUM(input?.commentLimit, 5))),
            actor
          })
        ]);
        return {
          ...audience,
          meta,
          comments: audience?.comments ?? meta?.comments ?? []
        };
      },
      normalize: normalizeAudienceMerged
    }),
    makeTool({
      name: 'bili.watch',
      description: '真正看/听视频：字幕覆盖率够用字幕，否则本地转写；画面取帧描述；默认读 3 分钟，可续读。textOnly=true 时只读字幕全文（from/to/maxChars/full）。只读。',
      args: {
        bvid: 'BV 号',
        page: '第几 P，默认 1；上一 P 读完时按提示传 2/3…',
        from: '起始秒；省略时接着上次读到的位置',
        to: 'textOnly 时的字幕结束秒；省略到结尾',
        seconds: '本段读多久（秒），60-600，默认 180',
        textOnly: '只读字幕全文，不取画面/音频',
        full: 'textOnly 时返回全部字幕正文',
        maxChars: 'textOnly 正文字数上限 500-12000，默认 4000',
        cid: 'textOnly 的分 P cid；省略取首页',
        frames: '是否抽关键帧描述画面（默认 true）',
        autoNextPage: '自动跨 P：当前 P 读完继续下一 P（最多 3 个，默认关）',
        diarize: '做说话人分离（需配置模型）',
        asrEngine: 'sensevoice（默认）/ whisper',
        emotionModel: 'sensevoice（默认）/ emotion2vec',
        readText: '读字模式：1080p + 文字优先提示词',
        quality: 'auto / 360 / 480 / 720 / 1080'
      },
      invoke: input => {
        if (input?.textOnly === true || input?.textOnly === 'true') {
          return service().readSubtitles({
            bvid: String(input?.bvid ?? '').trim(),
            ...(input?.cid !== undefined ? { cid: NUM(input.cid, 0) } : {}),
            from: NUM(input?.from, 0),
            to: input?.to === undefined || input?.to === null || input?.to === '' ? null : NUM(input.to, null),
            maxChars: Math.max(500, Math.min(12000, NUM(input?.maxChars, 4000))),
            full: input?.full === true || input?.full === 'true',
            actor
          }).then(result => ({ ...result, __textOnly: true }));
        }
        return service().watchVideo({
          bvid: String(input?.bvid ?? '').trim(),
          page: Math.max(1, NUM(input?.page, 1)),
          ...(input?.from !== undefined && input?.from !== null && input?.from !== '' ? { from: NUM(input.from, 0) } : {}),
          seconds: NUM(input?.seconds, 180),
          frames: input?.frames !== false && input?.frames !== 'false',
          ...(input?.autoNextPage === true || input?.autoNextPage === 'true' ? { autoNextPage: true, maxPages: NUM(input?.maxPages, 3) } : {}),
          ...(input?.diarize === true || input?.diarize === 'true' ? { diarize: true } : {}),
          ...(input?.asrEngine === 'whisper' ? { asrEngine: 'whisper' } : {}),
          ...(input?.emotionModel === 'emotion2vec' ? { emotionModel: 'emotion2vec' } : {}),
          ...(input?.readText === true || input?.readText === 'true' ? { readText: true } : {}),
          ...(input?.quality ? { quality: input.quality } : {}),
          actor
        });
      },
      normalize: result => (result && typeof result === 'object' && result.__textOnly
        ? normalizeSubtitlesResult(result)
        : normalizeWatchResult(result))
    }),
    makeTool({
      name: 'bili.media_status',
      description: '自检「看视频」能力：ffmpeg、本地语音识别模型、视觉模型通道、缓存目录是否就绪；不联网。仅在取帧/转写失败时排障用。',
      args: {},
      invoke: () => service().mediaStatus(),
      normalize: raw => ({ summary: JSON.stringify(raw).slice(0, 600), raw })
    })  ];

  return tools;
}

// 供测试直接验证映射（不经过总线）
export const __normalizers = {
  video: normalizeVideoResult,
  discover: normalizeDiscoverResult,
  subtitles: normalizeSubtitlesResult,
  audience: normalizeAudienceResult,
  watch: normalizeWatchResult
};
