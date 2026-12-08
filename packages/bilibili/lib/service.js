import { readState, updateState, testRecordList as listTestRecords, cleanTestRecord as cleanTest, quotaForToday } from './storage.js';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createMedia, ASR_DIR } from './media.js';
import { createVision } from './vision.js';
import { asrHallucination } from './acoustic.js';
import { readSubtitleWindow } from './subtitle-window.js';
import { applyGlossary, buildGlossary } from './glossary.js';
import { swim, readVideo as readVideoImpl } from './observation.js';
import { draftComment as draftCommentImpl, listDrafts as listDraftsImpl, lastObservation as lastObservationImpl } from './drafts.js';
import { FilterError, applyFilters, evaluateVideo, normalizeFilters, requireUser } from './filters.js';
import { policyFromFilters } from './policy.js';
import { rankCandidates } from './discover.js';
import { pickSubtitleTrack, normalizeSubtitleBody } from './subtitles.js';
import { parseDanmakuXml, danmakuStats } from './danmaku.js';
import { createSocialService } from './social.js';
import { normalizeMid } from './dm.js';
import { listCapabilities } from './capabilities.js';

export const BILIBILI_SERVICE = 'bilibili';

/**
 * 其他插件唯一可调用的业务方法集合。
 * 协调规则：observations / drafts / quota / filters 只有本插件可以写；BrainMem 与 Autonomy
 * 只能通过这里读摘要或请本插件写入，不得直接访问 state.json。
 * 账号相关方法（accessState 起）只暴露状态机与服务接口；审批必须由已认证用户通过宿主侧调用。
 */
export const PUBLIC_METHODS = Object.freeze([
  'summary', 'quota', 'lastObservation', 'capabilities',
  'swim', 'observePopular', 'readVideo',
  'discover', 'readSubtitles', 'readAudience', 'listUserVideos',
  'watchVideo', 'mediaStatus',
  'listDrafts', 'draftComment',
  'getFilters', 'setFilters', 'setFilterMode',
  'testRecordList', 'cleanTestRecord',
  'accessState', 'requestAccess', 'approveAccess', 'denyAccess', 'revokeAccess',
  'suppressRequests', 'resumeRequests',
  'loginStatus', 'startLogin', 'pollLogin', 'cancelLogin', 'logout',
  'socialStatus', 'socialBind', 'socialGrant', 'socialRevoke', 'socialSend', 'socialReceive', 'socialResolve', 'socialArchive',
  'policyStatus', 'initializePolicy', 'updatePolicy', 'recoverPolicy',
]);

