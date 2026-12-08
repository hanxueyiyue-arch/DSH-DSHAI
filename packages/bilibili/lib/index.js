import z from '@deepseek-ai/schemastery';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { createBiliClient } from './client.js';
import { createAccount } from './account.js';
import { createBilibiliService, BILIBILI_SERVICE, PUBLIC_METHODS } from './service.js';
import { bilibiliTools, stringOutput } from './tools.js';
import { registerBilibiliDashboard } from './dashboard.js';
import { createWebRetry } from './web-retry.js';
import { readState, updateState, POLICY_FILE, POLICY_META_FILE } from './storage.js';
import { createSocialRequest } from './social-request.js';
import { createRealSocialTransport } from './social-transport.js';
import { createCapabilityPolicy } from './capability-policy.js';
import { createOperations } from './operations.js';
import { createIntentVerifier } from './intent-verifier.js';
import { loadTestHooks, requireTestHook } from './test-hooks.js';
import { socialTransportMode } from './social-mode.js';
import { ASR_DIR } from './media.js';
import { createVlmServer } from './vlm-server.js';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = resolve(MODULE_DIR, '..');

export const name = 'dsh-dshai-bilibili';

// 只依赖 tools；brainmem / autonomy 通过 ctx.get() 可选读取，缺席即降级。
export const inject = ['tools'];

