// v0.3.18「看懂视频」新增能力的验证：全部纯函数 / mock，不联网、不跑真模型。
// 覆盖：声学侦察（无语音不转写）、ASR 幻觉证伪、镜头切点解析与取样、
//       视觉提示词按路线降级、时间码烧录、人工时长限额、自检里的预算字段。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'dsh-bili-watch-v2-'));
process.env.DSH_HOME = HOME;
const REAL_FFMPEG = process.env.DSHAI_FFMPEG || 'D:/AI-Data/DSHAI音频工具/bin/ffmpeg.exe';
const REAL_FFPROBE = process.env.DSHAI_FFPROBE || 'D:/AI-Data/DSHAI音频工具/bin/ffprobe.exe';

let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
};

// ---------- 1) 声学侦察 ----------
const { rmsFrames, analyzeRms, mergeRegions, speechVerdict, asrHallucination } = await import(
  '../packages/bilibili/lib/acoustic.js'
);

const sampleRate = 16000;
const silent = new Float32Array(sampleRate * 3);
const tone = new Float32Array(sampleRate * 3);
for (let i = 0; i < tone.length; i += 1) {
  const t = i / sampleRate;
  const inSpeech = t >= 0.5 && t < 1.5;
  tone[i] = inSpeech ? 0.3 * Math.sin(2 * Math.PI * 220 * t) : 0;
}

const silentAnalysis = analyzeRms(rmsFrames(silent, sampleRate));
check('1 纯静音判为无人声', silentAnalysis.detected === false, JSON.stringify(silentAnalysis));
check('1 纯静音 speechRatio 为 0', silentAnalysis.speechRatio === 0);
check('1 纯静音给出底噪 dB', Number.isFinite(silentAnalysis.rmsDb));

const toneAnalysis = analyzeRms(rmsFrames(tone, sampleRate));
check('1 有人声段被检出', toneAnalysis.detected === true, JSON.stringify(toneAnalysis));
check('1 语音占比在合理区间', toneAnalysis.speechRatio > 0.2 && toneAnalysis.speechRatio < 0.6, String(toneAnalysis.speechRatio));
check('1 语音区间从 0.5 秒附近开始', toneAnalysis.regions[0].from >= 0.4 && toneAnalysis.regions[0].from <= 0.7, JSON.stringify(toneAnalysis.regions[0]));
check('1 speechVerdict：静音→no-speech', speechVerdict(silentAnalysis) === 'no-speech');
check('1 speechVerdict：有声→speech', speechVerdict(toneAnalysis) === 'speech');
check('1 speechVerdict：少量语音→sparse', speechVerdict({ detected: true, speechRatio: 0.05 }) === 'sparse');

const merged = mergeRegions([{ from: 0, to: 30 }, { from: 30.05, to: 40 }, { from: 100, to: 101 }], { maxSegmentSec: 25 });
check('1 长段被切成 ≤25 秒', merged.every(row => row.to - row.from <= 25.0001), JSON.stringify(merged));
check('1 相邻小间隙不丢内容', merged.some(row => row.from === 0) && merged.some(row => row.to >= 40));

// ---------- 2) ASR 幻觉证伪 ----------
const dup = asrHallucination([
  { from: 0, to: 5, text: '请勿转载' },
  { from: 10, to: 15, text: '请勿转载' },
  { from: 20, to: 25, text: '请勿转载' },
]);
check('2 互不重叠的同文判为疑似幻觉', dup.verdict === 'suspect-duplicate', JSON.stringify(dup));
check('2 幻觉给出证据（重复文本）', dup.duplicates.length > 0 && dup.duplicates[0].text.includes('请勿转载'));
const diverse = asrHallucination([
  { from: 0, to: 5, text: '今天讲图灵' },
  { from: 6, to: 10, text: '他写了智能机器' },
  { from: 11, to: 15, text: '然后被同事嘲笑' },
]);
check('2 文本多样判为可信', diverse.verdict === 'ok', JSON.stringify(diverse));
check('2 可信时 uniqueRatio 接近 1', diverse.uniqueRatio === 1);
check('2 空结果不算幻觉', asrHallucination([]).verdict === 'no-content');

// ---------- 3) 镜头切点 ----------
const { parseSceneTimes, pickSceneTimes, uniformTimes, timecodeLabel } = await import(
  '../packages/bilibili/lib/scene.js'
);
const ffmpegLog = [
  '[Parsed_showinfo_1 @ 0x1] n:   1 pts:  18000 pts_time:1.8 pos: 1',
  '[Parsed_showinfo_1 @ 0x1] n:   2 pts:  45000 pts_time:4.5 pos: 2',
  '[Parsed_showinfo_1 @ 0x1] n:   3 pts:  99000 pts_time:9.9 pos: 3',
  'frame=  120 fps=0.0 q=-0.0 size=N/A time=00:00:12.00 bitrate=N/A speed=1x',
].join('\n');
const cuts = parseSceneTimes(ffmpegLog);
check('3 解析出 3 个切点', cuts.length === 3, JSON.stringify(cuts));
check('3 切点按时间排序', cuts[0].at === 1.8 && cuts[2].at === 9.9);
check('3 忽略非 showinfo 行', !cuts.some(row => row.at === 12));
const picked = pickSceneTimes(cuts, 0, 12, 2);
check('3 窗口内均匀挑 2 个切点', picked.length === 2 && picked.every(row => row.cut === true), JSON.stringify(picked));
const emptyWindow = pickSceneTimes(cuts, 100, 130, 3);
check('3 窗口内无切点时退回均匀采样', emptyWindow.length === 3 && emptyWindow.every(row => row.cut === false), JSON.stringify(emptyWindow));
check('3 uniformTimes 覆盖窗口两端', JSON.stringify(uniformTimes(10, 20, 2)) === '[10,20]');
check('3 时间码 mm:ss', timecodeLabel(65) === '01:05');
check('3 时间码 h:mm:ss', timecodeLabel(3665) === '1:01:05');