export function createBilibiliService({
  client, fishName = '', readHourly = 300, readDaily = 2000,
  getAutonomy = () => undefined, account = null, socialTransport = null,
  socialAutoGrant = true, operations = null, allowLegacyOperations = false,
  adminSession = null, allowLegacyAdmin = false, ownerMid = '',
  mediaConfig = null, visionConfig = null, logger = null,
} = {}) {
  if (!client) throw new Error('createBilibiliService 需要 client');
  if (!operations && allowLegacyOperations !== true) {
    const error = new Error('生产 Bilibili 服务必须通过统一 Operations 执行边界启动');
    error.code = 'OPERATIONS_REQUIRED';
    throw error;
  }

  // 登出时中止本插件所有在途内容请求；之后的请求由“未登录/未授权”直接拒绝。
  let runController = new AbortController();
  // buvid3 补齐每个登录会话只尝试一次，失败后不重复打 finger/spi。
  let buvidAttempted = false;
  const withRunSignal = signal => (signal
    ? AbortSignal.any([signal, runController.signal])
    : runController.signal);

  const accountOf = () => {
    if (!account) throw new Error('Bilibili 账号功能未启用');
    return account;
  };

  // 读取需要登录的接口前取当前会话凭证；缺 buvid3 时只补一次，失败不伪造。
  async function contentCredentials(signal) {
    const current = accountOf();
    let credentials = typeof current.credentials === 'function' ? current.credentials() : null;
    if (!credentials) return null;
    if (!credentials.buvid3 && !buvidAttempted && typeof client.ensureBuvid === 'function') {
      buvidAttempted = true;
      const enriched = await client.ensureBuvid(credentials, signal);
      if (enriched?.buvid3) {
        if (typeof current.updateCredentials === 'function') {
          await current.updateCredentials({ buvid3: enriched.buvid3 });
        }
        credentials = enriched;
      }
    }
    return credentials;
  }

  // ---- 社交（私信）服务：grant 由用户签发并只存在服务端；不把 token 交给模型/日志。----
  let social = null;
  let socialReady = null;
  // 登录自动授权的会话状态：
  // - autoGrantedLoginId 记录已签发过授权的登录会话，重复 poll 不会重复签发；
  // - autoGrantSuppressed 是“本会话内被用户紧急撤销”的标记，只有重新扫码才会清除。
  let autoGrantedLoginId = null;
  let autoGrantSuppressed = false;
  // 会话级失败关闭：logout/socialRevoke 一旦开始，旧会话的社交发送立即停止，
  // 即使后面的异步清理抛错或挂起，也不能靠新签发 intent 继续使用旧 grant。
  let socialRevoked = false;

  // 只读 transport 的凭证入口：只有“当前会话仍成功 + 存在有效 read grant”时才返回，
  // 且返回值只在内存中使用，不写入日志、不落盘、不暴露给 Agent 或公开工具。
  const getCredentials = async () => {
    const live = accountOf().loginStatus();
    const liveStatus = live?.status ?? live?.login?.status ?? (live?.account?.mid ? 'success' : 'idle');
    if (liveStatus !== 'success') {
      throw new Error('SOCIAL_CREDENTIALS_UNAVAILABLE');
    }
    const instance = await ensureSocial();
    const grants = instance.listGrants();
    const hasRead = grants.some(grant => (grant.scopes || []).includes('dm:owner')
      && (grant.capabilities || []).includes('read'));
    if (!hasRead) throw new Error('SOCIAL_READ_GRANT_REQUIRED');
    const read = typeof accountOf().credentials === 'function' ? await accountOf().credentials() : null;
    if (!read) throw new Error('SOCIAL_CREDENTIALS_UNAVAILABLE');
    return { sessdata: read.sessdata, biliJct: read.biliJct, buvid3: read.buvid3 };
  };

  async function ensureSocial() {
    if (social) return social;
    if (!socialReady) {
      socialReady = (async () => {
        const state = await readState();
        // transport 既支持“现成对象”，也支持工厂注入 { getCredentials }；
        // 对象式注入不提供凭证入口，真实只读 adapter 必须走工厂形式。
        const transport = typeof socialTransport === 'function'
          ? socialTransport({ getCredentials })
          : socialTransport;
        const instance = createSocialService({
          transport,
          beforeSend: async snapshot => {
            // 发送前落盘 sending 意图；崩溃后 recover() 只会转 unknown，不会重发。
            await updateState(next => { next.dm = snapshot; });
          },
        });
        instance.load(state.dm);
        const recovered = instance.recover();
        if (recovered.recovered) {
          await updateState(next => { next.dm = instance.snapshot(); });
        }
        social = instance;
        return instance;
      })();
    }
    return socialReady;
  }

  // P1-B: 首次登录即可用。ownerMid 来自宿主配置（可信），登录成功后自动完成
  // “绑定用户 + 初始化内容策略”，之后由 autoGrantFromLogin 签发只读/回复权限。
  const configuredOwnerMid = normalizeMid(ownerMid);
  async function ensureContentPolicyReady() {
    if (!operations?.policy) return false;
    try {
      const current = await operations.policy.status();
      if (current?.initialized) return false;
      await operations.policy.initializePolicy({
        actor: { kind: 'user', authenticated: true, id: 'bilibili-admin' },
      });
      return true;
    } catch {
      return false;
    }
  }
  async function bootstrapOwnerBinding(result, { sessionId = null } = {}) {
    if (!configuredOwnerMid) return null;
    if (result?.status !== 'success') return null;
    const live = await accountOf().loginStatus();
    const liveId = live?.id ?? live?.login?.id ?? null;
    if (sessionId && liveId && liveId !== sessionId) return null;
    const self = normalizeMid(result.account?.mid);
    if (!self || self === configuredOwnerMid) return null;
    const instance = await ensureSocial();
    const status = instance.status();
    const boundOwner = normalizeMid(status.ownerMid);
    const boundSelf = normalizeMid(status.selfMid);
    if (boundOwner && boundOwner !== configuredOwnerMid) return 'owner-conflict';
    if (boundOwner === configuredOwnerMid && boundSelf === self) {
      await ensureContentPolicyReady();
      return 'already-bound';
    }
    if (boundSelf && boundSelf !== self) return 'self-mismatch';
    instance.bind({ ownerMid: configuredOwnerMid, selfMid: self });
    await persistSocial();
    await ensureContentPolicyReady();
    return 'bound';
  }
  async function persistSocial() {
    if (!social) return;
    const snapshot = social.snapshot();
    await updateState(next => { next.dm = snapshot; });
  }

  const adminTokenOf = (input = {}) => input?.adminSession ?? input?.actor?.adminSession ?? null;
  const requireAdmin = (input = {}) => {
    if (adminSession && input?.adminSession === adminSession) return;
    if (allowLegacyAdmin && input?.kind === 'user' && input?.authenticated === true) return;
    if (allowLegacyAdmin && input?.actor?.kind === 'user' && input?.actor?.authenticated === true) return;
    if (allowLegacyAdmin && !input?.kind && !input?.actor) return;
    const error = new Error('只有已认证用户取得可信管理会话后可以管理社交授权；普通插件不能自报用户身份');
    error.code = 'ADMIN_SESSION_REQUIRED';
    throw error;
  };
  const requireSocialUser = actor => requireAdmin(actor);

  const currentSelfMid = async () => {
    const acct = account ? await account.accessState() : null;
    const mid = normalizeMid(acct?.account?.mid);
    if (!mid) {
      const error = new Error('需要先扫码登录，才能绑定或使用社交授权');
      error.code = 'SOCIAL_LOGIN_REQUIRED';
      throw error;
    }
    return mid;
  };

  // 登录成功后的自动授权：复用同一套 grant 模型，但只走内部 mintFromLogin，
  // 不接受 actor（手动 socialGrant 仍要求已认证用户）。任何前置条件不满足都
  // 只返回 null，不推断、不修复绑定，也不让登录本身失败。
  async function autoGrantFromLogin(result, { sessionId = null } = {}) {
    if (socialAutoGrant !== true || autoGrantSuppressed) return null;
    if (result?.status !== 'success') return null;
    const live = await accountOf().loginStatus();
    const liveStatus = live?.status ?? live?.login?.status ?? (live?.account?.mid ? 'success' : 'idle');
    const liveId = live?.id ?? live?.login?.id ?? null;
    // 迟到/重复防护：结果必须属于当前有效会话，且当前仍是 success。
    if (liveStatus !== 'success') return null;
    if (sessionId && liveId && liveId !== sessionId) return null;
    if (result.id && liveId && liveId !== result.id) return null;
    const loginId = result.id ?? liveId ?? null;
    if (loginId && autoGrantedLoginId === loginId) return null;
    const resultMid = normalizeMid(result.account?.mid);
    const liveMid = normalizeMid(live.account?.mid);
    if (!resultMid || !liveMid || resultMid !== liveMid) return null;
    const self = resultMid;
    const instance = await ensureSocial();
    const status = instance.status();
    const owner = normalizeMid(status.ownerMid);
    const bound = normalizeMid(status.selfMid);
    // 严格前置：用户已绑定、助手账号已绑定、绑定与本次登录一致、两者不相同。
    if (!owner || !bound || bound !== self || owner === self) return null;
    // 最终同步校验：在 issueGrant 之前同步读取本进程内的权威登录状态，
    // 中间不允许有 await。这样即使 ensureSocial 期间发生了重新登录/登出，
    // 也不可能把旧会话的结果签到新会话上。
    const expectId = loginId ?? null;
    const expectMid = self;
    const validate = ({ selfMid }) => {
      if (socialAutoGrant !== true || autoGrantSuppressed) return false;
      const live = accountOf().loginStatus();
      if (!live || typeof live.then === 'function') return false; // 只接受同步状态
      const liveStatus = live?.status ?? live?.login?.status ?? (live?.account?.mid ? 'success' : 'idle');
      if (liveStatus !== 'success') return false;
      const liveId = live?.id ?? live?.login?.id ?? null;
      if (expectId && liveId && liveId !== expectId) return false;
      const liveMid = normalizeMid(live?.account?.mid);
      if (!liveMid || liveMid !== expectMid) return false;
      const nowStatus = instance.status();
      if (normalizeMid(nowStatus.selfMid) !== selfMid) return false;
      if (normalizeMid(nowStatus.ownerMid) !== owner) return false;
      if (nowStatus.grants && nowStatus.grants.length > 0) return false; // 不得重复签发
      return true;
    };
    try {
      const issued = instance.mintFromLogin({
        selfMid: self, ownerMid: owner, validate, dailySendMax: 0,
      });
      await persistSocial();
      if (loginId) autoGrantedLoginId = loginId;
      return issued.grant;
    } catch {
      return null;
    }
  }

  const socialStatusOf = instance => {
    const grants = instance.listGrants();
    const status = instance.status();
    const liveLogin = account?.loginStatus?.();
    const loggedInMid = normalizeMid(liveLogin?.account?.mid);
    const sessionId = liveLogin?.login?.id ?? liveLogin?.id ?? null;
    const boundSelfMid = normalizeMid(status.selfMid);
    // 绑定仍指向旧账号时 fail-closed：页面提示重新绑定，且不允许直接签发 grant。
    const bindingValid = !status.ownerMid || (Boolean(loggedInMid)
      && (!boundSelfMid || boundSelfMid === loggedInMid));
    const info = instance.transportInfo
      ? instance.transportInfo()
      : { kind: 'unavailable', enabled: false, readEnabled: false, sendEnabled: false };
    const realRead = info.kind === 'real' && info.readEnabled === true;
    const realSend = info.kind === 'real' && info.sendEnabled === true;
    return {
      ...status,
      // 登录态以当前账号为准，避免换号/重启后继续显示上一账号的 selfMid。
      selfMid: loggedInMid || status.selfMid,
      sessionId: sessionId ? String(sessionId) : null,
      boundSelfMid: status.selfMid,
      bindingValid,
      grants,
      revoked: socialRevoked,
      active: !socialRevoked && grants.length === 1,
      // 自动授权只读状态：页面据此提示“已随登录授予/仅提示绑定/已紧急撤销”，
      // 不暴露 token，也不作为是否允许发送的依据（发送仍走 authorize）。
      autoGrant: {
        enabled: socialAutoGrant === true,
        suppressed: autoGrantSuppressed,
        grantedLoginId: autoGrantedLoginId,
        source: grants[0]?.source ?? null,
      },
      // fake 只用于隔离测试；real 读、写独立报告，避免“读取可用”被误读成“发送可用”。
      transport: info.kind,
      realTransportAvailable: info.kind === 'real' && (realRead || realSend),
      realReadAvailable: realRead,
      realSendAvailable: realSend,
      notice: info.kind === 'unavailable'
        ? '真实私信通道尚未接入：当前版本不会发送任何 B 站私信，授权仅保存设置，发送入口会拒绝。'
        : info.kind === 'fake'
          ? '隔离模拟通道：不会发送或接收真实 B 站私信。'
          : realRead && realSend
            ? null
            : realRead
              ? '真实私信读取已启用，发送保持关闭：当前不会发送任何 B 站私信。'
              : realSend
                ? '真实私信发送已启用，读取保持关闭。'
                : '真实私信通道尚未启用：授权仅保存设置，发送入口会拒绝。',
    };
  };

  const requireSocialTransport = (instance, operation) => {
    const info = instance.transportInfo
      ? instance.transportInfo()
      : { kind: 'unavailable', readEnabled: false, sendEnabled: false };
    if (info.kind === 'unavailable') {
      const error = new Error('真实私信通道尚未接入，拒绝收发');
      error.code = 'SOCIAL_TRANSPORT_UNAVAILABLE';
      throw error;
    }
    if (info.kind !== 'real') return;
    if (!info.readEnabled && !info.sendEnabled) {
      const error = new Error('真实私信通道尚未启用，拒绝收发');
      error.code = 'SOCIAL_TRANSPORT_DISABLED';
      throw error;
    }
    if (operation === 'send' && !info.sendEnabled) {
      const error = new Error('真实私信发送未启用，拒绝发送');
      error.code = 'SOCIAL_SEND_DISABLED';
      throw error;
    }
    if (operation === 'read' && !info.readEnabled) {
      const error = new Error('真实私信读取未启用，拒绝读取');
      error.code = 'SOCIAL_READ_DISABLED';
      throw error;
    }
  };

  // Fail-closed content gate: a missing or malformed account service must never
  // turn a network read into an unauthenticated request.
  const requireContent = async (reason) => {
    if (!account || typeof account.requireContentAccess !== 'function') {
      const error = new Error('Bilibili 账号服务不可用，拒绝发起内容网络请求');
      error.code = 'ACCESS_UNAVAILABLE';
      throw error;
    }
    const granted = await account.requireContentAccess(reason);
    if (typeof account.hasContentAccess === 'function' && !account.hasContentAccess()) {
      const error = new Error('Bilibili 内容许可状态未知，拒绝发起内容网络请求');
      error.code = 'ACCESS_UNAVAILABLE';
      throw error;
    }
    return granted;
  };

  // 阶段 1a：统一执行边界。operations 不存在时保留旧路径，便于现有调用方与测试平滑迁移。
  const toCaller = actor => {
    if (actor?.kind === 'autonomy') return { kind: 'autonomy', trusted: false };
    if (actor?.kind === 'owner-chat' && actor.trusted === true) {
      return { kind: 'owner-chat', trusted: true, id: actor.id ?? null };
    }
    // 兼容旧 service 调用约定：已认证 user 等价于可信用户聊天。
    if (actor?.kind === 'user' && actor.authenticated === true) {
      return { kind: 'owner-chat', trusted: true, id: actor.id ?? actor.mid ?? null };
    }
    return { kind: 'untrusted', trusted: false };
  };

  const loginSnapshot = () => {
    const live = account?.loginStatus?.();
    if (!live || typeof live.then === 'function') {
      return { loggedIn: false, status: 'unknown', mid: null, account: null };
    }
    const status = live?.status ?? live?.login?.status ?? (live?.account?.mid ? 'success' : 'idle');
    const mid = normalizeMid(live?.account?.mid);
    const sessionId = live?.login?.id ?? live?.id ?? null;
    return {
      loggedIn: status === 'success' && Boolean(mid),
      status,
      mid: mid || null,
      sessionId: sessionId ? String(sessionId) : null,
      account: live?.account ?? null,
    };
  };

  const readContext = caller => {
    const live = loginSnapshot();
    return { loggedIn: live.loggedIn, selfMid: live.mid, caller };
  };

  const runCapability = (capabilityId, input, caller, context, handler) => {
    if (!operations) {
      if (allowLegacyOperations !== true) {
        const error = new Error('Bilibili 服务缺少统一 Operations 执行边界');
        error.code = 'OPERATIONS_REQUIRED';
        throw error;
      }
      return handler(input);
    }
    return operations.execute(capabilityId, input, caller, handler, context);
  };

  // 内容限制读取：只读本插件 state；规则在取得元数据后执行，未知元数据 fail-closed。
  const filtersOf = async () => normalizeFilters((await readState()).filters);
  const filterVideos = filters => videos => applyFilters(videos, filters);
  const filterOne = filters => video => {
    const verdict = evaluateVideo(video, filters);
    if (!verdict.ok) {
      throw new FilterError(verdict.reason || '视频未通过用户内容限制', {
        code: verdict.code, reason: verdict.reason,
      });
    }
  };

  // 手动观察后，若 Autonomy 提供了接收方法则转交；否则跳过（不写他人数据）。
  // 转交失败绝不能影响本插件的工具结果：观察已经写入本地，Autonomy 的问题由其自行审计。
  const handOffManual = async ({ videos, method }) => {
    try {
      const autonomy = getAutonomy();
      if (typeof autonomy?.ingestObservation === 'function') {
        await autonomy.ingestObservation({ videos, method });
      }
    } catch { /* 降级：不影响 swim 的返回契约 */ }
  };

  // ---- 视频内容理解（v0.3.17）：媒体管线与视觉通道装配一次，复用缓存与模型 ----
  const logMedia = (...args) => { try { logger?.(...args); } catch { /* 日志失败不影响主流程 */ } };
  const vision = createVision({
    mode: visionConfig?.mode ?? 'off',
    baseUrl: visionConfig?.baseUrl ?? '',
    apiKey: visionConfig?.apiKey ?? '',
    model: visionConfig?.model ?? '',
    timeoutMs: visionConfig?.timeoutMs ?? 45_000,
    prompt: visionConfig?.prompt ?? '',
    ensure: typeof visionConfig?.ensure === 'function' ? visionConfig.ensure : null,
  });
  const glossaryRules = buildGlossary(mediaConfig?.asrCorrections);
  const speakerNameRegistry = new Map();

  const media = createMedia({
    cacheDir: mediaConfig?.cacheDir || undefined,
    lyricsDir: mediaConfig?.lyricsDir || '',
    lyricsScript: mediaConfig?.lyricsScript || '',
    lyricsModel: mediaConfig?.lyricsModel || 'medium',
    evidenceScript: mediaConfig?.evidenceScript || '',
    whisperScript: mediaConfig?.whisperScript || '',
    eventsScript: mediaConfig?.eventsScript || '',
    stemsScript: mediaConfig?.stemsScript || '',
    emotionScript: mediaConfig?.emotionScript || '',
    emotionModelDir: mediaConfig?.emotionModelDir || '',
    emotionServerScript: mediaConfig?.emotionServerScript || '',
    emotionPort: Number(mediaConfig?.emotionPort) || 18082,
    ffmpegPath: mediaConfig?.ffmpegPath || 'ffmpeg',
    ffprobePath: mediaConfig?.ffprobePath || 'ffprobe',
    workerPath: mediaConfig?.workerPath || '',
    vendorFfmpegDir: mediaConfig?.vendorFfmpegDir || '',
    sherpaDir: mediaConfig?.sherpaDir || '',
    segmentMaxBytes: Number(mediaConfig?.segmentMaxBytes) || undefined,
    videoTotalMaxBytes: Number(mediaConfig?.videoTotalMaxBytes) || undefined,
    backgroundPrefetchBytes: Number(mediaConfig?.backgroundPrefetchBytes) || undefined,
    nodePath: mediaConfig?.nodePath || undefined,
    asrModelDir: mediaConfig?.asrModelDir || ASR_DIR,
    vision,
    frameMax: mediaConfig?.frameMax ?? 3,
    frameWidth: mediaConfig?.frameWidth ?? 640,
    sceneThreshold: mediaConfig?.sceneThreshold ?? 0.28,
    videoMaxBytes: mediaConfig?.videoMaxBytes ?? 64 * 1024 * 1024,
    videoMaxSeconds: mediaConfig?.videoMaxSeconds ?? 900,
    cacheMaxBytes: mediaConfig?.cacheMaxBytes ?? 2048 * 1024 * 1024,
    cacheMaxAgeMs: mediaConfig?.cacheMaxAgeMs ?? 14 * 24 * 60 * 60 * 1000,
    cacheMinFreeBytes: mediaConfig?.cacheMinFreeBytes ?? 512 * 1024 * 1024,
    log: logMedia,
  });

  const extractName = (text) => {
    const source = String(text || '');
    const quoted = source.match(/[“\"「『]([\u4e00-\u9fa5A-Za-z0-9·]{2,10})[”\"」』]/);
    if (quoted) return quoted[1];
    const labelled = source.match(/(?:标签|名牌|写着|字幕|角标|字样|名字|姓名|名为|叫做)[：:\s]?([\u4e00-\u9fa5A-Za-z0-9·]{2,10})/);
    return labelled ? labelled[1] : null;
  };
  const mergeWatchedRanges = (ranges) => {
    const rows = ranges
      .map(([a, b]) => [Math.max(0, Number(a) || 0), Math.max(0, Number(b) || 0)])
      .filter(([a, b]) => b > a)
      .sort((x, y) => x[0] - y[0]);
    const merged = [];
    for (const [a, b] of rows) {
      const last = merged[merged.length - 1];
      if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
      else merged.push([a, b]);
    }
    return merged;
  };

  const fmtClockShort = (seconds) => {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  };

  /** 抽取式窗口摘要：首/中/尾各取一句，再补声音/情绪标签。 */
  function buildWindowSummary({ start, end, segments = [], profile = null, emotion = null, textSource = '' } = {}) {
    const rows = segments.filter(row => String(row?.text ?? '').trim());
    const picks = [];
    if (rows.length) {
      const indexes = rows.length >= 3 ? [0, Math.floor(rows.length / 2), rows.length - 1] : [0];
      for (const i of indexes) {
        const text = String(rows[i].text).trim();
        if (text && !picks.includes(text)) picks.push(text.length > 80 ? `${text.slice(0, 80)}…` : text);
      }
    }
    const labels = [];
    if (profile?.kind) labels.push({ music: '音乐', speech: '语音', mixed: '语音+音乐' }[profile.kind] || profile.kind);
    if (profile?.bpm) labels.push(`${profile.bpm} BPM`);
    if (profile?.key?.name) labels.push(profile.key.name);
    if (emotion?.dominant) labels.push(`情绪 ${({ NEUTRAL: '平静', HAPPY: '愉快', SAD: '悲伤', ANGRY: '生气' }[emotion.dominant] || emotion.dominant)}`);
    const head = `${fmtClockShort(start)}–${fmtClockShort(end)}`;
    return {
      range: head,
      textSource: textSource || null,
      labels,
      highlights: picks,
      line: `${head}${labels.length ? `（${labels.join(' · ')}）` : ''}${picks.length ? `：${picks[0]}` : ''}`,
    };
  }
  /** 给说话人段落配画面：镜头通常会给正在说话的人；有姓名/字幕就写出来。 */

  async function annotateSpeakerVisuals({ videoPath, bvid = '', cidKey = '', segments = [], width = 640, signal }) {
    if (!videoPath) return segments;
    const rows = segments.filter(row => row.speaker);
    if (!rows.length) return segments;
    const picks = [];
    const bySpeaker = new Map();
    for (const row of rows) {
      if (!bySpeaker.has(row.speaker)) bySpeaker.set(row.speaker, []);
      bySpeaker.get(row.speaker).push(row);
    }
    for (const list of bySpeaker.values()) {
      const chosen = list.length >= 2 ? [list[0], list[list.length - 1]] : [list[0]];
      for (const row of chosen) if (picks.length < 8) picks.push(row);
    }
    for (const row of picks) {
      const mid = (Number(row.from) + Number(row.to)) / 2;
      try {
        const frame = await media.frameAt({ videoPath, at: mid, bvid, width, signal, frameKey: `${bvid}-${cidKey}` });
        if (!frame) continue;
        const described = await media.describeFrames({
          frames: [{ path: frame, at: mid }], route: 'speaker', signal,
          context: { bvid, prompt: '画面里是谁在说话？如果画面有姓名/字幕标签/角标/昵称：第一行只写姓名，第二行用一句话描述画面；没有姓名就只写一句画面描述。' },
        });
        const clean = String(described?.items?.[0]?.text ?? '').trim().slice(0, 160);
        if (clean) {
          row.visual = clean;
          const firstLine = clean.split(/[\n。]/)[0].trim();
          const candidate = firstLine.replace(/[，。！？,.!?\s：:]/g, '').slice(0, 16);
          const unknown = /不清楚|没有|无法|未知|看不到|不明确|画面|一人|人物/.test(firstLine);
          if (!unknown && validSpeakerName(candidate)) row.visualName = candidate;
        }
      } catch { /* ignore */ }
    }
    return segments;
  }
  /** 把窗口内句子映射到全片分离出的说话人（G1/G2…）。 */
  const validSpeakerName = (name) => {
    const text = String(name || '').trim();
    if (text.length < 2 || text.length > 10) return false;
    if (/[在与和正的了是有画面人说站穿着戴着或、，。]/.test(text)) return false;
    return true;
  };

  function applyGlobalSpeakers(segments, diarRows) {
    if (!Array.isArray(diarRows) || !diarRows.length) return segments;
    const runs = diarRows
      .map(row => ({ from: Number(row.from) || 0, to: Number(row.to) || 0, id: `G${(Number(row.speaker) || 0) + 1}` }))
      .filter(row => row.to > row.from);
    return segments.map(seg => {
      const from = Number(seg.from) || 0;
      const to = Number(seg.to) || from;
      let best = null;
      let bestOverlap = 0;
      for (const run of runs) {
        const overlap = Math.min(to, run.to) - Math.max(from, run.from);
        if (overlap > bestOverlap) { bestOverlap = overlap; best = run.id; }
      }
      return best ? { ...seg, speaker: best } : seg;
    });
  }
  async function watchWindowOnce({ bvid, cid, page, from, seconds = 180, frames = true, mode = 'auto', textSource = 'auto', diarize = false, quality = null, lyrics = false, profile = true, asrEngine = 'sensevoice', stems = false, events = false, emotionModel = 'sensevoice', readText = false, segmented = false, actor, signal } = {}) {
        await requireContent('听懂视频内容');
        const callSignal = withRunSignal(signal);
        const id = String(bvid ?? '').trim();
        if (!/^BV[A-Za-z0-9]{10}$/.test(id)) {
          const error = new Error('只支持合法格式的 BV 号');
          error.code = 'WATCH_BVID_INVALID';
          throw error;
        }
        const started = Date.now();
        const wallMs = Math.max(30_000, Number(mediaConfig?.wallMs) || 120_000,
          (asrEngine === 'whisper' || emotionModel === 'emotion2vec' || diarize === true) ? 300_000 : 0);
        const deadline = started + wallMs;
        const budgetHit = () => Date.now() > deadline;
        const budgetView = () => ({ wallMs, elapsedMs: Date.now() - started, over: budgetHit(), requests: 0, maxRequests: 0 });
        const frameMax = Math.max(1, Math.min(6, Number(mediaConfig?.frameMax) || 3));
        const frameWidth = Math.max(320, Math.min(1280, Number(mediaConfig?.frameWidth) || 640));
        const effectiveFrameWidth = readText ? 1280 : frameWidth;
        const effectiveQuality = readText ? 1080 : (Number(quality) || Number(mediaConfig?.defaultQuality) || 720);
        const maxMediaSeconds = Math.max(0, Number(mediaConfig?.maxMediaSeconds) || 0);
        const videoEnabled = mediaConfig?.videoFrames !== false;
        const maxVideoBytes = Math.max(4 * 1024 * 1024, Number(mediaConfig?.videoMaxBytes) || 64 * 1024 * 1024);
        const clampClock = value => {
          const total = Math.max(0, Math.round(Number(value) || 0));
          return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
        };

        // 先淘汰旧缓存（保护当前 bvid），再开始干活：避免"越看越占盘"。
        await media.pruneCache({ bvid: id }).catch(() => undefined);

        // ---- 0) 请求预算：一次观看最多 N 次 B 站请求（API 与 CDN 都算）----
        const maxRequests = Math.max(3, Number(mediaConfig?.maxRequests) || 12);
        let requests = 0;
        const spend = () => {
          requests += 1;
          if (requests > maxRequests) {
            const error = new Error(`本次观看的 B 站请求超过上限（${maxRequests} 次）`);
            error.code = 'BUDGET_REQUESTS';
            throw error;
          }
        };
        const tracked = {
          view: (...args) => { spend(); return client.view(...args); },
          playurl: (...args) => { spend(); return client.playurl(...args); },
          player: (...args) => { spend(); return client.player(...args); },
          videoshot: (...args) => { spend(); return client.videoshot(...args); },
          subtitleBody: (...args) => { spend(); return client.subtitleBody(...args); },
          downloadMedia: (...args) => { spend(); return client.downloadMedia(...args); },
        };
        const credentials = await contentCredentials(callSignal);
        const video = await tracked.view(id, callSignal);
        filterOne(await filtersOf())(video);
        const pageList = Array.isArray(video?.pageList) ? video.pageList : [];
        const pageCount = pageList.length || 1;
        const pageNo = Math.max(1, Math.min(pageCount, Math.floor(Number(page) || 1)));
        const pageEntry = pageList[pageNo - 1] ?? null;
        const duration = Number(pageEntry?.duration) || Number(video?.durationSeconds) || 0;
        const pageCid = Number(cid) || Number(pageEntry?.cid) || Number(video?.cid) || 0;
        if (!pageCid) {
          return {
            ok: true, available: false, bvid: id, reason: 'WATCH_CID_REQUIRED',
            title: video?.title ?? '', nextFrom: null, done: false,
            hint: '这个视频没有可用的分 P 信息，换成其它视频再试。',
          };
        }
        // 人工时长限额：只认 profile 里的可信配置，模型/工具参数不能提高它。
        if (maxMediaSeconds > 0 && duration > maxMediaSeconds) {
          return {
            ok: true, available: false, bvid: id, title: video?.title ?? '', durationSeconds: duration,
            reason: 'MEDIA_TOO_LONG',
            message: `视频 ${clampClock(duration)}，超过人工限额 ${clampClock(maxMediaSeconds)}`,
            nextFrom: null, done: false,
            hint: '这是用户在配置里设的限额；不要绕过，也不要假装看过。',
          };
        }

        const state = await readState();
        // 分 P 视频按 bvid#pN 记进度，避免多 P 互相顶掉；单 P 仍用 bvid（兼容旧进度）。
        const progressKey = pageCount > 1 ? `${id}#p${pageNo}` : id;
        const saved = state?.media?.progress?.[progressKey]
          ?? (pageCount <= 1 ? state?.media?.progress?.[id] : null)
          ?? null;
        const requestedMode = ['off', 'auto', 'video', 'sprite'].includes(String(mode || '')) ? String(mode) : 'auto';
        const windowSeconds = Math.max(60, Math.min(600, Math.floor(Number(seconds) || 180)));
        const explicitFrom = Number.isFinite(Number(from)) && from !== null && from !== undefined && String(from) !== '';
        const start = Math.max(0, Math.min(
          Math.max(0, duration - 1),
          explicitFrom ? Number(from) : Number(saved?.nextFrom) || 0,
        ));
        const end = Math.max(start + 1, duration > 0 ? Math.min(duration, start + windowSeconds) : start + windowSeconds);
        const resumed = !explicitFrom && Number(saved?.nextFrom) > 0;

        // ---- 0.5) 文本源仲裁：字幕覆盖率够就用字幕，否则交给 ASR ----
        const wantDiarize = diarize === true || (mediaConfig?.diarize === true && diarize !== false);
        let fullDiar = null;
        if (wantDiarize) {
          try {
            const audioForDiar = await media.ensureAudio({ client: tracked, bvid: id, cid: pageCid, durationSeconds: duration, signal: callSignal, credentials });
            fullDiar = await media.diarizeFull({ bvid: id, cid: pageCid, wavPath: audioForDiar.wavPath, signal: callSignal });
          } catch { fullDiar = null; }
        }
        const wantSubtitle = textSource !== 'asr';
        let subtitle = null;
        if (wantSubtitle) {
          subtitle = await readSubtitleWindow({
            client: tracked, bvid: id, cid: pageCid, from: start, to: end,
            signal: callSignal, credentials,
          }).catch(error => ({
            available: false,
            reason: String(error?.code ?? 'SUBTITLE_FETCH_FAILED').slice(0, 60),
            items: [], coverage: 0, lang: null,
          }));
        }
        const subtitleFloor = Math.max(0, Math.min(1, Number(mediaConfig?.subtitleCoverageFloor) || 0.85));
        const subtitleUsable = Boolean(subtitle?.available)
          && (textSource === 'subtitle' || (Number(subtitle.coverage) || 0) >= subtitleFloor);

        // ---- 早期声音证据：多点采样判定语音/音乐，决定要不要硬转写 ----
        let earlyProfile = null;
        if (profile) {
          const kinds = [];
          const span = Math.max(30, Math.min(60, duration));
          const offsets = duration > 180
            ? [0, Math.max(0, Math.round(duration / 2 - span / 2)), Math.max(0, Math.round(duration - span))]
            : [0];
          let first = null;
          for (const offset of offsets) {
            try {
              const audioForKind = await media.ensureAudio({ client: tracked, bvid: id, cid: pageCid, durationSeconds: duration, signal: callSignal, credentials });
              const kindSlice = await media.slice({ wavPath: audioForKind.wavPath, from: offset, seconds: span, signal: callSignal });
              try {
                const ev = await media.audioEvidence({ wavPath: kindSlice, signal: callSignal });
                if (ev) { if (!first) first = ev; kinds.push(ev.kind); }
              } finally {
                await rm(kindSlice, { force: true }).catch(() => undefined);
              }
            } catch { /* 单个采样失败不影响其它 */ }
          }
          if (first) {
            const musicCount = kinds.filter(k => k === 'music').length;
            const speechCount = kinds.filter(k => k === 'speech').length;
            const meta = `${video?.title ?? ''} ${video?.desc ?? ''} ${video?.tname ?? ''}`;
            const musicHint = /(翻唱|[\s【\[]MV[\s】\]]|音乐|演奏|钢琴|吉他|纯音乐|BGM|合唱|乐队|翻弹|歌单|原唱|伴奏)/i.test(meta);
            const kind = (musicHint && speechCount < 2)
              ? 'music'
              : (speechCount >= 2 ? 'speech' : (musicCount >= 2 ? 'music' : 'mixed'));
            if (musicHint) kinds.push('meta-music');
            earlyProfile = { ...first, kind, kindInferred: true, kindSamples: kinds };
          }
        }
        // 音乐视频默认不跑 ASR（避免把歌词/伴奏听成台词）；显式 textSource 时不跳，歌词仍单独走 lyrics。
        const musicSkip = earlyProfile?.kind === 'music' && textSource === 'auto' && !subtitleUsable;

        // ---- 1) 文本：字幕优先；不行再音轨 → 切片 → 本地转写（失败不阻断看图）----
        let audioError = null;
        let asr = null;
        let speech = null;
        let noSpeech = false;
        let guard = { verdict: 'ok', uniqueRatio: 0, duplicates: [] };
        let segments = [];
        let textSourceUsed = 'none';

        if (subtitleUsable) {
          segments = subtitle.items.map(row => ({ from: row.from, to: row.to, text: row.text }));
          textSourceUsed = 'subtitle';
        } else if (musicSkip) {
          textSourceUsed = 'music';
        } else {
          let wavPath = null;
          try {
            const audio = await media.ensureAudio({
              client: tracked, bvid: id, cid: pageCid, durationSeconds: duration, signal: callSignal, credentials,
            });
            wavPath = audio.wavPath;
          } catch (error) {
            audioError = error;
          }
          if (wavPath) {
            let slicePath = null;
            try {
              slicePath = await media.slice({ wavPath, from: start, seconds: end - start, signal: callSignal });
            } catch (error) {
              audioError = error;
            }
            if (slicePath) {
              try {
                asr = await media.transcribe({ wavPath: slicePath, signal: callSignal, diarize: false });
              } catch (error) {
                audioError = error;
              } finally {
                await rm(slicePath, { force: true }).catch(() => undefined);
              }
            }
          }
          speech = asr?.speech ?? null;
          noSpeech = asr?.noSpeech === true;
          guard = !asr
            ? { verdict: 'unavailable', uniqueRatio: 0, duplicates: [] }
            : (noSpeech ? { verdict: 'no-speech', uniqueRatio: 0, duplicates: [] } : asrHallucination(asr.segments));
          segments = (asr?.segments ?? []).map(row => ({
            from: row.from, to: row.to, text: row.text,
            ...(row.speaker ? { speaker: row.speaker } : {}),
            ...(row.speakerName ? { speakerName: row.speakerName } : {}),
          }));
          textSourceUsed = asr ? 'asr' : 'unavailable';
        }

        const suspected = guard.verdict === 'suspect-duplicate' || guard.verdict === 'suspect-uniform';
        // 疑似幻觉时不采信文本：宁可说"没听清"，也不能把模板句写进记忆。
        if (suspected) segments = [];
        if (textSourceUsed === 'asr') {
          segments = segments.map(row => ({
            ...row,
            from: +(start + row.from).toFixed(1),
            to: +(start + row.to).toFixed(1),
          }));
        }
        if (fullDiar?.diarization?.length) segments = applyGlobalSpeakers(segments, fullDiar.diarization);
        const glossed = applyGlossary(segments, glossaryRules);
        segments = glossed.segments;
        const corrections = glossed.corrections;
        let transcriptText = segments.map(row => row.text).join(' ').slice(0, 6000);

        // ---- 歌词（音乐视频，可选）：Demucs 分离人声 + Whisper ----
        let lyricsResult = null;
        if (lyrics === true) {
          try {
            const audio = await media.ensureAudio({ client: tracked, bvid: id, cid: pageCid, durationSeconds: duration, signal: callSignal, credentials });
            const slicePath = await media.slice({ wavPath: audio.wavPath, from: start, seconds: end - start, signal: callSignal });
            try {
              lyricsResult = await media.transcribeLyrics({ wavPath: slicePath, workDir: join(media.dirs.MEDIA_DIR, 'lyrics-tmp'), signal: callSignal });
            } finally {
              await rm(slicePath, { force: true }).catch(() => undefined);
            }
          } catch (error) {
            lyricsResult = { error: String(error?.code ?? 'LYRICS_FAILED'), message: String(error?.message ?? '').slice(0, 200) };
          }
        }
        // ---- Whisper 精读（可选）：覆盖 SenseVoice 的转写 ----
        let whisperOverride = null;
        if (asrEngine === 'whisper') {
          try {
            const audioForWhisper = await media.ensureAudio({ client: tracked, bvid: id, cid: pageCid, durationSeconds: duration, signal: callSignal, credentials });
            const whisperSlice = await media.slice({ wavPath: audioForWhisper.wavPath, from: start, seconds: end - start, signal: callSignal });
            try {
              whisperOverride = await media.transcribeWhisper({ wavPath: whisperSlice, signal: callSignal });
              if (whisperOverride && whisperOverride.text) transcriptText = whisperOverride.text;
            } finally {
              await rm(whisperSlice, { force: true }).catch(() => undefined);
            }
          } catch { whisperOverride = null; }
        }

        // ---- 四轨分离（可选）：人声/鼓/贝斯/环境比例 ----
        let stemsResult = null;
        if (stems) {
          try {
            const audioForStems = await media.ensureAudio({ client: tracked, bvid: id, cid: pageCid, durationSeconds: duration, signal: callSignal, credentials });
            const stemSlice = await media.slice({ wavPath: audioForStems.wavPath, from: start, seconds: end - start, signal: callSignal });
            try {
              stemsResult = await media.separateStems({ wavPath: stemSlice, workDir: join(media.dirs.MEDIA_DIR, 'stems-tmp'), signal: callSignal });
            } finally {
              await rm(stemSlice, { force: true }).catch(() => undefined);
            }
          } catch { stemsResult = null; }
        }

        // ---- 环境声事件（可选）：PANNs ----
        let eventsResult = null;
        if (events) {
          try {
            const audioForEvents = await media.ensureAudio({ client: tracked, bvid: id, cid: pageCid, durationSeconds: duration, signal: callSignal, credentials });
            const eventSlice = await media.slice({ wavPath: audioForEvents.wavPath, from: start, seconds: end - start, signal: callSignal });
            try {
              eventsResult = await media.detectEvents({ wavPath: eventSlice, signal: callSignal });
            } finally {
              await rm(eventSlice, { force: true }).catch(() => undefined);
            }
          } catch { eventsResult = null; }
        }
        // ---- 细粒度情绪（可选）：emotion2vec ----
        let emotion2vecResult = null;
        if (emotionModel === 'emotion2vec') {
          try {
            const audioForEmotion = await media.ensureAudio({ client: tracked, bvid: id, cid: pageCid, durationSeconds: duration, signal: callSignal, credentials });
            const emotionSlice = await media.slice({ wavPath: audioForEmotion.wavPath, from: start, seconds: end - start, signal: callSignal });
            try {
              emotion2vecResult = await media.detectEmotion2vec({ wavPath: emotionSlice, signal: callSignal });
            } finally {
              await rm(emotionSlice, { force: true }).catch(() => undefined);
            }
          } catch { emotion2vecResult = null; }
        }
        // ---- 声音证据（librosa：速度/调性/响度/结构 + 内容类型）----
        let audioProfile = earlyProfile;
        let emotionProbe = null;
        if (profile && !audioProfile) {
          try {
            const audio = await media.ensureAudio({ client: tracked, bvid: id, cid: pageCid, durationSeconds: duration, signal: callSignal, credentials });
            const slicePath = await media.slice({ wavPath: audio.wavPath, from: start, seconds: end - start, signal: callSignal });
            try {
              audioProfile = await media.audioEvidence({ wavPath: slicePath, signal: callSignal });
              if (textSourceUsed === 'subtitle') {
                try { emotionProbe = await media.transcribe({ wavPath: slicePath, signal: callSignal }); } catch { emotionProbe = null; }
              }
            } finally {
              await rm(slicePath, { force: true }).catch(() => undefined);
            }
          } catch {
            audioProfile = null;
          }
        }
        // ---- 2) 画面：优先镜头切点，失败回退雪碧图 ----
        const wantFrames = requestedMode !== 'off' && frames !== false;
        const frameResult = {
          route: null, lowRes: false, textRisk: null, cuts: 0,
          frames: [], items: [], reason: null, sceneError: null,
        };
        if (wantFrames && !budgetHit()) {
          const preferVideo = requestedMode === 'video' || (requestedMode === 'auto' && videoEnabled
            && duration <= Math.max(60, Number(mediaConfig?.videoMaxSeconds) || 900));
          if (preferVideo) {
            try {
              const asset = await media.ensureVideo({
                client: tracked, bvid: id, cid: pageCid, durationSeconds: duration, signal: callSignal,
                credentials, maxBytes: maxVideoBytes,
                maxHeight: Math.max(360, Math.min(1080, Number(effectiveQuality) || 480)),
                segmented: segmented === true,
                windowFrom: start,
                windowSeconds: end - start,
              });
              frameResult.height = asset.height || null;
              frameResult.videoPath = asset.path;
              const scenes = await media.sceneFrames({
                videoPath: asset.path, from: start, to: end, maxFrames: frameMax,
                signal: callSignal, bvid: id, width: effectiveFrameWidth, frameKey: `${id}-${pageCid}`,
                baseOffset: asset.segmentStart || 0,
              });
              frameResult.sceneError = scenes.sceneError ?? null;
              if (asset.temp) await rm(asset.path, { force: true }).catch(() => undefined);
              if (asset.background === true) frameResult.background = true;
              if (scenes.frames.length > 0) {
                frameResult.route = 'video';
                frameResult.textRisk = 'medium';
                frameResult.cuts = scenes.cuts;
                frameResult.frames = scenes.frames;
              } else {
                frameResult.reason = 'SCENE_FRAMES_EMPTY';
              }
            } catch (error) {
              frameResult.reason = String(error?.code ?? 'VIDEO_FRAME_FAILED');
            frameResult.detail = String(error?.message ?? '').slice(0, 120);
            }
          }
          if (frameResult.frames.length === 0 && requestedMode !== 'video') {
            try {
              const sprite = await media.spriteFrames({
                client: tracked, bvid: id, cid: pageCid, from: start, to: end,
                signal: callSignal, credentials, maxFrames: frameMax, frameKey: `${id}-${pageCid}`,
              });
              if (sprite.frames.length > 0) {
                frameResult.route = 'sprite';
                frameResult.lowRes = true;
                frameResult.textRisk = 'low';
                frameResult.frames = sprite.frames;
                frameResult.reason = null;
              } else {
                frameResult.reason = frameResult.reason ?? sprite.reason ?? 'FRAME_EMPTY';
              }
            } catch (error) {
              frameResult.reason = frameResult.reason ?? String(error?.code ?? 'FRAME_FAILED');
          frameResult.detail = frameResult.detail ?? String(error?.message ?? '').slice(0, 120);
            }
          }
          if (frameResult.frames.length > 0) {
            if (!vision.enabled) {
              frameResult.reason = 'VISION_NOT_CONFIGURED';
            } else if (budgetHit()) {
              frameResult.reason = 'BUDGET_EXCEEDED';
            } else {
              const described = await media.describeFrames({
                frames: frameResult.frames, route: frameResult.route, lowRes: frameResult.lowRes,
                signal: callSignal, context: { bvid: id, title: video?.title ?? '', ...(readText ? { prompt: '请逐字读出画面中的文字内容（标题、正文、字幕、代码、表格），并简短描述版面；看不清就明说看不清。' } : {}) },
              });
              frameResult.items = described.items;
              if (described.reason) frameResult.reason = described.reason;
            }
          }
        } else if (!wantFrames) {
          frameResult.reason = 'FRAMES_DISABLED';
        } else {
          frameResult.reason = 'BUDGET_EXCEEDED';
        }

        // ---- 3) 结论、进度 ----
        // 说话人命名：单人叫“主讲”；多人按说话多少叫 A人 / B人 / C人 / D人…
        const stats = new Map();
        for (const row of segments) {
          if (!row.speaker) continue;
          const entry = stats.get(row.speaker) ?? { id: row.speaker, seconds: 0, sentences: 0 };
          entry.seconds = +(entry.seconds + Math.max(0, (Number(row.to) || 0) - (Number(row.from) || 0))).toFixed(1);
          entry.sentences += 1;
          stats.set(row.speaker, entry);
        }
        const rawSpeakers = [...stats.values()].sort((a, b) => b.seconds - a.seconds);
        const multiSpeaker = rawSpeakers.length > 1;
        const registryKey = `${id}#${pageCid}`;
        const registry = speakerNameRegistry.get(registryKey) ?? {};
        const speakerNames = {};
        rawSpeakers.forEach((row, index) => {
          const gid = String(row.id || '');
          const num = Number(gid.replace(/^G/, '')) || index + 1;
          const code = multiSpeaker ? `${String.fromCharCode(65 + ((num - 1) % 26))}人` : '主讲';
          speakerNames[row.id] = registry[row.id] || code;
        });
        const rememberSpeakerName = (gid, name) => {
          if (!gid || !name) return;
          const next = { ...(speakerNameRegistry.get(registryKey) || {}), [gid]: name };
          speakerNameRegistry.set(registryKey, next);
        };
        const namedSegments = segments.map(row => (row.speaker
          ? { ...row, speakerName: speakerNames[row.speaker] || row.speaker }
          : row));
        const namedSpeakers = rawSpeakers.map(row => ({ ...row, name: speakerNames[row.id] || row.id }));
        const windowSummary = buildWindowSummary({
          start, end, segments: namedSegments, profile: earlyProfile, emotion: asr?.emotion ?? emotionProbe?.emotion ?? null, textSource: textSourceUsed,
        });
        const hasTranscript = namedSegments.length > 0;
        const hasFrames = frameResult.items.length > 0 || frameResult.frames.length > 0;
        const hasContent = hasTranscript || hasFrames || textSourceUsed === 'music';
        const done = end >= duration - 1 && hasContent;
        const nextFrom = done ? null : (hasContent ? Math.round(end) : Math.round(start));
        const nextPage = done && pageNo < pageCount
          ? { page: pageNo + 1, cid: pageList[pageNo]?.cid ?? null, title: pageList[pageNo]?.part ?? '' }
          : null;

        let watchedRanges = [];
        if (hasContent) {
          const progress = await updateState(stateNext => {
            stateNext.media = stateNext.media && typeof stateNext.media === 'object' ? stateNext.media : { progress: {} };
            stateNext.media.progress = stateNext.media.progress && typeof stateNext.media.progress === 'object'
              ? stateNext.media.progress : {};
            const prev = stateNext.media.progress[progressKey] || {};
            const watched = mergeWatchedRanges([...(prev.watched || []), [start, end]]);
            watchedRanges = watched;
            stateNext.media.progress[progressKey] = {
              nextFrom: done ? 0 : nextFrom,
              done,
              title: String(video?.title ?? '').slice(0, 120),
              durationSeconds: duration,
              watched,
              updatedAt: new Date().toISOString(),
            };
            return stateNext.media.progress[progressKey];
          });
          if (progress && Array.isArray(progress.watched)) watchedRanges = progress.watched;
        }

        // 说话人配画面（多人时）：镜头通常给正在说话的人；旁白/游戏语音可读作者加的字幕标签
        if (wantDiarize && namedSpeakers.length > 1 && frameResult.videoPath) {
          try {
            const withVisual = await annotateSpeakerVisuals({ videoPath: frameResult.videoPath, bvid: id, cidKey: pageCid, segments: namedSegments, width: effectiveFrameWidth, signal: callSignal });
            if (Array.isArray(withVisual) && withVisual.length) namedSegments.splice(0, namedSegments.length, ...withVisual);
            // 场景帧里的姓名（标签/名牌/字幕）按时间贴到说话人
            const sceneUsed = new Set();
            for (const item of (frameResult.items || [])) {
              const name = extractName(item.text);
              if (!name) continue;
              const at = Number(item.at) || 0;
              const seg = namedSegments.find(row => row.speaker && at >= Number(row.from) - 2 && at <= Number(row.to) + 2);
              if (!seg) continue;
              const sp = namedSpeakers.find(row => row.id === seg.speaker);
              if (!validSpeakerName(name)) continue;
              if (!sp || sp.nameSource || sceneUsed.has(name)) continue;
              const own = namedSegments.find(row => row.speaker === seg.speaker && row.visualName);
              if (own) continue;
              sp.name = name;
              sp.nameSource = 'scene';
              rememberSpeakerName(sp.id, name);
              sceneUsed.add(name);
            }

            // visualName 替换：画面里读出明确姓名时，用它替掉 A人/B人（重名保留代号）
            const usedNames = new Set();
            for (const sp of namedSpeakers) {
              const hitName = namedSegments.find(row => row.speaker === sp.id && row.visualName);
              if (hitName && !sp.nameSource && !usedNames.has(hitName.visualName)) {
                sp.name = hitName.visualName;
                rememberSpeakerName(sp.id, hitName.visualName);
                usedNames.add(hitName.visualName);
              }
            }
            for (const row of namedSegments) {
              const sp = namedSpeakers.find(item => item.id === row.speaker);
              if (sp) row.speakerName = sp.name;
            }
            for (const sp of namedSpeakers) {
              const hit = namedSegments.find(row => row.speaker === sp.id && row.visual);
              if (hit) sp.visual = hit.visual;
            }
          } catch { /* ignore */ }
        }

        // 姓名映射（独立于配画面，配画面失败也要跑）
        if (wantDiarize && namedSpeakers.length) {
          const sceneUsed = new Set(namedSpeakers.filter(sp => sp.nameSource === 'scene').map(sp => sp.name));
          for (const item of (frameResult.items || [])) {
            const name = extractName(item.text);
            if (!name || !validSpeakerName(name) || sceneUsed.has(name)) continue;
            const at = Number(item.at) || 0;
            const seg = namedSegments.find(row => row.speaker && at >= Number(row.from) - 2 && at <= Number(row.to) + 2);
            if (!seg) continue;
            const sp = namedSpeakers.find(row => row.id === seg.speaker);
            if (!sp || sp.nameSource) continue;
            const own = namedSegments.find(row => row.speaker === seg.speaker && row.visualName);
            if (own) continue;
            sp.name = name;
            sp.nameSource = 'scene';
            rememberSpeakerName(sp.id, name);
            sceneUsed.add(name);
          }
          const usedNames = new Set(namedSpeakers.filter(sp => sp.nameSource).map(sp => sp.name));
          for (const sp of namedSpeakers) {
            const hitName = namedSegments.find(row => row.speaker === sp.id && row.visualName);
            if (hitName && !sp.nameSource && !usedNames.has(hitName.visualName)) {
              sp.name = hitName.visualName;
              rememberSpeakerName(sp.id, hitName.visualName);
              usedNames.add(hitName.visualName);
            }
          }
          for (const row of namedSegments) {
            const sp = namedSpeakers.find(item => item.id === row.speaker);
            if (sp) row.speakerName = sp.name;
          }
        }

        // 按“已看区间”清理：只清整块看过的旧块；覆盖率≥98% 才整条清。
        if (watchedRanges.length && duration > 0) {
          const watchedSeconds = watchedRanges.reduce((n, [a, b]) => n + (b - a), 0);
          const coverage = watchedSeconds / duration;
          if (coverage >= 0.98) {
            try { await media.purgeVideo({ bvid: id, cid: pageCid }); } catch { /* ignore */ }
          } else if (frameResult.height) {
            try {
              await media.purgeSegments({
                bvid: id, cid: pageCid, height: frameResult.height, watched: watchedRanges,
                keepFrom: Math.max(0, start - 300), keepTo: end + 300,
              });
            } catch { /* ignore */ }
          }
        }

        // ---- 4) 观察形态 ----
        const items = [];
        const range = `${clampClock(start)}–${clampClock(end)}`;
        if (hasTranscript) {
          items.push({
            title: `转写：${range}（${done ? '到结尾' : `续读 from=${nextFrom}`}）`,
            excerpt: transcriptText.slice(0, 760),
            tags: ['转写'],
          });
        } else if (textSourceUsed === 'music') {
          const profileBits = [];
          if (audioProfile?.bpm) profileBits.push(`${audioProfile.bpm} BPM`);
          if (audioProfile?.key?.name) profileBits.push(audioProfile.key.name);
          if (audioProfile?.structure?.length) profileBits.push(`结构 ${audioProfile.structure.length} 段`);
          const emo = emotion2vecResult?.emotionZh || (asr?.emotion?.dominant ? ({ HAPPY: '愉快', ANGRY: '生气', SAD: '悲伤', NEUTRAL: '平静' }[asr.emotion.dominant] || asr.emotion.dominant) : null);
          if (emo) profileBits.push(`情绪 ${emo}`);
          items.push({
            title: `音乐视频：${range}`,
            excerpt: `已判定为音乐视频，跳过语音转写（避免把歌词/伴奏听成台词）。${profileBits.length ? `声音：${profileBits.join(' · ')}。` : ''}要歌词请传 lyrics=true。`,
            tags: ['音乐'],
          });
        } else if (noSpeech) {
          items.push({
            title: `这段没有人声：${range}`,
            excerpt: `声学侦察：语音占比 ${(Number(speech?.speechRatio) || 0) * 100}%，`
              + `底噪 ${Math.round(Number(speech?.rmsDb) || 0)}dB，时长 ${Math.round(Number(asr?.audioSeconds) || (end - start))} 秒；`
              + '没有跑语音识别，避免把音乐/环境声编成台词。'
              + (hasFrames ? ' 画面描述见下。' : ''),
            tags: ['无语音'],
          });
        } else if (suspected) {
          items.push({
            title: `转写疑似幻觉，未采信：${range}`,
            excerpt: `判据：${guard.duplicates?.[0]
              ? `互不重叠的两段输出了相同文本「${guard.duplicates[0].text}」`
              : `不同文本占比 ${guard.uniqueRatio}（${guard.segments ?? 0} 段）`}；`
              + (hasFrames ? '画面描述见下。' : '这段音频里可能没有人说话。'),
            tags: ['转写存疑'],
          });
        } else if (audioError) {
          items.push({
            title: `这段没能听：${range}`,
            excerpt: `原因 ${String(audioError?.code ?? 'AUDIO_UNAVAILABLE')}：${String(audioError?.message ?? '').slice(0, 120)}`,
            tags: ['未听'],
          });
        }
        if (frameResult.items.length > 0) {
          items.push({
            title: `画面：${frameResult.items.map(row => clampClock(row.at)).join(' / ')}`
              + `（${frameResult.route === 'video' ? `镜头切点 ${frameResult.cuts} 个` : '低清缩略图'}）`,
            excerpt: frameResult.items.map(row => `[${clampClock(row.at)}${row.cut ? '·切点' : ''}] ${row.text}`)
              .join(' ').slice(0, 760),
            tags: ['画面'],
          });
        } else if (frameResult.frames.length > 0) {
          items.push({
            title: `画面：${frameResult.frames.map(row => clampClock(row.at)).join(' / ')}（未描述）`,
            excerpt: `取到 ${frameResult.frames.length} 帧，但画面描述不可用：${frameResult.reason ?? '未知'}。`,
            tags: ['画面'],
          });
        }
        if (items.length === 0) {
          items.push({
            title: `这段没有读到内容：${range}`,
            excerpt: `音频：${audioError ? String(audioError?.code ?? '不可用') : (noSpeech ? '无人声' : '无转写')}；画面：${frameResult.reason ?? '不可用'}。`,
            tags: ['空段'],
          });
        }

        const watchHint = !hasContent
          ? `这次没有读到内容（${String(audioError?.code ?? frameResult.reason ?? 'NO_CONTENT')}）；按上面的提示安装/配置后，重试这一段。`
          : (nextPage
            ? `这一 P 读完了；下一 P 是「${nextPage.title || `第 ${nextPage.page} P`}」，调用时传 page=${nextPage.page}。`
            : (done
              ? '这条视频已经读到结尾了。'
              : `这段读完了；继续看请再调用（bvid 相同、不传 from 就会从 ${nextFrom} 秒接着读）。`));

        return {
          ok: true,
          available: hasContent,
          summary: windowSummary,
          bvid: id,
          cid: pageCid,
          page: pageNo,
          pageCount,
          nextPage,
          title: video?.title ?? '',
          owner: video?.owner ?? '',
          durationSeconds: duration,
          from: start,
          to: end,
          nextFrom,
          done,
          resumed,
          audio: {
            route: textSourceUsed === 'subtitle' ? 'subtitle' : (textSourceUsed === 'music' ? 'music' : 'asr'),
            textSource: textSourceUsed,
            subtitle: subtitle
              ? { available: Boolean(subtitle.available), coverage: Number(subtitle.coverage) || 0, lang: subtitle.lang ?? null, reason: subtitle.reason ?? null }
              : null,
            engine: textSourceUsed === 'subtitle' ? 'bilibili-official-subtitle' : (textSourceUsed === 'music' ? 'none' : (asr?.engine ?? null)),
            noSpeech,
            verdict: guard.verdict,
            uniqueRatio: guard.uniqueRatio,
            duplicates: guard.duplicates ?? [],
            speech,
            speechSource: speech?.source ?? null,
            speechVerdict: asr?.speechVerdict ?? null,
            features: asr?.features ?? null,
            speakers: namedSpeakers,
            diarized: asr?.diarized === true,
            corrections: corrections ?? [],
            ...(asr?.emotion ? { emotion: asr.emotion } : {}),
            ...(asr?.events ? { eventTags: asr.events } : {}),
            ...(emotionProbe?.emotion ? { emotion: emotionProbe.emotion } : {}),
            ...(emotionProbe?.events ? { eventTags: emotionProbe.events } : {}),
            vadError: asr?.vadError ?? emotionProbe?.vadError ?? null,
            lyrics: lyricsResult,
            profile: audioProfile,
            segments: namedSegments,
            text: transcriptText,
            chars: transcriptText.length,
            decodeMs: asr?.decodeMs ?? 0,
            window: { from: start, to: end },
            ...(whisperOverride && whisperOverride.segments?.length ? { segments: whisperOverride.segments, text: whisperOverride.text, engine: whisperOverride.engine, textSource: 'whisper', chars: (whisperOverride.text ?? '').length } : {}),
            ...(stemsResult ? { stems: stemsResult } : {}),
            ...(eventsResult ? { events: eventsResult } : {}),
            ...(emotion2vecResult ? { emotion2vec: emotion2vecResult } : {}),
            ...(musicSkip ? { reason: 'MUSIC_SKIP_ASR' } : {}),
            ...(audioError ? { reason: String(audioError?.code ?? 'AUDIO_FAILED'), message: String(audioError?.message ?? '').slice(0, 160) } : {}),
          },
          frames: {
            route: frameResult.route,
            textRisk: frameResult.textRisk,
            lowRes: frameResult.lowRes,
            cuts: frameResult.cuts,
            sceneError: frameResult.sceneError,
            count: frameResult.frames.length,
            items: frameResult.items,
            reason: frameResult.reason,
            detail: frameResult.detail ?? null,
          },
          budget: { ...budgetView(), requests, maxRequests },
          video: { quality: quality == null ? 'auto' : String(quality), height: frameResult.height ?? null, background: frameResult.background === true },
          elapsedMs: Date.now() - started,
          items,
          limitation: '音轨转写与画面描述都来自本地模型，可能有识别误差；画面只是按镜头抽样的几帧，'
            + '未采样部分仍未覆盖，不等于看完整条视频。',
          hint: watchHint,
          next: watchHint,
        };
  }

  /** 连看聚合：把多次单窗结果合成一条观察。 */
  function aggregateBinge(windows) {
    const rows = (Array.isArray(windows) ? windows : []).filter(Boolean);
    const last = rows.at(-1) ?? {};
    const first = rows[0] ?? {};
    const segments = rows.flatMap(row => row.audio?.segments ?? []);
    const text = segments.map(row => row.text).join(' ').slice(0, 6000);
    const frames = rows.flatMap(row => row.frames?.items ?? []);
    const sources = [...new Set(rows.map(row => row.audio?.textSource).filter(Boolean))];
    const textSource = sources.length === 1 ? sources[0] : (sources.length ? 'mixed' : 'unavailable');
    return {
      ok: true,
      available: rows.some(row => row.available),
      bvid: last.bvid ?? first.bvid ?? '',
      cid: last.cid ?? first.cid ?? null,
      page: last.page ?? 1,
      pageCount: last.pageCount ?? 1,
      title: last.title ?? first.title ?? '',
      owner: last.owner ?? first.owner ?? '',
      durationSeconds: last.durationSeconds ?? first.durationSeconds ?? 0,
      from: first.from ?? 0,
      to: last.to ?? 0,
      nextFrom: last.nextFrom ?? null,
      done: last.done === true,
      resumed: first.resumed === true,
      summaries: rows.map(row => row.summary).filter(Boolean),
      windows: rows.map(row => ({
        from: row.from, to: row.to, available: row.available, done: row.done,
        textSource: row.audio?.textSource ?? null, chars: row.audio?.chars ?? 0,
        segments: row.audio?.segments?.length ?? 0, frames: row.frames?.items?.length ?? 0,
        framesRoute: row.frames?.route ?? null, reason: row.reason ?? null,
      })),
      audio: { route: 'binge', textSource, segments, text, chars: text.length, verdict: 'ok', windows: rows.length },
      frames: {
        route: last.frames?.route ?? null,
        textRisk: last.frames?.textRisk ?? null,
        cuts: rows.reduce((n, row) => n + (row.frames?.cuts ?? 0), 0),
        count: rows.reduce((n, row) => n + (row.frames?.count ?? 0), 0),
        items: frames,
        reason: null,
      },
      budget: {
        ...(last.budget ?? {}),
        requests: rows.reduce((n, row) => n + (row.budget?.requests ?? 0), 0),
        windows: rows.length,
      },
      elapsedMs: rows.reduce((n, row) => n + (row.elapsedMs ?? 0), 0),
      items: rows.flatMap(row => row.items ?? []).slice(0, 8),
      video: last.video ?? null,
      limitation: '连看模式在一次调用里最多读几段；每段都只是抽样，未覆盖部分仍不算看过。',
      hint: last.done
        ? '这条视频/这一 P 已经读到结尾了。'
        : (last.nextPage
          ? `下一 P 是「${last.nextPage.title || '下一集'}」，调用时传 page=${last.nextPage.page}。`
          : `本次连看到 ${last.to ?? 0} 秒；继续看请再调用（不传 from 会接着读）。`),
    };
  }
  const service = {
    name: BILIBILI_SERVICE,
    version: '0.3.16',

    // ---- 只读摘要（Autonomy 的 dshai_status 与 BrainMem 的 reflection_context 用它）----
    async summary() {
      const state = await readState();
      return {
        observationCount: state.observations.length,
        draftCount: state.drafts.length,
        quota: quotaForToday(state),
        readHourly,
        readDaily,
        traffic: state.traffic ?? null,
        lastObservation: state.observations.at(-1) ?? null,
        counts: { observations: state.observations.length, drafts: state.drafts.length },
        migratedFrom: state.migratedFrom ? { sha256: state.migratedFrom.sha256, at: state.migratedFrom.at } : null,
      };
    },

    async quota() {
      return quotaForToday(await readState());
    },

    // 视频内容理解的自检：ffmpeg / ASR 模型 / 视觉通道 / 缓存目录。
    // 只读本机文件状态，不联网、不写数据；供工具结果与设置页排障。
    async mediaStatus() {
      const [ff, asr] = await Promise.all([media.toolInfo(), media.asrReady()]);
      let progress = {};
      try { progress = (await readState())?.media?.progress ?? {}; } catch { progress = {}; }
      return {
        ffmpeg: ff.ffmpeg.ok === true,
        ffmpegInfo: {
          path: ff.ffmpeg.path,
          source: ff.ffmpeg.source,
          version: ff.ffmpeg.version,
          error: ff.ffmpeg.error ?? null,
          ffprobePath: ff.ffprobe.path,
          ffprobeSource: ff.ffprobe.source,
        },
        installHint: ff.ffmpeg.ok ? null : ff.installHint,
        asr: asr.ok
          ? { ok: true, engine: 'sherpa-onnx/sense-voice-int8', vad: asr.vad === true, diarization: ff.diarization }
          : { ok: false, reason: asr.reason, diarization: ff.diarization },
        vision: vision.status(),
        dirs: media.dirs,
        video: {
          route: 'scene-cuts',
          enabled: mediaConfig?.videoFrames !== false,
          maxBytes: Number(mediaConfig?.videoMaxBytes) || 0,
          frameWidth: Number(mediaConfig?.frameWidth) || 0,
        },
        limits: {
          wallMs: Number(mediaConfig?.wallMs) || 0,
          maxMediaSeconds: Number(mediaConfig?.maxMediaSeconds) || 0,
          frameMax: Number(mediaConfig?.frameMax) || 0,
        },
        speechGuard: 'acoustic-first + duplicate-text',
        cache: await media.cacheStats().catch(() => null),
        progress: Object.keys(progress).length,
      };
    },

    async lastObservation() {
      return lastObservationImpl();
    },

    // 只读能力目录 + Policy 状态；真正的开关修改留给设置页的已认证用户入口。
    async capabilities() {
      if (!operations) {
        return {
          policy: { status: 'disabled' },
          items: listCapabilities().map(item => ({ ...item, effective: item.defaultState, effectiveSource: 'disabled' })),
        };
      }
      const listed = await operations.list();
      const effective = operations.policy?.effective;
      if (!effective) return listed;
      return {
        ...listed,
        items: listed.items.map(item => ({
          ...item,
          effective: effective.capabilities[item.id] ?? effective.categories[item.category] ?? 'deny',
          effectiveSource: effective.source,
        })),
      };
    },

    async policyStatus() {
      if (!operations?.policy) return { status: 'disabled', initialized: false, recoverable: false };
      return operations.policy.status();
    },

    async initializePolicy({ actor, policy, adminSession: adminToken } = {}) {
      if (!operations?.policy) throw new Error('Bilibili Policy 未启用');
      requireAdmin({ adminSession: adminToken ?? actor?.adminSession, actor });
      return operations.policy.initializePolicy({ actor: { kind: 'user', authenticated: true, id: 'bilibili-admin' }, policy });
    },

    async updatePolicy({ capabilityId, state, actor, adminSession: adminToken } = {}) {
      if (!operations?.policy) throw new Error('Bilibili Policy 未启用');
      requireAdmin({ adminSession: adminToken ?? actor?.adminSession, actor });
      return operations.policy.updateCapability(capabilityId, state, { actor: { kind: 'user', authenticated: true, id: 'bilibili-admin' } });
    },

    async recoverPolicy({ mode, confirm, actor, adminSession: adminToken } = {}) {
      if (!operations?.policy) throw new Error('Bilibili Policy 未启用');
      requireAdmin({ adminSession: adminToken ?? actor?.adminSession, actor });
      return operations.policy.recoverPolicy({ actor: { kind: 'user', authenticated: true, id: 'bilibili-admin' }, mode, confirm });
    },

    // ---- 手动观察（dshai_swim 工具；用户直接发起，保持旧契约）----
    // P1-A: an Agent-triggerable read still needs the same content permission as
    // the scheduled path. The check happens before any network call.
    async swim({ count = 3, signal, actor } = {}) {
      const caller = toCaller(actor);
      return runCapability('feed.popular.read', { count, signal, actor }, caller, readContext(caller), async () => {
        await requireContent('手动浏览热门列表');
        const filters = await filtersOf();
        return swim({
          count, method: 'manual', client, fishName, signal: withRunSignal(signal),
          afterObserve: handOffManual, filterVideos: filterVideos(filters),
        });
      });
    },

    // ---- 定时观察（Autonomy 调度器调用；自主访问必须持有当前运行会话的内容许可）----
    async observePopular({ count = 3, method = 'scheduled', signal, handOff = true, actor } = {}) {
      const caller = toCaller(actor);
      return runCapability('feed.popular.read', { count, method, signal, handOff, actor }, caller, readContext(caller), async () => {
        // Any observePopular path is a network read: manual callers (business services
        // holding ctx.get('bilibili')) must also pass the content permission check.
        await requireContent('观察热门列表');
        const filters = await filtersOf();
        const result = await swim({
          count, method, client, fishName, signal: withRunSignal(signal),
          afterObserve: handOff ? handOffManual : null,
          filterVideos: filterVideos(filters),
        });
        return {
          videos: result.videos, observedAt: result.observedAt, method,
          filtered: result.filtered, limitation: result.limitation,
        };
      });
    },

    async readVideo(args = {}) {
      const caller = toCaller(args.actor);
      return runCapability('video.read', args, caller, readContext(caller), async () => {
        // P1-A: reading one video is also a network read; permission first.
        await requireContent('读取视频详情');
        const filters = await filtersOf();
        return readVideoImpl({ ...args, client, filterVideo: filterOne(filters), signal: withRunSignal(args.signal) });
      });
    },

    // ---- Phase 2 只读能力：发现 / 字幕 / 弹幕与评论 ----
    // 三者都先过内容许可，再走 client 的预算与风控；Agent 工具只调用这里，不直接联网。
    async discover({ keyword, limit = 5, order = 'totalrank', signal, actor } = {}) {
      const caller = toCaller(actor);
      return runCapability('video.search', { keyword, limit, order, signal, actor }, caller, readContext(caller), async () => {
      const word = String(keyword ?? '').trim().slice(0, 80);
      if (!word) {
        const error = new Error('搜索关键词不能为空');
        error.code = 'DISCOVER_KEYWORD_REQUIRED';
        throw error;
      }
      await requireContent('搜索视频');
      const state = await readState();
      const size = Math.max(1, Math.min(10, Math.floor(Number(limit) || 5)));
      const callSignal = withRunSignal(signal);
      const credentials = await contentCredentials(callSignal);
      const rows = await client.search(word, { limit: size, order, signal: callSignal, credentials });
      const ranked = rankCandidates(rows, policyFromFilters(state.filters), {
        limit: size,
        seen: state.observations.map(row => row.bvid),
      });
      return {
        keyword: word,
        items: ranked.items.map(item => ({
          bvid: item.bvid,
          title: item.title,
          owner: item.owner.name,
          ownerMid: item.owner.mid,
          category: item.tname,
          durationSeconds: item.duration,
          stats: item.stats,
          score: item.score,
          reasons: item.reasons,
          url: `https://www.bilibili.com/video/${item.bvid}`,
        })),
        // 被规则挡下的条目只回报规则代码与原因，不把整条内容再送进模型。
        blocked: ranked.blocked.map(row => ({
          bvid: row.bvid, code: row.code, reason: row.reason, unknown: row.unknown === true,
        })),
        filtered: ranked.blocked.length,
      };
      });
    },

    async readSubtitles({ bvid, cid, from = 0, to = null, maxChars = 4000, full = false, signal, actor } = {}) {
      const caller = toCaller(actor);
      return runCapability('video.subtitles', { bvid, cid, from, to, maxChars, full, signal, actor }, caller, readContext(caller), async () => {
      await requireContent('读取字幕');
      const callSignal = withRunSignal(signal);
      const credentials = await contentCredentials(callSignal);
      const id = String(bvid ?? '').trim();
      if (!/^BV[A-Za-z0-9]{10}$/.test(id)) {
        const error = new Error('只支持合法格式的 BV 号');
        error.code = 'SUBTITLE_BVID_INVALID';
        throw error;
      }
      let pageCid = Number(cid) || 0;
      let duration = 0;
      if (!pageCid) {
        const video = await client.view(id, callSignal);
        filterOne(await filtersOf())(video);
        pageCid = Number(video?.cid) || 0;
        duration = Number(video?.durationSeconds) || 0;
      }
      if (!pageCid) {
        return {
          available: false, bvid: id, cid: null, lang: null, items: [], truncated: false,
          total: 0, nextFrom: null, reason: 'SUBTITLE_CID_REQUIRED',
        };
      }
      const page = await client.player(id, pageCid, callSignal, credentials);
      const track = pickSubtitleTrack(page?.subtitles);
      if (!track) {
        return {
          available: false, bvid: id, cid: pageCid, lang: null, items: [], truncated: false,
          total: 0, durationSeconds: duration || page?.duration || 0, nextFrom: null, reason: 'SUBTITLE_EMPTY',
        };
      }
      const body = await client.subtitleBody(track.url, withRunSignal(signal));
      const normalized = normalizeSubtitleBody(body, { lang: track.lan });
      const start = Math.max(0, Number(from) || 0);
      const end = to == null ? Number.POSITIVE_INFINITY : Math.max(start, Number(to) || 0);
      // full=true 是插件内部/显式工具参数：返回全部字幕正文，不做 12,000 字上限。
      const cap = full === true ? Number.POSITIVE_INFINITY : Math.max(500, Math.min(12000, Number(maxChars) || 4000));
      const items = [];
      let chars = 0;
      let truncated = normalized.truncated;
      for (const row of normalized.items) {
        if (row.to < start || row.from > end) continue;
        if (chars + row.text.length > cap) { truncated = true; break; }
        chars += row.text.length;
        items.push({ from: row.from, to: row.to, text: row.text });
      }
      // 处理 ③：把"下次从哪继续"显式返回，cognition 侧靠它记录阅读进度。
      // 只有真的被截断才有"下次"；区间读到头（truncated=false）就不该留下续读点。
      const nextFrom = truncated && items.length > 0 ? items[items.length - 1].to : null;
      return {
        available: items.length > 0,
        bvid: id,
        cid: pageCid,
        lang: track.lan,
        langDoc: track.lanDoc,
        source: 'official',
        durationSeconds: duration || page?.duration || 0,
        total: normalized.items.length,
        items,
        truncated,
        nextFrom,
        reason: items.length ? null : 'SUBTITLE_RANGE_EMPTY',
      };
      });
    },

    async readAudience({ bvid, cid, aid, danmakuLimit = 2000, commentLimit = 8, signal, actor } = {}) {
      const caller = toCaller(actor);
      return runCapability('video.audience', { bvid, cid, aid, danmakuLimit, commentLimit, signal, actor }, caller, readContext(caller), async () => {
      await requireContent('读取弹幕与评论');
      const callSignal = withRunSignal(signal);
      const credentials = await contentCredentials(callSignal);
      const id = String(bvid ?? '').trim();
      if (!/^BV[A-Za-z0-9]{10}$/.test(id)) {
        const error = new Error('只支持合法格式的 BV 号');
        error.code = 'AUDIENCE_BVID_INVALID';
        throw error;
      }
      let pageCid = Number(cid) || 0;
      let pageAid = Number(aid) || 0;
      let duration = 0;
      if (!pageCid || !pageAid) {
        const video = await client.view(id, callSignal);
        filterOne(await filtersOf())(video);
        pageCid = pageCid || Number(video?.cid) || 0;
        pageAid = pageAid || Number(video?.aid) || 0;
        duration = Number(video?.durationSeconds) || 0;
      }
      if (!pageCid) {
        return {
          bvid: id, cid: null, aid: pageAid || null, available: false,
          danmaku: { total: 0, sampled: 0, truncated: false, topWords: [], peaks: [], samples: [] },
          comments: { items: [], truncated: false }, reason: 'AUDIENCE_CID_REQUIRED',
        };
      }
      const xml = await client.danmakuXml(pageCid, callSignal, credentials);
      const parsed = parseDanmakuXml(xml, {
        maxItems: Math.max(1, Math.min(50_000, Math.floor(Number(danmakuLimit) || 2000))),
      });
      const stats = danmakuStats(parsed.items, { duration, topN: 8, peaks: 3 });
      const comments = pageAid
        ? await client.commentsMain(pageAid, { ps: Math.max(1, Math.min(20, Number(commentLimit) || 8)), signal: callSignal, credentials })
        : [];
      return {
        bvid: id,
        cid: pageCid,
        aid: pageAid || null,
        available: parsed.total > 0 || comments.length > 0,
        danmaku: {
          total: parsed.total,
          sampled: parsed.items.length,
          truncated: parsed.truncated,
          topWords: stats.topWords,
          peaks: stats.peaks,
          samples: parsed.items.slice(0, 8).map(row => ({ time: row.time, text: row.text.slice(0, 60) })),
        },
        comments: {
          items: comments.map(row => ({
            author: row.author, text: row.text, like: row.like,
          })),
          truncated: comments.length >= Math.max(1, Math.min(20, Number(commentLimit) || 8)),
        },
        reason: null,
      };
      });
    },

    // ---- 视频内容理解（v0.3.18）：先侦察、再转写、最后才看图 ----
    // 三条借鉴来的原则（2026-11-25 参考本地 refs 里的 xinhailaopo/video-watch-plus、
    // ZTR66/dsh-omni、SAOS-3624/dsh-video-storyboard）：
    //  ① 没有语音就不转写（避免 ASR 用模板句填空）；
    //  ② 互不重叠的时间窗出现相同文本 → 判为幻觉，不采信；
    //  ③ 低清画面里的文字不可信（sprite 路线默认不转述文字）。
    // 同时保留窗口续读（nextFrom）与人工时长限额（maxMediaSeconds，模型不能自己提）。
    async watchVideo({
      bvid, cid, page = 1, from, seconds = 180, frames = true, mode = 'auto', textSource = 'auto',
      binge = false, maxWindows = 4, diarize = false, quality = null, lyrics = false, profile = true, asrEngine = 'sensevoice', stems = false, events = false, emotionModel = 'sensevoice', readText = false, segmented = false, autoNextPage = false, maxPages = 3, actor, signal,
    } = {}) {
      const caller = toCaller(actor);
      const pagesLimit = autoNextPage ? Math.max(1, Math.min(3, Number(maxPages) || 3)) : 1;
      return runCapability('video.media', {
        bvid, cid, page, from, seconds, frames, mode, textSource, binge, maxWindows, diarize, quality, lyrics, profile, asrEngine, stems, events, emotionModel, readText, segmented, autoNextPage, maxPages, actor,
      }, caller, readContext(caller), async () => {
        const pageResults = [];
        let currentPage = page;
        let currentFrom = from;
        for (let p = 0; p < pagesLimit; p += 1) {
          const windows = [];
          if (!binge) {
            const res = await watchWindowOnce({ bvid, cid, page: currentPage, from: currentFrom, seconds, frames, mode, textSource, diarize, quality, lyrics, profile, asrEngine, stems, events, emotionModel, readText, segmented, actor, signal });
            windows.push(res);
          } else {
            const limit = Math.max(1, Math.min(6, Math.floor(Number(maxWindows) || 4)));
            let cursor = currentFrom;
            for (let i = 0; i < limit; i += 1) {
              const res = await watchWindowOnce({ bvid, cid, page: currentPage, from: cursor, seconds, frames, mode, textSource, diarize, quality, lyrics, profile, asrEngine, stems, events, emotionModel, readText, segmented, actor, signal });
              windows.push(res);
              if (!res.available || res.done || res.nextFrom == null) break;
              if (res.budget?.over) break;
              cursor = res.nextFrom;
            }
          }
          const pageResult = binge ? aggregateBinge(windows) : windows[0];
          pageResults.push({ page: currentPage, result: pageResult });
          if (!autoNextPage || !pageResult.done || !pageResult.nextPage) break;
          currentPage = pageResult.nextPage.page;
          currentFrom = 0;
        }
        if (pageResults.length === 1) return pageResults[0].result;
        const last = pageResults[pageResults.length - 1];
        const pageSummary = row => {
          if (row.result.summary) return row.result.summary;
          const linesText = (row.result.summaries || []).map(s => s.line).filter(Boolean);
          return { range: `P${row.page}`, labels: [], highlights: [], line: linesText.join('；').slice(0, 500) };
        };
        return {
          ...last.result,
          pages: pageResults.map(row => ({ page: row.page, title: row.result.title, done: row.result.done, to: row.result.to, summary: pageSummary(row), text: String(row.result.audio?.text ?? '').slice(0, 300) })),
          summaries: pageResults.map(row => pageSummary(row)),
          pagesRemaining: Math.max(0, (Number(last.result.pageCount) || 0) - pageResults[pageResults.length - 1].page),
          hint: (() => {
            if (last.result.nextPage) {
              return `本次连读 ${pageResults.length} 个 P；还有 P${last.result.nextPage.page}「${last.result.nextPage.title || ''}」，可传 page=${last.result.nextPage.page} 继续（不必从 P1 重来）。`;
            }
            const lastPage = pageResults[pageResults.length - 1].page;
            const remaining = (Number(last.result.pageCount) || 0) - lastPage;
            if (remaining > 0) {
              return `当前读到 P${lastPage}（未到结尾）；后面还有 ${remaining} 个 P，读完可传 page=${lastPage + 1} 继续，不必从 P1 重来。`;
            }
            return last.result.hint;
          })(),
        };
      });
    },
    // ---- UP 主视频列表：只读公开元数据；不新增 Agent 工具，供 Autonomy/其他业务层调用 ----
    async listUserVideos({ mid, limit = 20, order = 'pubdate', signal, actor } = {}) {
      const caller = toCaller(actor);
      return runCapability('user.videos.read', { mid, limit, order, signal, actor }, caller, readContext(caller), async () => {
      await requireContent('读取 UP 主视频列表');
      const id = String(mid ?? '').trim();
      if (!/^\d{1,20}$/.test(id)) {
        const error = new Error('mid 必须是纯数字');
        error.code = 'USER_VIDEOS_MID_INVALID';
        throw error;
      }
      const callSignal = withRunSignal(signal);
      const credentials = await contentCredentials(callSignal);
      const size = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
      const rows = await client.listUserVideos(id, {
        limit: size, order: ['pubdate', 'click'].includes(order) ? order : 'pubdate',
        signal: callSignal, credentials,
      });
      const evaluated = filterVideos(await filtersOf())(rows);
      return {
        mid: id,
        order: ['pubdate', 'click'].includes(order) ? order : 'pubdate',
        items: evaluated.allowed,
        filtered: evaluated.blocked.length,
        url: `https://space.bilibili.com/${id}/video`,
      };
      });
    },

    // ---- 用户内容限制（只有已认证用户可修改；Agent 只能读）----
    async getFilters() {
      return filtersOf();
    },

    async setFilters({ filters, actor, reason = '', adminSession: adminToken } = {}) {
      requireAdmin({ adminSession: adminToken ?? actor?.adminSession, actor });
      const next = normalizeFilters(filters);
      const updated = await updateState(state => {
        state.filters = {
          ...next,
          updatedAt: new Date().toISOString(),
          updatedBy: String(actor?.id || 'dashboard-session').slice(0, 40),
        };
        return state.filters;
      });
      return { filters: updated, note: String(reason || '').slice(0, 200) };
    },

    // 旧 allowlist 显式切换为“仅排序”：保留原 include 列表，不删除用户配置。
    async setFilterMode({ mode, actor, reason = '', adminSession: adminToken } = {}) {
      requireAdmin({ adminSession: adminToken ?? actor?.adminSession, actor });
      if (!['off', 'deny', 'allow'].includes(mode)) {
        const error = new Error('mode 必须是 off / deny / allow');
        error.code = 'FILTER_MODE_INVALID';
        throw error;
      }
      const current = await filtersOf();
      const updated = await updateState(state => {
        state.filters = {
          ...normalizeFilters({ ...current, enabled: mode !== 'off', mode }),
          updatedAt: new Date().toISOString(),
          updatedBy: String(actor?.id || 'dashboard-session').slice(0, 40),
        };
        return state.filters;
      });
      return { filters: updated, note: String(reason || '').slice(0, 200) };
    },

    // ---- 草稿：只存本地 ----
    async listDrafts() { return listDraftsImpl(); },
    async draftComment(args = {}) { return draftCommentImpl(args); },

    // ---- 跨插件测试数据清理（Autonomy 协调，按 owner 分派到本插件）----
    async testRecordList() {
      return listTestRecords(await readState());
    },

    async cleanTestRecord(args = {}) {
      return cleanTest(args);
    },

    // ---- 账号授权 / 运行会话许可 / 登录状态机（Step 4 UI 通过服务调用接入）----
    async accessState() {
      return accountOf().accessState();
    },

    async requestAccess(args = {}) {
      requireAdmin({ adminSession: args?.adminSession ?? args?.actor?.adminSession, actor: args?.actor });
      return accountOf().requestAccess(args);
    },

    async approveAccess(args = {}) {
      requireAdmin({ adminSession: args?.adminSession ?? args?.actor?.adminSession, actor: args?.actor });
      return accountOf().approveAccess(args);
    },

    async denyAccess(args = {}) {
      requireAdmin({ adminSession: args?.adminSession ?? args?.actor?.adminSession, actor: args?.actor });
      return accountOf().denyAccess(args);
    },

    async revokeAccess(args = {}) {
      requireAdmin({ adminSession: args?.adminSession ?? args?.actor?.adminSession, actor: args?.actor });
      return accountOf().revokeAccess();
    },

    async loginStatus() {
      return accountOf().loginStatus();
    },

    async startLogin(args = {}) {
      requireAdmin({ adminSession: args?.adminSession ?? args?.actor?.adminSession, actor: args?.actor });
      const fresh = args?.fresh === true;
      const before = await accountOf().loginStatus();
      // 未确认换号时：waiting/scanned 直接复用；success 不回二维码、不隐式换号。
      if (!fresh && (before?.status === 'waiting' || before?.status === 'scanned')) {
        return accountOf().startLogin({ fresh: false });
      }
      // 严格版 A：重新登录/换号先立即退出旧账号（取消会话、撤销访问、清本地凭证），
      // 再生成新二维码；新码生成失败也保持未登录，不恢复旧账号。
      // 先同步撤销旧 intent 并失败关闭旧会话：即使 logout 失败或卡住，
      // 旧账号即使仍显示登录成功，旧 grant 也不能靠新 intent 继续发送。
      socialRevoked = true;
      operations?.revokeIntents?.();
      await accountOf().logout();
      buvidAttempted = false;
      autoGrantSuppressed = false;
      autoGrantedLoginId = null;
      if (social) social.revokeAll();
      return accountOf().startLogin({ ...args, fresh: true });
    },

    async pollLogin(id, args = {}) {
      requireAdmin({ adminSession: args?.adminSession ?? args?.actor?.adminSession, actor: args?.actor });
      const before = await accountOf().loginStatus();
      const result = await accountOf().pollLogin(id);
      if (result?.status === 'success') {
        // 只接受“当前会话 + 当前登录 UID”的成功结果；迟到会话不得签发授权。
        const beforeId = before?.id ?? before?.login?.id ?? null;
        if (beforeId && (beforeId !== result.id || id !== result.id)) return { ...result, stale: true, autoGrant: null };
        // 新登录会话开始，解除上一会话的撤销失败关闭标记。
        socialRevoked = false;
        buvidAttempted = false;
        // 只签发授权，不建 intent、不发送：是否行动仍由 Autonomy 决定。
        const ownerBootstrap = await bootstrapOwnerBinding(result, { sessionId: result.id });
        const autoGrant = await autoGrantFromLogin(result, { sessionId: result.id });
        return { ...result, ownerBootstrap, autoGrant };
      }
      return result;
    },

    async cancelLogin(id, args = {}) {
      requireAdmin({ adminSession: args?.adminSession ?? args?.actor?.adminSession, actor: args?.actor });
      return accountOf().cancelLogin(id);
    },

    async logout(args = {}) {
      requireAdmin({ adminSession: args?.adminSession ?? args?.actor?.adminSession, actor: args?.actor });
      runController.abort(new Error('logout'));
      runController = new AbortController();
      buvidAttempted = false;
      // 先同步撤销旧 intent 并失败关闭社交发送，再等待异步登出清理。
      // 这样 logout 抛错或挂起时，旧凭证和新 intent 都不能继续使用。
      socialRevoked = true;
      operations?.revokeIntents?.();
      const result = await accountOf().logout();
      // 登出即撤销全部 B 站操作权限；社交授权也一并失效，且下一次登录是一个新会话。
      autoGrantedLoginId = null;
      autoGrantSuppressed = false;
      if (social) social.revokeAll();
      return result;
    },

    // 用户的持续指令：“以后不要再申请，直到我解除”。只有已认证用户可设置/解除。
    async suppressRequests(args = {}) {
      requireAdmin({ adminSession: args?.adminSession ?? args?.actor?.adminSession, actor: args?.actor });
      return accountOf().suppressRequests(args);
    },

    async resumeRequests(args = {}) {
      requireAdmin({ adminSession: args?.adminSession ?? args?.actor?.adminSession, actor: args?.actor });
      return accountOf().resumeRequests(args);
    },

    // ---- 受控私信（F6）：用户签发/撤销，Autonomy 持有授权后调用；无 Agent 写工具 ----
    async socialStatus() {
      return socialStatusOf(await ensureSocial());
    },

    async socialBind({ ownerMid, selfMid, actor } = {}) {
      requireSocialUser(actor);
      const instance = await ensureSocial();
      const self = await currentSelfMid();
      if (selfMid != null && String(selfMid) !== self) {
        const error = new Error('绑定账号与当前登录账号不一致，请先退出登录再切换');
        error.code = 'SOCIAL_ACCOUNT_MISMATCH';
        throw error;
      }
      instance.bind({ ownerMid, selfMid: self });
      await persistSocial();
      return socialStatusOf(instance);
    },

    async socialGrant({ actor, scopes, ttlMs, capabilities, dailySendMax } = {}) {
      requireSocialUser(actor);
      const instance = await ensureSocial();
      const self = await currentSelfMid();
      const current = instance.status();
      if (!current.ownerMid || String(current.selfMid) !== self) {
        const error = new Error('请先绑定 ownerMid，并确认绑定账号与当前登录账号一致');
        error.code = 'SOCIAL_BINDING_REQUIRED';
        throw error;
      }
      const { grant } = instance.mint({
        actor, selfMid: self, scopes, ttlMs, capabilities,
        dailySendMax: dailySendMax ?? 0,
      });
      // 经认证用户显式重新授权后，新会话级失败关闭标记解除。
      socialRevoked = false;
      await persistSocial();
      return { grant, status: socialStatusOf(instance) };
    },

    async socialRevoke({ actor } = {}) {
      requireSocialUser(actor);
      // 紧急撤销：先同步让未使用的一次性 intent 失效并失败关闭发送，
      // 再做可能失败的异步清理；ensureSocial 失败时旧 grant 也不能继续使用。
      socialRevoked = true;
      operations?.revokeIntents?.();
      // 本登录会话内不再自动重授；只有重新扫码（新会话）才恢复默认授权。
      autoGrantSuppressed = true;
      const instance = await ensureSocial();
      const result = instance.revokeAll();
      return { ...result, status: socialStatusOf(instance) };
    },

    async socialSend({ intentId, text, intent, provenance = [], actor } = {}) {
      const caller = toCaller(actor);
      // 旧路径（没有 operations）保留原门禁，避免既有测试行为回归。
      if (!operations && actor?.kind !== 'autonomy') {
        const error = new Error('只有 Autonomy 可调用私信发送服务');
        error.code = 'SOCIAL_ACTOR_DENIED';
        throw error;
      }
      if (socialRevoked) {
        const error = new Error('本会话的私信发送已被登出或紧急撤销，必须先重新授权');
        error.code = 'SOCIAL_REVOKED';
        throw error;
      }
      const instance = await ensureSocial();
      const live = loginSnapshot();
      const status = socialStatusOf(instance);
      const context = {
        loggedIn: live.loggedIn,
        sessionId: live.sessionId,
        selfMid: status.selfMid,
        ownerMid: status.ownerMid,
        targetMid: status.ownerMid,
        contentProvenance: Array.isArray(provenance) ? provenance.slice(0, 20) : [],
        intent,
        caller,
      };
      return runCapability('dm.send', { intentId, text, actor, intent }, caller, context, async () => {
        requireSocialTransport(instance, 'send');
        const selfMid = await currentSelfMid();
        const result = await instance.sendAsGranted({ intentId, text, selfMid });
        await persistSocial();
        return { ...result, requestStats: instance.transportStats?.() ?? null };
      });
    },

    async socialReceive({ cursor = null, size = 20, actor, intent, intentId } = {}) {
      const caller = toCaller(actor);
      if (!operations && actor?.kind !== 'autonomy') {
        const error = new Error('只有 Autonomy 可调用私信接收服务');
        error.code = 'SOCIAL_ACTOR_DENIED';
        throw error;
      }
      if (operations && caller.kind !== 'autonomy' && !(caller.kind === 'owner-chat' && caller.trusted === true)) {
        const error = new Error('只有 Autonomy 或可信用户聊天可以读取私信');
        error.code = 'SOCIAL_ACTOR_DENIED';
        throw error;
      }
      if (socialRevoked) {
        const error = new Error('本会话的私信读取已被登出或紧急撤销，必须先重新授权');
        error.code = 'SOCIAL_REVOKED';
        throw error;
      }
      const instance = await ensureSocial();
      const live = loginSnapshot();
      const status = socialStatusOf(instance);
      const context = {
        loggedIn: live.loggedIn,
        sessionId: live.sessionId,
        selfMid: status.selfMid,
        ownerMid: status.ownerMid,
        targetMid: status.ownerMid,
        contentProvenance: ['owner-dm'],
        intent,
        caller,
      };
      return runCapability('dm.read', { cursor, size, actor, intentId }, caller, context, async () => {
        requireSocialTransport(instance, 'read');
        const selfMid = await currentSelfMid();
        const result = await instance.receiveAsGranted({ cursor, size, selfMid });
        return { ...result, requestStats: instance.transportStats?.() ?? null };
      });
    },

    async socialResolve({ intentId, status, actor, reason = '' } = {}) {
      requireSocialUser(actor);
      const instance = await ensureSocial();
      const result = instance.resolveManually(intentId, { status, actor, reason });
      await persistSocial();
      return result;
    },

    async socialArchive({ before, actor } = {}) {
      requireSocialUser(actor);
      const instance = await ensureSocial();
      const result = instance.archive({ before });
      await persistSocial();
      return result;
    },
  };

  return service;
}