export const Config = z.object({
  fishName: z.string().default('').description('助手名字（由用户设定；留空则不显示），仅在观察结果中展示'),
  readHourly: z.number().default(300).description('B 站公开接口每小时读取上限（30-3000，按滚动小时）'),
  readDaily: z.number().default(2000).description('B 站公开接口每日读取上限（100-10000，按 UTC 计数日）'),
  // 用户私信通道默认开启读取与发送；可用 none / real-read 显式降级。
  socialTransport: z.string().default('none').description('私信通道：real-send（读取+发送）、real-read（只读）或 none（默认）'),
  // 登录即授权（指南 §0.8）：成功扫码且绑定严格一致时，自动签发 dm:owner read+send
  // 会话级 grant。置 false 恢复“必须手动 socialGrant”的旧行为。
  socialAutoGrant: z.boolean().default(false).description('扫码登录成功后自动签发用户私信会话授权（默认 false）'),
  ownerMid: z.string().default('').description('用户 B 站 mid；首次扫码登录后自动绑定并授权只读/回复（留空则需手动 socialBind）'),
  intentProvider: z.string().default('dsh-dshai-autonomy').description('Ed25519 意图公钥的可信提供者 fiber 名（隔离测试可覆盖）'),
  testHooks: z.string().default('').description('仅隔离测试装配使用；指向 CommonJS 测试钩子模块，生产必须为空'),

  // ---- 视频内容理解（v0.3.17）----
  // 本地转写：ffmpeg 转 16k wav + sherpa-onnx(SenseVoice int8) 子进程。
  ffmpegPath: z.string().default('').description('ffmpeg 可执行文件；默认走 PATH'),
  ffprobePath: z.string().default('').description('ffprobe 可执行文件；默认走 PATH'),
  asrModelDir: z.string().default('').description('语音识别模型目录（model.int8.onnx + tokens.txt）；留空用 <数据目录>/media/asr'),
  sherpaDir: z.string().default('').description('sherpa-onnx 运行库目录；留空用插件包 vendor/sherpa'),
  emotion2vecDir: z.string().default('').description('emotion2vec_base_finetuned 模型目录；留空用 D 盘默认路径'),
  nodePath: z.string().default('').description('ASR worker 的 node 可执行文件；留空用 PATH 里的 node（DSH 自带的 Electron node 会让 silero VAD 报 External buffers are not allowed）'),
  defaultQuality: z.number().default(720).description('quality=auto 时默认清晰度（360/480/720/1080）'),
  segmentMaxBytes: z.number().default(134217728).description('分段下载单块上限（默认 128MB）'),
  videoTotalMaxBytes: z.number().default(536870912).description('分段下载整片上限（默认 512MB）'),
  backgroundPrefetchBytes: z.number().default(134217728).description('超过该体积走真后台预取（默认 128MB），否则下完再返回'),
  frameMax: z.number().default(3).description('每次最多取几张关键帧（1-6）'),

  // 画面描述：任意 OpenAI 兼容的视觉接口；off 时只做转写，不编造画面。
  frameWidth: z.number().default(640).description('关键帧宽度（320-1280）：读字需要更宽，省流量可以更窄'),
  sceneThreshold: z.number().default(0.28).description('镜头切点阈值（0.1-0.6）：越小切得越多'),
  videoFrames: z.boolean().default(true).description('auto 模式下是否允许下载低码率视频流做镜头切点取帧'),
  videoMaxSeconds: z.number().default(900).description('auto 模式下允许走视频流取帧的最长时长（秒），超过就只用雪碧图'),
  videoMaxBytes: z.number().default(67108864).description('视频流下载上限（字节），超了自动回退雪碧图'),
  wallMs: z.number().default(120000).description('单次看视频的墙钟预算（毫秒）：超时按已拿到的部分返回'),
  cacheMaxBytes: z.number().default(2147483648).description('媒体缓存总量上限（字节），超了按最久未用淘汰；默认 2GB'),
  cacheMaxAgeDays: z.number().default(14).description('媒体缓存最长保留天数；默认 14 天'),
  cacheMinFreeMb: z.number().default(512).description('磁盘保留余量（MB）：下载视频流前要求剩余空间大于 估算×1.5 + 该值'),
  cacheDir: z.string().default('').description('媒体缓存目录（音频/视频/帧/临时文件）；留空用 <数据目录>/media，可指到别的盘'),
  maxRequests: z.number().default(12).description('单次观看最多允许的 B 站请求数（API+CDN），超过就停止并返回已拿到的部分'),
  diarize: z.boolean().default(false).description('默认是否做说话人分离（需 <asrModelDir>/diarization 下的模型；会多花几秒到十几秒）'),
  lyricsModel: z.string().default('medium').description('歌词转写用的 Whisper 模型：small / medium / large-v3'),
  lyricsDir: z.string().default('').description('Demucs+Whisper 环境目录（含 venv/ 与 models/）；留空则禁用歌词'),
  asrCorrections: z.dict(z.string()).default({}).description('专名校正映射，例如 { "巨神智能": "具身智能" }；只认用户给的可信配置'),
  subtitleCoverageFloor: z.number().default(0.85).description('字幕覆盖率阈值（0-1）：低于它就改用 ASR，避免把截断字幕当全文'),
  maxMediaSeconds: z.number().default(0).description('人工时长限额（秒）：0 表示不限；模型不能自己提高'),
  visionMode: z.string().default('off').description('视觉通道：off / openai / local（本地 llama.cpp server）'),
  visionBaseUrl: z.string().default('').description('openai 模式：接口根地址，例如 https://api.siliconflow.cn/v1'),
  visionApiKey: z.string().default('').description('openai 模式：API Key；也可用环境变量 DSHAI_VISION_API_KEY'),
  visionModel: z.string().default('').description('openai 模式：模型名，例如 Qwen/Qwen2.5-VL-7B-Instruct'),
  visionTimeoutMs: z.number().default(45000).description('单张关键帧描述的等待上限（毫秒）'),

  // local 模式：插件自己拉起 llama-server（llama.cpp 的 OpenAI 兼容服务）。
  visionLocalBinDir: z.string().default('').description('local 模式：含 llama-server.exe 的目录'),
  visionLocalModel: z.string().default('').description('local 模式：视觉主模型 .gguf 路径'),
  visionLocalMmproj: z.string().default('').description('local 模式：视觉投影 mmproj .gguf 路径'),
  visionLocalPort: z.number().default(18080).description('local 模式：llama-server 端口（默认 18080）'),
  visionLocalGpuLayers: z.number().default(99).description('local 模式：卸载到 GPU 的层数'),
});

export { PUBLIC_METHODS, BILIBILI_SERVICE };