// ---------- 4) 视觉提示词按路线降级 ----------
const { createVision, LOW_RES_FRAME_PROMPT, DEFAULT_FRAME_PROMPT } = await import(
  '../packages/bilibili/lib/vision.js'
);
const imagePath = join(HOME, 'f.jpg');
writeFileSync(imagePath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
let sentBody = null;
globalThis.fetch = async (url, options) => {
  sentBody = JSON.parse(options.body);
  return new Response(JSON.stringify({ choices: [{ message: { content: '  画面是一间教室  ' } }] }), { status: 200 });
};
const vision = createVision({ mode: 'openai', baseUrl: 'http://127.0.0.1:1/v1', model: 'qwen25vl', timeoutMs: 5000 });
const lowDescribed = await vision.describe(imagePath, { at: 30, route: 'sprite', lowRes: true });
check('4 低清路线用低清提示词', sentBody.messages[0].content[0].text.includes('低清'), sentBody.messages[0].content[0].text.slice(0, 40));
check('4 低清提示词禁止转述文字', /不要转述/.test(LOW_RES_FRAME_PROMPT) && /不要转述/.test(sentBody.messages[0].content[0].text));
check('4 低清提示词带"文字看不清"兜底', /看不清/.test(LOW_RES_FRAME_PROMPT));
check('4 高清提示词也禁止猜字', /不要猜/.test(DEFAULT_FRAME_PROMPT));
check('4 描述结果去空白', lowDescribed === '画面是一间教室', lowDescribed);
await vision.describe(imagePath, { at: 90, route: 'video', lowRes: false });
check('4 高清路线用高清提示词', !/低清缩略图/.test(sentBody.messages[0].content[0].text));

// ---------- 5) 时间码烧录参数 ----------
const { stampFilter } = await import('../packages/bilibili/lib/media.js');
const filter = stampFilter(65, 640);
check('5 烧录参数含 drawtext', filter.includes('drawtext'));
check('5 烧录时间码转义冒号', /00\\:?1\\:?05|01\\:05/.test(filter), filter);
check('5 宽度按配置缩放', filter.includes('scale=640'));

// ---------- 6) 人工时长限额 + 自检预算 ----------
const { createBilibiliService } = await import('../packages/bilibili/lib/service.js');
const account = {
  requireContentAccess: async () => ({ ok: true }),
  hasContentAccess: () => true,
  loginStatus: () => ({ status: 'success', account: { mid: '1' } }),
  credentials: () => null,
};
const client = {
  view: async () => ({
    bvid: 'BV1KVynzcELW', cid: 1, durationSeconds: 3600, title: '一小时长片',
    owner: { name: 'UP' }, description: '', url: '', tname: '',
  }),
};
const service = createBilibiliService({
  client,
  account,
  allowLegacyOperations: true,
  allowLegacyAdmin: true,
  mediaConfig: {
    maxMediaSeconds: 1200, wallMs: 60000, frameMax: 2, frameWidth: 480,
    videoFrames: false, videoMaxBytes: 8 * 1024 * 1024,
  },
});
const refused = await service.watchVideo({ bvid: 'BV1KVynzcELW' });
check('6 超过人工限额直接拒绝', refused.available === false && refused.reason === 'MEDIA_TOO_LONG', JSON.stringify(refused).slice(0, 160));
check('6 拒绝时给出时长证据', /60:00/.test(String(refused.message ?? '')), String(refused.message));
const status = await service.mediaStatus();
check('6 自检暴露人工限额', status.limits?.maxMediaSeconds === 1200, JSON.stringify(status.limits));
check('6 自检暴露墙钟预算', status.limits?.wallMs === 60000);
check('6 自检暴露取帧路线配置', status.video?.enabled === false && status.video?.frameWidth === 480);
check('6 自检标注声学守卫', /acoustic-first/.test(String(status.speechGuard)));

// ---------- 7) 媒体缓存淘汰（参考 storyboard 的 pruneMedia）----------
const { mkdirSync, writeFileSync: writeFake, utimesSync, existsSync: existsFake, rmSync: rmFake } = await import('node:fs');
const { pruneMedia, scanCache, CACHE_DEFAULT_MAX_BYTES } = await import('../packages/bilibili/lib/cache-store.js');

const cacheRoot = join(HOME, 'cache-test');
const audioRoot = join(cacheRoot, 'audio');
const makeVideo = (root, bvid, mb, ageDays) => {
  const dir = join(root, bvid);
  mkdirSync(dir, { recursive: true });
  writeFake(join(dir, 'audio.wav'), Buffer.alloc(mb * 1024 * 1024, 1));
  if (ageDays > 0) {
    const at = new Date(Date.now() - ageDays * 24 * 3600 * 1000);
    utimesSync(dir, at, at);
    utimesSync(join(dir, 'audio.wav'), at, at);
  }
  return dir;
};

const oldA = makeVideo(audioRoot, 'BVold0000001', 2, 3);
const midB = makeVideo(audioRoot, 'BVmid0000001', 2, 2);
const newC = makeVideo(audioRoot, 'BVnew0000001', 1, 0);
const scanned = await scanCache([audioRoot]);
check('7 扫描缓存统计总字节', scanned.bytes === 5 * 1024 * 1024, JSON.stringify(scanned));

const prunedOnce = await pruneMedia({ dirs: [audioRoot], maxBytes: 3 * 1024 * 1024 });
check('7 超上限时删最久未用', !existsFake(oldA) && existsFake(midB), JSON.stringify(prunedOnce));
check('7 删到不超过上限（保留最新）', prunedOnce.keptBytes <= 3 * 1024 * 1024, String(prunedOnce.keptBytes));
check('7 最新目录永不删', existsFake(newC));

const excludeTarget = makeVideo(audioRoot, 'BVexclude001', 2, 5);
const prunedEx = await pruneMedia({ dirs: [audioRoot], maxBytes: 1, exclude: [excludeTarget] });
check('7 exclude 指定的目录永不删', existsFake(excludeTarget), JSON.stringify(prunedEx));

const expired = makeVideo(audioRoot, 'BVexpired001', 1, 30);
const prunedAge = await pruneMedia({ dirs: [audioRoot], maxBytes: CACHE_DEFAULT_MAX_BYTES, maxAgeMs: 14 * 24 * 3600 * 1000 });
check('7 超过保留天数的目录被清掉', !existsFake(expired), JSON.stringify(prunedAge));
check('7 未过期目录保留', existsFake(excludeTarget) || existsFake(newC));

// 只删自己根目录内的东西：外面放一个同名文件不能受影响
const outside = join(HOME, 'outside-keep.txt');
writeFake(outside, 'keep me');
await pruneMedia({ dirs: [audioRoot], maxBytes: 0 });
check('7 不越界删除根目录外的文件', existsFake(outside), outside);

const { createMedia } = await import('../packages/bilibili/lib/media.js');
const mediaForCache = createMedia({ cacheMaxBytes: 1024, cacheMaxAgeMs: 0 });
const fakeOld = join(mediaForCache.dirs.AUDIO_DIR, 'BVcache00001');
mkdirSync(fakeOld, { recursive: true });
writeFake(join(fakeOld, 'audio.m4s'), Buffer.alloc(2 * 1024 * 1024, 1));
const keepDir = join(mediaForCache.dirs.AUDIO_DIR, 'BVkeep000001');
mkdirSync(keepDir, { recursive: true });
writeFake(join(keepDir, 'audio.m4s'), Buffer.alloc(8 * 1024 * 1024, 1));
const prunedMedia = await mediaForCache.pruneCache({ bvid: 'BVkeep000001' });
check('7 media.pruneCache 保护当前 bvid', existsFake(keepDir), JSON.stringify(prunedMedia));
check('7 media.pruneCache 清掉了别的旧缓存', !existsFake(fakeOld), JSON.stringify(prunedMedia));
const stats = await mediaForCache.cacheStats();
check('7 cacheStats 暴露上限与磁盘余量', stats.maxBytes === 1024 && Number.isFinite(stats.freeBytes), JSON.stringify(stats).slice(0, 120));
check('7 pruneMedia 返回释放字节', prunedMedia.freedBytes >= 2 * 1024 * 1024, String(prunedMedia.freedBytes));
try { rmFake(cacheRoot, { recursive: true, force: true }); } catch { /* 忽略 */ }

// ---------- 8) 媒体下载 GET 重试（参考 humanism 1.7.1）----------
const { createBiliClient } = await import('../packages/bilibili/lib/client.js');
const mediaUrl = 'https://upos-sz-mirrorcoso1.bilivideo.com/a.m4s';
const okResponse = () => new Response('MEDIA-BYTES', { status: 200, headers: { 'content-type': 'audio/mp4' } });

let calls = 0;
const flaky = async () => {
  calls += 1;
  if (calls <= 2) throw new Error('ECONNRESET');
  return okResponse();
};
const flakyClient = createBiliClient({ fetchImpl: flaky, spacingMs: 0, mediaRetries: 3, mediaRetryBaseMs: 0 });
const dest1 = join(HOME, 'retry-net.m4s');
const got1 = await flakyClient.downloadMedia(mediaUrl, { destPath: dest1, maxBytes: 1024 * 1024 });
check('8 网络失败会重试到成功', calls === 3 && got1.attempts === 3, `calls=${calls} attempts=${got1.attempts}`);
check('8 重试后文件内容完整', readFileSync(dest1, 'utf8') === 'MEDIA-BYTES');

calls = 0;
const serverError = async () => {
  calls += 1;
  if (calls <= 2) return new Response('busy', { status: 503 });
  return okResponse();
};
const serverClient = createBiliClient({ fetchImpl: serverError, spacingMs: 0, mediaRetries: 3, mediaRetryBaseMs: 0 });
const got2 = await serverClient.downloadMedia(mediaUrl, { destPath: join(HOME, 'retry-500.m4s'), maxBytes: 1024 * 1024 });
check('8 5xx 视为可重试', calls === 3 && got2.attempts === 3, `calls=${calls}`);

calls = 0;
const notFound = async () => { calls += 1; return new Response('nope', { status: 404 }); };
const notFoundClient = createBiliClient({ fetchImpl: notFound, spacingMs: 0, mediaRetries: 3, mediaRetryBaseMs: 0 });
let notFoundError = null;
try {
  await notFoundClient.downloadMedia(mediaUrl, { destPath: join(HOME, 'retry-404.m4s'), maxBytes: 1024 * 1024 });
} catch (error) { notFoundError = error; }
check('8 404 不重试（一次就放弃）', calls === 1 && /HTTP 404/.test(String(notFoundError?.message)), `calls=${calls} err=${notFoundError?.message}`);

calls = 0;
const tooBig = async () => {
  calls += 1;
  return new Response('x', { status: 200, headers: { 'content-length': String(8 * 1024 * 1024) } });
};
const bigClient = createBiliClient({ fetchImpl: tooBig, spacingMs: 0, mediaRetries: 3, mediaRetryBaseMs: 0 });
let bigError = null;
try {
  await bigClient.downloadMedia(mediaUrl, { destPath: join(HOME, 'retry-big.m4s'), maxBytes: 1024 });
} catch (error) { bigError = error; }
check('8 超过大小上限不重试', calls === 1 && /大小限制/.test(String(bigError?.message)), `calls=${calls}`);

calls = 0;
const evil = async () => { calls += 1; return okResponse(); };
const evilClient = createBiliClient({ fetchImpl: evil, spacingMs: 0, mediaRetries: 3, mediaRetryBaseMs: 0 });
let hostError = null;
try {
  await evilClient.downloadMedia('https://evil.example.com/a.m4s', { destPath: join(HOME, 'evil.m4s') });
} catch (error) { hostError = error; }
check('8 非白名单域名不重试', calls === 0 && /CDN/.test(String(hostError?.message)), `calls=${calls}`);

const createBilibiliService2 = options => createBilibiliService({
  account,
  allowLegacyOperations: true,
  allowLegacyAdmin: true,
  ...options,
});

// ---------- 9) 字幕仲裁：覆盖率够用字幕、不够回退 ASR ----------
const { unionSeconds, subtitleWindowFromBody, readSubtitleWindow } = await import(
  '../packages/bilibili/lib/subtitle-window.js'
);
check('9 区间并集去重', unionSeconds([{ from: 0, to: 5 }, { from: 3, to: 8 }], 0, 10) === 8, String(unionSeconds([{ from: 0, to: 5 }, { from: 3, to: 8 }], 0, 10)));
check('9 窗口外区间被裁掉', unionSeconds([{ from: 0, to: 30 }], 10, 20) === 10);
const fullBody = { body: Array.from({ length: 30 }, (_x, i) => ({ from: i * 6, to: i * 6 + 6, content: `第${i}句` })) };
const fullWin = subtitleWindowFromBody(fullBody, { from: 0, to: 180 });
check('9 完整字幕覆盖率≈1', fullWin.coverage === 1, String(fullWin.coverage));
check('9 完整字幕切出 30 条', fullWin.items.length === 30);
const halfBody = { body: [{ from: 0, to: 30, content: '前半' }] };
const halfWin = subtitleWindowFromBody(halfBody, { from: 0, to: 180 });
check('9 半截字幕覆盖率≈0.17', Math.abs(halfWin.coverage - 0.167) < 0.01, String(halfWin.coverage));

// 9a：完整字幕 + 没有 ASR 模型 → watch 应该直接用字幕，且完全不碰 playurl
let playurlCalls = 0;
const subClient = {
  view: async () => ({ bvid: 'BV1KVynzcELW', cid: 42, durationSeconds: 600, title: '带字幕的视频', owner: { name: 'UP' } }),
  player: async () => ({ cid: 42, duration: 600, subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: 'https://example/sub.json', ai_status: 0 }] }),
  subtitleBody: async () => fullBody2(),
  playurl: async () => { playurlCalls += 1; throw new Error('不应调用 playurl'); },
};
function fullBody2() {
  return { body: Array.from({ length: 60 }, (_x, i) => ({ from: i * 6, to: i * 6 + 6, content: `第${i}段字幕` })) };
}
const svcSub = createBilibiliService2({ client: subClient, mediaConfig: { asrModelDir: join(HOME, 'no-asr-model'), workerPath: join(HOME, 'no-worker.mjs') } });
const subResult = await svcSub.watchVideo({ bvid: 'BV1KVynzcELW', from: 0, seconds: 120, mode: 'off' });
check('9 字幕够用时不下载音轨', playurlCalls === 0, `playurlCalls=${playurlCalls}`);
check('9 文本来源标为 subtitle', subResult.audio?.textSource === 'subtitle', JSON.stringify(subResult.audio?.textSource));
check('9 引擎标为官方字幕', subResult.audio?.engine === 'bilibili-official-subtitle');
check('9 字幕段落带绝对时间戳', subResult.audio?.segments?.[0]?.from === 0 && subResult.audio?.segments?.length > 0);
check('9 结果里带字幕覆盖率', Math.abs((subResult.audio?.subtitle?.coverage ?? 0) - 1) < 0.01);

// 9b：字幕只覆盖一小段 → 回退 ASR（没有模型，因此明确报 ASR_MODEL_MISSING）
const sparseClient = { ...subClient, subtitleBody: async () => ({ body: [{ from: 0, to: 8, content: '只有一小段' }] }) };
const svcSparse = createBilibiliService2({ client: sparseClient, mediaConfig: { asrModelDir: join(HOME, 'no-asr-model'), workerPath: join(HOME, 'no-worker.mjs') } });
const sparseResult = await svcSparse.watchVideo({ bvid: 'BV1KVynzcELW', from: 0, seconds: 120, mode: 'off' });
check('9 字幕不全时回退 ASR', sparseResult.audio?.textSource !== 'subtitle', JSON.stringify(sparseResult.audio?.textSource));
check('9 回退时说明不可用原因', String(sparseResult.audio?.reason ?? '').length > 0, String(sparseResult.audio?.reason));
check('9 回退时保留字幕覆盖率证据', Math.abs((sparseResult.audio?.subtitle?.coverage ?? 0) - 0.067) < 0.02, String(sparseResult.audio?.subtitle?.coverage));

// 9c：textSource='subtitle' 允许强制使用不完整字幕
const svcForce = createBilibiliService2({ client: sparseClient, mediaConfig: { asrModelDir: join(HOME, 'no-asr-model'), workerPath: join(HOME, 'no-worker.mjs') } });
const forced = await svcForce.watchVideo({ bvid: 'BV1KVynzcELW', from: 0, seconds: 120, mode: 'off', textSource: 'subtitle' });
check('9 强制字幕模式可用', forced.audio?.textSource === 'subtitle', JSON.stringify(forced.audio?.textSource));