export function apply(ctx, config = {}) {
  const fishName = String(config.fishName || '').slice(0, 50);
  const readHourly = Math.max(30, Math.min(3000, Number(config.readHourly) || 300));
  const readDaily = Math.max(100, Math.min(10000, Number(config.readDaily) || 2000));
  const ownerMidRaw = String(config.ownerMid || '').trim();
  if (ownerMidRaw && !/^[0-9]{5,20}$/.test(ownerMidRaw)) {
    throw new Error('ownerMid 必须是 5-20 位 B 站 mid');
  }
  const testHooks = loadTestHooks({
    configPath: config.testHooks,
    env: process.env.DSH_HOST_TEST_ASSEMBLY,
    requireModule: createRequire(import.meta.url),
  });
  const testMode = Boolean(testHooks);
  const client = testMode
    ? requireTestHook(testHooks, 'createClient')({ readHourly, readDaily })
    : createBiliClient({ readHourly, readDaily });
  if (!client) throw new Error('TEST_HOOKS_INCOMPLETE: createClient returned null');

  // account and social transport are built only after the client exists.
  const account = testMode
    ? requireTestHook(testHooks, 'createAccount')({ client, store: { readState, updateState } })
    : createAccount({ client, store: { readState, updateState } });
  if (!account) throw new Error('TEST_HOOKS_INCOMPLETE: createAccount returned null');
  ctx.effect(() => () => account.dispose());

  // 默认 real-send：真实读取与受控发送都开启；发送仍受 owner 绑定、每日上限、
  // 授权、Budget、幂等与结果确认约束。
  const mode = socialTransportMode(config.socialTransport);
  const socialTransport = !mode.enabled
    ? null
    : testMode
      ? requireTestHook(testHooks, 'createSocialTransport')({
        account,
        readEnabled: mode.readEnabled,
        sendEnabled: mode.sendEnabled,
      })
      : createRealSocialTransport({
        request: createSocialRequest({ account }),
        readEnabled: mode.readEnabled,
        sendEnabled: mode.sendEnabled,
      });
  if (testMode && mode.enabled && !socialTransport) {
    throw new Error('TEST_HOOKS_INCOMPLETE: createSocialTransport returned null');
  }

  // 阶段 1a：行为限制独立于登录会话持久化；文件缺失/损坏时由 Policy fail-closed。
  const policy = createCapabilityPolicy({ filePath: POLICY_FILE, metaPath: POLICY_META_FILE });
  const intents = createIntentVerifier({
    ctx,
    expectedProvider: config.intentProvider || 'dsh-dshai-autonomy',
  });
  const operations = createOperations({ policy, intents });
  if (!operations) throw new Error('Bilibili 生产装配必须创建统一 Operations');

  // 敏感管理能力的私有对象：只交给 dashboard 与服务内部，普通插件拿不到。
  const adminSession = Object.freeze({ id: randomUUID() });

  // ---- 视频内容理解（v0.3.17）装配 ----
  // 模型/缓存都在数据目录；运行库与 worker 在插件包内（随包发布，不改 profile）。
  const mediaConfig = {
    ffmpegPath: String(config.ffmpegPath || 'ffmpeg'),
    ffprobePath: String(config.ffprobePath || 'ffprobe'),
    workerPath: join(MODULE_DIR, 'asr-worker.mjs'),
    vendorFfmpegDir: join(PACKAGE_DIR, 'vendor', 'ffmpeg'),
    sherpaDir: String(config.sherpaDir || join(PACKAGE_DIR, 'vendor', 'sherpa')),
    nodePath: config.nodePath ? String(config.nodePath) : 'node',
    asrModelDir: String(config.asrModelDir || ASR_DIR),
    frameMax: Math.max(1, Math.min(6, Number(config.frameMax) || 3)),
    frameWidth: Math.max(320, Math.min(1280, Number(config.frameWidth) || 640)),
    defaultQuality: Math.max(360, Math.min(1080, Number(config.defaultQuality) || 720)),
    segmentMaxBytes: Math.max(16 * 1024 * 1024, Number(config.segmentMaxBytes) || 128 * 1024 * 1024),
    videoTotalMaxBytes: Math.max(64 * 1024 * 1024, Number(config.videoTotalMaxBytes) || 512 * 1024 * 1024),
    backgroundPrefetchBytes: Math.max(8 * 1024 * 1024, Number(config.backgroundPrefetchBytes) || 128 * 1024 * 1024),
    sceneThreshold: Math.max(0.1, Math.min(0.6, Number(config.sceneThreshold) || 0.28)),
    videoFrames: config.videoFrames !== false,
    videoMaxSeconds: Math.max(60, Number(config.videoMaxSeconds) || 900),
    videoMaxBytes: Math.max(4 * 1024 * 1024, Number(config.videoMaxBytes) || 64 * 1024 * 1024),
    wallMs: Math.max(30_000, Number(config.wallMs) || 120_000),
    maxMediaSeconds: Math.max(0, Number(config.maxMediaSeconds) || 0),
    diarize: config.diarize === true,
    lyricsDir: config.lyricsDir ? String(config.lyricsDir) : '',
    lyricsScript: join(MODULE_DIR, 'lyrics.py'),
    lyricsModel: String(config.lyricsModel || 'small'),
    evidenceScript: join(MODULE_DIR, 'audio_evidence.py'),
    whisperScript: join(MODULE_DIR, 'whisper_transcribe.py'),
    eventsScript: join(MODULE_DIR, 'audio_events.py'),
    stemsScript: join(MODULE_DIR, 'audio_stems.py'),
    emotionScript: join(MODULE_DIR, 'audio_emotion.py'),
    emotionModelDir: String(config.emotion2vecDir || 'D:/AI-Data/DSHAI音频工具/demucs-whisper/models/ms/models/iic--emotion2vec_base_finetuned/snapshots/master'),
    emotionServerScript: join(MODULE_DIR, 'emotion_server.py'),
    emotionPort: Math.max(1024, Number(config.emotionPort) || 18082),
    asrCorrections: config.asrCorrections && typeof config.asrCorrections === 'object' ? config.asrCorrections : {},
    cacheDir: config.cacheDir ? String(config.cacheDir) : undefined,
    maxRequests: Math.max(3, Number(config.maxRequests) || 12),
    subtitleCoverageFloor: Math.max(0, Math.min(1, Number(config.subtitleCoverageFloor) || 0.85)),
    cacheMaxBytes: Math.max(256 * 1024 * 1024, Number(config.cacheMaxBytes) || 2 * 1024 * 1024 * 1024),
    cacheMaxAgeMs: Math.max(3600_000, (Number(config.cacheMaxAgeDays) || 14) * 24 * 3600_000),
    cacheMinFreeBytes: Math.max(0, Number(config.cacheMinFreeMb) || 512) * 1024 * 1024,
  };
  const visionMode = ['off', 'openai', 'local'].includes(String(config.visionMode || ''))
    ? String(config.visionMode) : 'off';
  let vlm = null;
  let visionConfig = { mode: 'off' };
  if (visionMode === 'local') {
    vlm = createVlmServer({
      binDir: String(config.visionLocalBinDir || ''),
      modelPath: String(config.visionLocalModel || ''),
      mmprojPath: String(config.visionLocalMmproj || ''),
      port: Math.max(1024, Math.min(65535, Number(config.visionLocalPort) || 18080)),
      gpuLayers: Number(config.visionLocalGpuLayers) || 99,
      log: (...args) => console.warn('[dsh-DSHAI-bilibili][vlm]', ...args),
    });
    visionConfig = {
      mode: 'openai',
      baseUrl: vlm.base + '/v1',
      apiKey: '',
      model: String(config.visionModel || 'qwen2.5-vl'),
      timeoutMs: Number(config.visionTimeoutMs) || 45_000,
      ensure: () => vlm.ensure(),
    };
    ctx.effect(() => () => { try { vlm.stop(); } catch { /* 忽略 */ } }, 'dsh-DSHAI-bilibili: vlm server');
  } else if (visionMode === 'openai') {
    visionConfig = {
      mode: 'openai',
      baseUrl: String(config.visionBaseUrl || ''),
      apiKey: String(config.visionApiKey || process.env.DSHAI_VISION_API_KEY || ''),
      model: String(config.visionModel || ''),
      timeoutMs: Number(config.visionTimeoutMs) || 45_000,
    };
  }

  const service = createBilibiliService({
    client, fishName, readHourly, readDaily,
    getAutonomy: () => ctx.get('autonomy'),
    account,
    socialTransport,
    socialAutoGrant: config.socialAutoGrant === true,
    ownerMid: ownerMidRaw,
    operations,
    adminSession,
    mediaConfig,
    visionConfig,
    logger: (...args) => console.warn('[dsh-DSHAI-bilibili][media]', ...args),
  });

  // 形状守卫：公开面必须与 PUBLIC_METHODS 完全一致，防止偷传内部方法。
  for (const key of Object.keys(service)) {
    if (!['name', 'version', ...PUBLIC_METHODS].includes(key)) {
      throw new Error(`bilibili 服务接口出现未登记成员 ${key}；请先更新 PUBLIC_METHODS`);
    }
  }

  ctx.provide(BILIBILI_SERVICE, service);
  if (process.env.DSH_HOST_TEST_ASSEMBLY === '1') {
    ctx.provide('bilibili-admin-session', adminSession);
  }

  for (const item of bilibiliTools(service)) {
    // 默认 20 秒；"看视频"要下音轨+转写+抽帧，单独给 5 分钟。
    ctx.tools.register(defineTool({
      ...item,
      output: stringOutput,
      timeoutMs: Number(item.timeoutMs) > 0 ? Number(item.timeoutMs) : 20_000,
    }));
  }

  // 独立账号/许可面板：只依赖本插件服务。没有 webServer（headless）时静默跳过。
  ctx.effect(() => {
    const retry = createWebRetry({
      getWebServer: () => (typeof ctx.get === 'function' ? ctx.get('webServer') : undefined),
      register: () => registerBilibiliDashboard(ctx, { getService: () => service, adminSession }),
      log: error => console.warn('[dsh-dshai-bilibili] 设置页注册失败，稍后重试：' + (error?.message || error)),
    });
    retry.start();
    return () => retry.stop();
  }, 'dsh-dshai-bilibili: account dashboard');
}