// ---------- 10) 请求预算 ----------
let reqCalls = 0;
const budgetClient = {
  view: async () => { reqCalls += 1; return { bvid: 'BV1KVynzcELW', cid: 7, durationSeconds: 600, title: '无字幕视频', owner: { name: 'UP' } }; },
  player: async () => { reqCalls += 1; return { cid: 7, duration: 600, subtitles: [] }; },
  playurl: async () => { reqCalls += 1; return { audio: [{ url: 'https://upos-sz-mirrorcoso1.bilivideo.com/a.m4s', bandwidth: 65000 }], video: [] }; },
  downloadMedia: async () => { reqCalls += 1; throw new Error('模拟下载失败'); },
  videoshot: async () => { reqCalls += 1; return { images: [], times: [] }; },
  subtitleBody: async () => { reqCalls += 1; return { body: [] }; },
};
const svcBudget = createBilibiliService2({ client: budgetClient, mediaConfig: { ffmpegPath: REAL_FFMPEG, ffprobePath: REAL_FFPROBE, asrModelDir: join(HOME, 'no-asr-model'), workerPath: join(HOME, 'no-worker.mjs'), maxRequests: 3 } });
const budgetResult = await svcBudget.watchVideo({ bvid: 'BV1KVynzcELW', seconds: 60, mode: 'off' });
check('10 超请求预算时停止并报 BUDGET_REQUESTS', String(budgetResult.audio?.reason ?? '') === 'BUDGET_REQUESTS', String(budgetResult.audio?.reason));
check('10 预算结果里带请求数与上限', budgetResult.budget?.maxRequests === 3 && budgetResult.budget?.requests > 3, JSON.stringify(budgetResult.budget));

// ---------- 11) cacheDir 可换盘 ----------
const altCache = join(HOME, 'alt-cache');
const mediaAlt = createMedia({ cacheDir: altCache, cacheMaxBytes: 1024, cacheMaxAgeMs: 0 });
check('11 缓存目录跟随 cacheDir', mediaAlt.dirs.AUDIO_DIR.startsWith(altCache), mediaAlt.dirs.AUDIO_DIR);
const altOld = join(mediaAlt.dirs.VIDEO_DIR, 'BVold0000001');
mkdirSync(altOld, { recursive: true });
writeFake(join(altOld, 'video.m4s'), Buffer.alloc(2 * 1024 * 1024, 1));
const altNew = join(mediaAlt.dirs.VIDEO_DIR, 'BVnew0000001');
mkdirSync(altNew, { recursive: true });
writeFake(join(altNew, 'video.m4s'), Buffer.alloc(128 * 1024, 1));
const altPrune = await mediaAlt.pruneCache({ bvid: 'BVnew0000001' });
check('11 换盘后淘汰作用于新目录', !existsFake(altOld) && existsFake(altNew), JSON.stringify(altPrune));

// ---------- 12) ffmpeg 探测顺序 / 版本 / 缺失提示 ----------
const { resolveBinary, createMedia: createMediaForTools } = await import('../packages/bilibili/lib/media.js');
const realFfmpeg = REAL_FFMPEG;
const resolvedConfig = resolveBinary(realFfmpeg, 'ffmpeg', '');
check('12 配置路径优先', resolvedConfig.source === 'config' && resolvedConfig.path === realFfmpeg, JSON.stringify(resolvedConfig));

const vendorDir = join(HOME, 'vendor-ffmpeg');
mkdirSync(vendorDir, { recursive: true });
writeFake(join(vendorDir, 'ffmpeg.exe'), 'fake');
const resolvedVendor = resolveBinary('', 'ffmpeg', vendorDir);
check('12 没有配置时用 vendor', resolvedVendor.source === 'vendor' && resolvedVendor.path.endsWith('ffmpeg.exe'), JSON.stringify(resolvedVendor));

const resolvedPath = resolveBinary('', 'ffmpeg', join(HOME, 'no-vendor'));
check('12 都没有时回落 PATH', resolvedPath.source === 'path' && resolvedPath.path === 'ffmpeg', JSON.stringify(resolvedPath));

const resolvedMissing = resolveBinary('C:/nope/ffmpeg.exe', 'ffmpeg', '');
check('12 配置指向不存在的文件会标记', resolvedMissing.missing === true, JSON.stringify(resolvedMissing));

const mediaTools = createMediaForTools({ ffmpegPath: realFfmpeg, ffprobePath: REAL_FFPROBE });
const toolInfo = await mediaTools.toolInfo();
check('12 toolInfo 给出实际路径与来源', typeof toolInfo.ffmpeg.path === 'string' && ['config', 'vendor', 'path'].includes(toolInfo.ffmpeg.source), JSON.stringify(toolInfo.ffmpeg));
check('12 toolInfo 给出 ffmpeg 版本', /^\d+\.\d+/.test(String(toolInfo.ffmpeg.version ?? '')), String(toolInfo.ffmpeg.version));
check('12 toolInfo 带安装指引', /winget|ffmpegPath/.test(String(toolInfo.installHint ?? '')));

const svcNoFfmpeg = createBilibiliService2({
  client: { view: async () => ({ bvid: 'BV1KVynzcELW', cid: 1, durationSeconds: 100, title: 'x', owner: { name: 'UP' } }) },
  mediaConfig: { ffmpegPath: 'C:/nope/ffmpeg.exe', asrModelDir: join(HOME, 'no-asr'), workerPath: join(HOME, 'no-worker.mjs') },
});
const statusNoFfmpeg = await svcNoFfmpeg.mediaStatus();
check('12 缺 ffmpeg 时自检为 false 并给提示', statusNoFfmpeg.ffmpeg === false && /winget|ffmpegPath/.test(String(statusNoFfmpeg.installHint)), JSON.stringify({ ffmpeg: statusNoFfmpeg.ffmpeg, hint: statusNoFfmpeg.installHint }).slice(0, 160));

// ---------- 13) 音频特征 / 专名校正 / 分 P ----------
const { audioFeatures, zeroCrossRate, guessTexture } = await import('../packages/bilibili/lib/acoustic.js');
const { buildGlossary, applyGlossary } = await import('../packages/bilibili/lib/glossary.js');

const silenceFrames = new Float64Array(150).fill(0);
const toneFrames = new Float64Array(150).fill(0.2);
const fSilence = audioFeatures(silenceFrames);
const fTone = audioFeatures(toneFrames);
check('13 静音特征判 silent', fSilence.texture === 'silent' || guessTexture({ rmsDb: fSilence.rmsDb, speechRatio: 0, silenceRatio: fSilence.silenceRatio, zcr: 0 }) === 'silent');
check('13 响度/动态/静音比可算', Number.isFinite(fTone.rmsDb) && Number.isFinite(fTone.crestDb) && fTone.silenceRatio === 0, JSON.stringify(fTone));
const zcrSine = zeroCrossRate(Float32Array.from({ length: 1600 }, (_x, i) => Math.sin((2 * Math.PI * 440 * i) / 16000)));
check('13 过零率在合理区间', zcrSine > 0.02 && zcrSine < 0.2, String(zcrSine));
check('13 纯音判 music-or-ambience', guessTexture({ speechRatio: 0, rmsDb: -20, silenceRatio: 0, zcr: zcrSine }) === 'music-or-ambience');
check('13 有语音判 voice', guessTexture({ speechRatio: 0.6, rmsDb: -20, silenceRatio: 0.3, zcr: 0.05 }) === 'voice');

const rules = buildGlossary({ '巨神智能': '具身智能', '': 'x', '智能': '智能' });
check('13 映射过滤空/同值', rules.length === 1 && rules[0].from === '巨神智能', JSON.stringify(rules));
const glossed = applyGlossary([{ from: 0, to: 2, text: '这就是巨神智能' }], rules);
check('13 专名替换生效', glossed.segments[0].text === '这就是具身智能' && glossed.corrections[0].count === 1, JSON.stringify(glossed));
const noRules = applyGlossary([{ from: 0, to: 2, text: '原文' }], []);
check('13 无映射时原样返回', noRules.segments[0].text === '原文' && noRules.corrections.length === 0);

// 分 P：两页视频，每页字幕全覆盖
const pageBody = (prefix) => ({ body: [{ from: 0, to: 60, content: prefix + '内容' }] });
let currentPageBody = pageBody('P1');
const multiClient = {
  view: async () => ({
    bvid: 'BV1KVynzcELW', cid: 111, durationSeconds: 60, title: '两页视频', owner: { name: 'UP' },
    pageList: [
      { page: 1, cid: 111, part: '第一集', duration: 60 },
      { page: 2, cid: 222, part: '第二集', duration: 45 },
    ],
  }),
  player: async () => ({ cid: 111, duration: 60, subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: 'https://example/sub.json' }] }),
  subtitleBody: async () => currentPageBody,
  playurl: async () => { const e = new Error('no audio'); e.code = 'AUDIO_STREAM_MISSING'; throw e; },
};
const svcMulti = createBilibiliService2({ client: multiClient, mediaConfig: { asrModelDir: join(HOME, 'no-asr'), workerPath: join(HOME, 'no-worker.mjs') } });
const page1 = await svcMulti.watchVideo({ bvid: 'BV1KVynzcELW', page: 1, from: 0, seconds: 120, mode: 'off' });
check('13 分 P 结果带页码与总数', page1.page === 1 && page1.pageCount === 2, JSON.stringify({ page: page1.page, count: page1.pageCount }));
check('13 第一页读完给出下一 P', page1.nextPage && page1.nextPage.page === 2 && page1.nextPage.cid === 222, JSON.stringify(page1.nextPage));
check('13 hint 指向下一 P', /page=2/.test(String(page1.hint)), String(page1.hint));
const { readState: readStateForTest } = await import('../packages/bilibili/lib/storage.js');
const stMulti = await readStateForTest();
check('13 分 P 进度按 bvid#pN 存', Boolean(stMulti.media.progress['BV1KVynzcELW#p1']), JSON.stringify(Object.keys(stMulti.media.progress)));

currentPageBody = pageBody('P2');
const page2 = await svcMulti.watchVideo({ bvid: 'BV1KVynzcELW', page: 2, from: 0, seconds: 120, mode: 'off' });
check('13 第二页独立读到结尾', page2.page === 2 && page2.done === true && page2.nextPage === null, JSON.stringify({ page: page2.page, done: page2.done }));
check('13 第二页进度独立', Boolean(stMulti.media.progress['BV1KVynzcELW#p2']) || Boolean((await readStateForTest()).media.progress['BV1KVynzcELW#p2']));

// ---------- 14) 连看（binge）----------
const bingeBody = { body: [{ from: 0, to: 300, content: '连看字幕内容' }] };
const bingeClient = {
  view: async () => ({ bvid: 'BV1KVynzcELW', cid: 9, durationSeconds: 300, title: '连看视频', owner: { name: 'UP' } }),
  player: async () => ({ cid: 9, duration: 300, subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: 'https://example/sub.json' }] }),
  subtitleBody: async () => bingeBody,
  playurl: async () => { const e = new Error('no audio'); e.code = 'AUDIO_STREAM_MISSING'; throw e; },
};
const svcBinge = createBilibiliService2({ client: bingeClient, mediaConfig: { asrModelDir: join(HOME, 'no-asr'), workerPath: join(HOME, 'no-worker.mjs') } });
const binge = await svcBinge.watchVideo({ bvid: 'BV1KVynzcELW', from: 0, seconds: 60, mode: 'off', binge: true, maxWindows: 3 });
check('14 连看按 maxWindows 读多段', Array.isArray(binge.windows) && binge.windows.length === 3, JSON.stringify(binge.windows));
check('14 连看时间轴连续', binge.windows[0].from === 0 && binge.windows[1].from === 60 && binge.windows[2].from === 120, JSON.stringify(binge.windows.map(w => w.from)));
check('14 连看合并转写与 nextFrom', binge.audio?.segments?.length === 3 && binge.nextFrom === 180, JSON.stringify({ segs: binge.audio?.segments?.length, nextFrom: binge.nextFrom }));
check('14 连看结果带窗口计数', binge.budget?.windows === 3 && binge.audio?.route === 'binge');

const bingeOne = await svcBinge.watchVideo({ bvid: 'BV1KVynzcELW', from: 240, seconds: 120, mode: 'off', binge: true, maxWindows: 3 });
check('14 一次读完就停（不空转）', Array.isArray(bingeOne.windows) && bingeOne.windows.length === 1 && bingeOne.done === true, JSON.stringify(bingeOne.windows?.length));

const busyNormalizer = (await import('../packages/bus/lib/tools/bilibili-extra.js')).__normalizers;
const bingeView = busyNormalizer.watch(binge);
check('14 总线把连看写成「连看 N 段」', /连看 3 段/.test(bingeView.items[0].title), bingeView.items[0].title);
check('14 总线列出每段范围与来源', /0:00–1:00/.test(bingeView.items[0].excerpt) && /subtitle/.test(bingeView.items[0].excerpt), bingeView.items[0].excerpt.slice(0, 120));

// ---------- 15) 说话人分离 ----------
const { assignSpeakers, overlapSeconds } = await import('../packages/bilibili/lib/diarization.js');
check('15 区间重叠计算', overlapSeconds({ from: 5, to: 15 }, { from: 10, to: 20 }) === 5);
const assigned = assignSpeakers(
  [{ from: 0, to: 10, text: 'A' }, { from: 10, to: 20, text: 'B' }],
  [{ from: 0, to: 12, speaker: 0 }, { from: 12, to: 20, speaker: 1 }],
);
check('15 按最大重叠分配说话人', assigned.segments[0].speaker === 'S1' && assigned.segments[1].speaker === 'S2', JSON.stringify(assigned.segments));
check('15 统计每人时长与句数', assigned.speakers.length === 2 && assigned.speakers[0].id === 'S1' && assigned.speakers[0].sentences === 1, JSON.stringify(assigned.speakers));
const noDiar = assignSpeakers([{ from: 0, to: 5, text: 'x' }], []);
check('15 没有分离结果时不乱标', !noDiar.segments[0].speaker && noDiar.speakers.length === 0);

const statusDiar = await svcNoFfmpeg.mediaStatus();
check('15 自检报告分离模型可用性', statusDiar.asr && statusDiar.asr.diarization && typeof statusDiar.asr.diarization.available === 'boolean', JSON.stringify(statusDiar.asr?.diarization));

// ---------- 16) 清晰度（qn）与按画质缓存 ----------
const { qnForQuality } = await import('../packages/bilibili/lib/client.js');
check('16 清晰度映射', qnForQuality(360) === 16 && qnForQuality(480) === 32 && qnForQuality(720) === 64 && qnForQuality(1080) === 80, JSON.stringify([qnForQuality(360), qnForQuality(720), qnForQuality(1080)]));
check('16 auto 不带 qn', qnForQuality('auto') === null && qnForQuality(9999) === null);

const qualityRows = [
  { id: 16, height: 360, bandwidth: 90000, url: 'https://upos-sz-mirrorcoso1.bilivideo.com/v360.m4s' },
  { id: 32, height: 480, bandwidth: 200000, url: 'https://upos-sz-mirrorcoso1.bilivideo.com/v480.m4s' },
  { id: 64, height: 720, bandwidth: 900000, url: 'https://upos-sz-mirrorcoso1.bilivideo.com/v720.m4s' },
  { id: 80, height: 1080, bandwidth: 2000000, url: 'https://upos-sz-mirrorcoso1.bilivideo.com/v1080.m4s' },
];
const downloaded = [];
const qClient = {
  playurl: async bvid => ({ audio: [{ url: 'https://upos-sz-mirrorcoso1.bilivideo.com/a.m4s' }], video: qualityRows }),
  downloadMedia: async (url, opts) => { downloaded.push(url); writeFake(opts.destPath, 'x'); return { bytes: 1, attempts: 1 }; },
};
const qMedia = createMedia({ cacheDir: join(HOME, 'cache-q'), ffmpegPath: REAL_FFMPEG, ffprobePath: REAL_FFPROBE });
const q720 = await qMedia.ensureVideo({ client: qClient, bvid: 'BV1KVynzcELW', cid: 7, durationSeconds: 10, maxHeight: 720 });
check('16 请求 720 选 720p 流', q720.height === 720 && q720.requested === 720, JSON.stringify(q720));
check('16 缓存目录按画质分开', q720.path.includes('@720'), q720.path);
const q480 = await qMedia.ensureVideo({ client: qClient, bvid: 'BV1KVynzcELW', cid: 7, durationSeconds: 10, maxHeight: 480 });
check('16 请求 480 不会选 720p', q480.height === 480 && q480.path.includes('@480'), JSON.stringify({ h: q480.height, p: q480.path }));
check('16 下载流地址对应画质', downloaded.some(u => u.endsWith('v720.m4s')) && downloaded.some(u => u.endsWith('v480.m4s') || u.endsWith('v360.m4s')), JSON.stringify(downloaded));

const svcQ = createBilibiliService2({
  client: { ...qClient, view: async () => ({ bvid: 'BV1KVynzcELW', cid: 7, durationSeconds: 10, title: 'q', owner: { name: 'UP' } }), player: async () => ({ cid: 7, duration: 10, subtitles: [] }), videoshot: async () => ({ images: [], times: [] }) },
  mediaConfig: { ffmpegPath: REAL_FFMPEG, ffprobePath: REAL_FFPROBE, asrModelDir: join(HOME, 'no-asr'), workerPath: join(HOME, 'no-worker.mjs') },
});
const qOut = await svcQ.watchVideo({ bvid: 'BV1KVynzcELW', from: 0, seconds: 60, mode: 'video', quality: '720' });
check('16 结果带请求清晰度与实际高度', qOut.video?.quality === '720' && qOut.video?.height === 720, JSON.stringify(qOut.video));

// ---------- 收尾 ----------
try { rmSync(HOME, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exit(1);
