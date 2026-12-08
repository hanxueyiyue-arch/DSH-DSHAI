// 视频内容理解：音轨 → 本地语音转写（带时间戳）→ 关键帧 → 画面描述。
//
// 三条硬边界（都是踩过的坑）：
//  1. 只读：不登录、不发消息、不写别人的数据；音轨/图片/视频来自 B 站 CDN 白名单，不带 Cookie；
//  2. 外部进程一律子进程：ffmpeg / ffprobe / ASR worker 崩溃不会带走宿主（DSH）进程；
//  3. 模型与缓存都放在数据目录 DATA_DIR/media 下，不进插件包（插件升级不会删模型）。
//
// 两条"别被骗"的原则（2026-11-25 参考 xinhailaopo/video-watch-plus）：
//  - 没有语音时 ASR 会编模板句 → 先做声学侦察，detected=false 就不转写；
//  - 低分辨率缩略图里的文字不可信 → 视觉描述按路线降级，不允许模型"读"小字。
//
// 取帧两条路线（2026-11-25 参考 SAOS-3624/dsh-video-storyboard 与 ZTR66/dsh-omni）：
//  - video 路线：下最低码率视频流 → ffmpeg 镜头切点检测 → 切点处取帧（带时间码）；
//  - sprite 路线：B 站自带的 videoshot 雪碧图（不下载视频本体，480×270，约 8.3 秒一格）。
// 优先 video，失败或超预算时回退 sprite，并在结果里如实报告走了哪条。
import { spawn } from 'node:child_process';
import { existsSync, closeSync, openSync, readFileSync, writeFileSync, statSync, renameSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DATA_DIR, clipped, throwIfAborted } from './storage.js';
import { readSidx, planBlocks, rangeFetch } from './dash.js';
import { parseSceneTimes, pickSceneTimes, timecodeLabel, uniformTimes } from './scene.js';
import {
  CACHE_DEFAULT_MAX_AGE_MS, CACHE_DEFAULT_MAX_BYTES,
  freeBytes as freeBytesOf, pruneMedia, scanCache,
} from './cache-store.js';

export const MEDIA_DIR = join(DATA_DIR, 'media');
export const AUDIO_DIR = join(MEDIA_DIR, 'audio');
export const VIDEO_DIR = join(MEDIA_DIR, 'video');
export const FRAME_DIR = join(MEDIA_DIR, 'frames');
export const ASR_DIR = join(MEDIA_DIR, 'asr');
export const TMP_DIR = join(MEDIA_DIR, 'tmp');

export const ASR_MODEL_FILE = 'model.int8.onnx';
export const ASR_TOKENS_FILE = 'tokens.txt';

const AUDIO_MAX_BYTES = 120 * 1024 * 1024;
const SPRITE_MAX_BYTES = 12 * 1024 * 1024;
const VIDEO_MAX_BYTES = 64 * 1024 * 1024;
const ASR_TIMEOUT_MS = 300_000;
const FFMPEG_TIMEOUT_MS = 120_000;

const fileSize = async path => {
  try { return (await stat(path)).size; } catch { return 0; }
};

const probeDuration = async (ffprobePath, path, timeoutMs = 20_000, tmpDir = TMP_DIR) => {
  const out = await runProcess(ffprobePath, [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', path,
  ], { timeoutMs, tmpDir });
  const value = Number(String(out.stdout).trim());
  return Number.isFinite(value) && value > 0 ? value : 0;
};

/**
 * 跑一个外部命令，捕获 stdout/stderr。
 *
 * 不走管道：DSH 的沙箱禁止子进程用命名管道（Node 默认 stdio:'pipe' 会 EPERM），
 * 所以这里把子进程的输出直接重定向到临时文件，退出后再读回来。
 */
export function runProcess(command, args, { timeoutMs = 60_000, signal = null, env = null, cwd = null, maxOutput = 4 * 1024 * 1024, tmpDir = TMP_DIR } = {}) {
  return new Promise(async resolvePromise => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const outFile = join(tmpDir, `proc-${stamp}.out`);
    const errFile = join(tmpDir, `proc-${stamp}.err`);
    await mkdir(tmpDir, { recursive: true });
    let outFd = null;
    let errFd = null;
    try {
      outFd = openSync(outFile, 'w');
      errFd = openSync(errFile, 'w');
    } catch (error) {
      resolvePromise(Promise.reject(error));
      return;
    }
    let child;
    try {
      child = spawn(command, args, {
        cwd: cwd || undefined,
        env: env ? { ...process.env, ...env } : process.env,
        windowsHide: true,
        stdio: ['ignore', outFd, errFd],
      });
    } catch (error) {
      try { closeSync(outFd); closeSync(errFd); } catch { /* 忽略 */ }
      await rm(outFile, { force: true }).catch(() => undefined);
      await rm(errFile, { force: true }).catch(() => undefined);
      resolvePromise(Promise.reject(error));
      return;
    }
    let settled = false;
    const cleanup = async () => {
      try { closeSync(outFd); } catch { /* 已关闭 */ }
      try { closeSync(errFd); } catch { /* 已关闭 */ }
      const stdout = await readFile(outFile, 'utf8').catch(() => '');
      const stderr = await readFile(errFile, 'utf8').catch(() => '');
      await rm(outFile, { force: true }).catch(() => undefined);
      await rm(errFile, { force: true }).catch(() => undefined);
      return { stdout: stdout.slice(0, maxOutput), stderr: stderr.slice(0, maxOutput) };
    };
    const finish = async (error, payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      const captured = await cleanup();
      if (error) resolvePromise(Promise.reject(error)); else resolvePromise({ ...payload, ...captured });
    };
    const onAbort = () => {
      try { child.kill(); } catch { /* 进程可能已退出 */ }
      const error = new Error('请求已取消');
      error.name = 'AbortError';
      finish(error);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 忽略 */ }
      finish(Object.assign(new Error(`${command} 超时（${timeoutMs}ms）`), { code: 'PROCESS_TIMEOUT' }));
    }, Math.max(1000, Number(timeoutMs) || 60_000));
    timer.unref?.();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    child.on('error', error => finish(error));
    child.on('close', code => finish(null, { code }));
  });
}

/** 关键帧选择：把雪碧图上的秒数按窗口均匀取样，最多 maxFrames 张。 */
export function pickFrameTimes(times, from, to, maxFrames = 3) {
  const inside = (Array.isArray(times) ? times : [])
    .map((value, index) => ({ value: Number(value), index }))
    .filter(row => Number.isFinite(row.value) && row.value >= from && row.value <= to);
  if (inside.length === 0) return [];
  const want = Math.max(1, Math.min(6, Math.floor(Number(maxFrames) || 3)));
  if (inside.length <= want) return inside;
  const picked = [];
  const seen = new Set();
  for (let i = 0; i < want; i += 1) {
    const position = want === 1 ? 0 : Math.round((inside.length - 1) * (i / (want - 1)));
    const row = inside[position];
    if (row && !seen.has(row.index)) { seen.add(row.index); picked.push(row); }
  }
  return picked;
}

const WINDOWS_FONT = 'C\\:/Windows/Fonts/arial.ttf';

/** 帧上烧时间码（失败就退回不烧，不阻断取帧）。 */
export function stampFilter(at, width) {
  const label = timecodeLabel(at);
  const scale = `scale=${Math.max(160, Math.floor(width / 2) * 2)}:-2`;
  return `${scale},drawtext=fontfile='${WINDOWS_FONT}':text='${label.replace(':', '\\:')}':`
    + 'x=8:y=8:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=4';
}

/**
 * 解析外部工具路径：配置 → 插件 vendor → PATH。
 * 配置里写了绝对路径但文件不存在时，退回 vendor/PATH，并在结果里标 configMissing。
 */
export function resolveBinary(preferred, name, vendorDir = '') {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const value = String(preferred ?? '').trim();
  const hasSep = /[\\/]/.test(value);
  if (hasSep && existsSync(value)) return { path: value, source: 'config' };
  if (vendorDir) {
    const candidate = join(vendorDir, exe);
    if (existsSync(candidate)) return { path: candidate, source: 'vendor', configMissing: hasSep };
  }
  if (!hasSep && value) return { path: value, source: 'path' };
  if (hasSep) return { path: value, source: 'config', missing: true };
  return { path: name, source: 'path' };
}
export function createMedia({
  cacheDir = MEDIA_DIR,
  ffmpegPath = '',
  ffprobePath = '',
  vendorFfmpegDir = '',
  lyricsDir = '',
  lyricsScript = '',
  evidenceScript = '',
  whisperScript = '',
  eventsScript = '',
  stemsScript = '',
  emotionScript = '',
  emotionModelDir = '',
  emotionServerScript = '',
  emotionPort = 18082,
  lyricsModel = 'medium',
  nodePath = process.execPath,
  workerPath = '',
  sherpaDir = '',
  asrModelDir = ASR_DIR,
  vision = null,
  frameMax = 3,
  frameWidth = 640,
  sceneThreshold = 0.28,
  videoMaxBytes = VIDEO_MAX_BYTES,
  segmentMaxBytes = 128 * 1024 * 1024,
  videoTotalMaxBytes = 512 * 1024 * 1024,
  backgroundPrefetchBytes = 128 * 1024 * 1024,
  cacheMaxBytes = CACHE_DEFAULT_MAX_BYTES,
  cacheMaxAgeMs = CACHE_DEFAULT_MAX_AGE_MS,
  cacheMinFreeBytes = 512 * 1024 * 1024,
  log = () => {},
} = {}) {
  const mediaDir = resolve(cacheDir);
  const AUDIO = join(mediaDir, 'audio');
  const VIDEO = join(mediaDir, 'video');
  const FRAME = join(mediaDir, 'frames');
  const TMP = join(mediaDir, 'tmp');
  const run = (command, args, opts = {}) => runProcess(command, args, { ...opts, tmpDir: TMP });
  const ffmpeg = resolveBinary(ffmpegPath, 'ffmpeg', vendorFfmpegDir);
  const ffprobe = resolveBinary(ffprobePath, 'ffprobe', vendorFfmpegDir);
  const probe = path => probeDuration(ffprobe.path, path, 20_000, TMP);
  const heightOfDir = dir => Number((/(?:^|@)(\d{3,4})$/.exec(String(dir || '').split(/[\\/]/).pop() || '') || [])[1]) || 0;
  const diarizationDir = join(asrModelDir, 'diarization');

  const ready = { ffmpeg: null };

  async function checkFfmpeg() {
    if (ready.ffmpeg !== null) return ready.ffmpeg;
    try {
      const out = await run(ffmpeg.path, ['-hide_banner', '-version'], { timeoutMs: 15_000 });
      const versionMatch = String(out.stdout).match(/ffmpeg version (\S+)/i);
      ready.ffmpeg = {
        ok: out.code === 0 && Boolean(versionMatch),
        path: ffmpeg.path,
        source: ffmpeg.source,
        version: versionMatch ? versionMatch[1] : null,
        error: out.code === 0 ? null : clipped(out.stderr, 160),
      };
      if (!ready.ffmpeg.ok) log('ffmpeg 不可用：', clipped(out.stderr, 200));
    } catch (error) {
      ready.ffmpeg = { ok: false, path: ffmpeg.path, source: ffmpeg.source, version: null, error: clipped(error?.message, 160) };
      log('ffmpeg 启动失败：', clipped(error?.message, 200));
    }
    return ready.ffmpeg;
  }

  async function asrReady() {
    const model = join(asrModelDir, ASR_MODEL_FILE);
    const tokens = join(asrModelDir, ASR_TOKENS_FILE);
    const worker = workerPath;
    if (!worker || !existsSync(worker)) return { ok: false, reason: 'ASR_WORKER_MISSING' };
    if (!existsSync(model) || !existsSync(tokens)) return { ok: false, reason: 'ASR_MODEL_MISSING' };
    if (!sherpaDir || !existsSync(join(sherpaDir, 'node_modules', 'sherpa-onnx-node'))) {
      return { ok: false, reason: 'ASR_RUNTIME_MISSING' };
    }
    return {
      ok: true, model, tokens,
      vad: existsSync(join(asrModelDir, 'silero_vad.onnx')),
    };
  }

  async function videoReady() {
    return checkFfmpeg();
  }

  /**
   * 取音轨并转 16k 单声道 wav（按 bvid 缓存；时长对不上就重下）。
   */
  async function ensureAudio({ client, bvid, cid, durationSeconds = 0, signal, credentials = null } = {}) {
    throwIfAborted(signal);
    if (!(await checkFfmpeg()).ok) {
      const error = new Error('本机没有可用的 ffmpeg，无法转写视频音轨。安装：winget install Gyan.FFmpeg；或在 profile 里配置 ffmpegPath');
      error.code = 'FFMPEG_UNAVAILABLE';
      throw error;
    }
    const dir = join(AUDIO, cid ? `${bvid}@${cid}` : String(bvid));
    await mkdir(dir, { recursive: true });
    const m4s = join(dir, 'audio.m4s');
    const wav = join(dir, 'audio.wav');
    const expected = Number(durationSeconds) || 0;

    if (expected > 0 && (await fileSize(wav)) > 0) {
      const got = await probe(wav).catch(() => 0);
      if (got > 0 && Math.abs(got - expected) <= Math.max(5, expected * 0.02)) {
        return { wavPath: wav, seconds: got, cached: true, bytes: await fileSize(wav) };
      }
    }

    if (!(await fileSize(m4s))) {
      const page = await client.playurl(bvid, cid, signal, credentials);
      const track = page.audio?.[0];
      if (!track?.url) {
        const error = new Error('这个视频没有可下载的音轨（可能没有音频）');
        error.code = 'AUDIO_STREAM_MISSING';
        throw error;
      }
      await client.downloadMedia(track.url, {
        destPath: m4s, maxBytes: AUDIO_MAX_BYTES, signal, timeoutMs: 240_000,
      });
    }

    throwIfAborted(signal);
    const converted = await run(ffmpeg.path, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', m4s, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav,
    ], { timeoutMs: FFMPEG_TIMEOUT_MS, signal });
    if (converted.code !== 0) {
      const error = new Error(`音轨转码失败：${clipped(converted.stderr, 180)}`);
      error.code = 'AUDIO_CONVERT_FAILED';
      throw error;
    }
    const seconds = await probe(wav).catch(() => 0);
    return { wavPath: wav, seconds, cached: false, bytes: await fileSize(wav) };
  }

  /**
   * 取最低码率的视频流（video 路线用）。超预算抛 VIDEO_TOO_LARGE，由调用方回退 sprite。
   */
  /** 长视频：按 sidx 切 5 分钟块，Range 顺序下载 + manifest 断点续传；最后拼成 video.m4s。 */
  async function ensureSegmentedVideo({ track, dir, expected, signal, maxBytes = videoMaxBytes }) {
    const segDir = join(dir, 'segments');
    await mkdir(segDir, { recursive: true });
    const manifestPath = join(segDir, 'manifest.json');
    const initPath = join(segDir, 'init.bin');
    const outPath = join(dir, 'video.m4s');
    const sidx = await readSidx(track.url, { signal });
    if (!sidx || !sidx.refs.length) {
      const error = new Error('这个视频流没有 sidx，无法分段下载');
      error.code = 'VIDEO_NO_SIDX';
      throw error;
    }
    const bitrate = Number(track.bandwidth) || 0;
    const secondsPerBlock = bitrate > 0
      ? Math.max(60, Math.min(300, Math.floor((segmentMaxBytes * 8) / bitrate)))
      : 300;
    const blocks = planBlocks(sidx, { blockSeconds: secondsPerBlock, maxBlockBytes: segmentMaxBytes });
    const plannedBytes = blocks.reduce((n, b) => n + b.bytes, 0) + sidx.initEnd;
    if (plannedBytes > videoTotalMaxBytes) {
      const error = new Error(`分段后总量约 ${(plannedBytes / 1048576).toFixed(0)}MB，超过整片上限 ${(videoTotalMaxBytes / 1048576).toFixed(0)}MB`);
      error.code = 'VIDEO_TOO_LARGE';
      throw error;
    }
    let manifest = null;
    try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch { manifest = null; }
    const same = manifest
      && manifest.durationSeconds === Math.round(expected)
      && manifest.initEnd === sidx.initEnd
      && Array.isArray(manifest.blocks)
      && manifest.blocks.length === blocks.length;
    if (!same) {
      manifest = {
        version: 1, bvid: dir.split(/[\\/]/).pop(), durationSeconds: Math.round(expected),
        height: Number(track.height) || null, blockSeconds: secondsPerBlock,
        initEnd: sidx.initEnd, blocks: blocks.map(b => ({ ...b, file: `seg-${String(b.index).padStart(4, '0')}.m4s`, status: 'pending' })),
        complete: false, updatedAt: new Date().toISOString(),
      };
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    }
    if (!existsSync(initPath) || statSync(initPath).size !== sidx.initEnd) {
      const initBuf = await rangeFetch(track.url, 0, sidx.initEnd - 1, { signal });
      writeFileSync(initPath, initBuf);
    }
    const blockPath = (row) => join(segDir, row.file);
    for (const row of manifest.blocks) {
      if (row.status === 'done' && existsSync(blockPath(row))) continue;
      const buf = await rangeFetch(track.url, row.byteStart, row.byteEnd, { signal });
      writeFileSync(`${blockPath(row)}.part`, buf);
      await rm(blockPath(row), { force: true }).catch(() => undefined);
      renameSync(`${blockPath(row)}.part`, blockPath(row));
      row.status = 'done';
      row.savedBytes = buf.length;
      manifest.updatedAt = new Date().toISOString();
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    }
    manifest.complete = true;
    manifest.updatedAt = new Date().toISOString();
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    // 拼接 init + 所有块 → video.m4s（fMP4 片段可直接拼）
    const chunks = [readFileSync(initPath)];
    for (const row of manifest.blocks) chunks.push(readFileSync(blockPath(row)));
    const total = chunks.reduce((n, b) => n + b.length, 0);
    if (total > Math.max(maxBytes, Number(manifest.blocks.reduce((n, b) => n + b.bytes, 0)) + sidx.initEnd)) {
      const error = new Error('拼接后超过预算');
      error.code = 'VIDEO_TOO_LARGE';
      throw error;
    }
    writeFileSync(outPath, Buffer.concat(chunks));
    return { path: outPath, bytes: total, cached: false, height: Number(track.height) || null, requested: Number(track.height) || null, segmented: true, blocks: manifest.blocks.length, blockSeconds: secondsPerBlock };
  }
  /** 清掉某条视频已下载的视频块（看完或超预算时用）。 */
  async function purgeVideo({ bvid, cid = null } = {}) {
    const names = await readdir(VIDEO).catch(() => []);
    const removed = [];
    for (const name of names) {
      const matchesCid = cid
        ? (name === `${bvid}@${cid}` || name.startsWith(`${bvid}@${cid}@`))
        : false;
      if (name === String(bvid) || (cid ? matchesCid : name.startsWith(`${bvid}@`))) {
        await rm(join(VIDEO, name), { recursive: true, force: true }).catch(() => undefined);
        removed.push(name);
      }
    }
    return removed;
  }

  /** 只清“整块都已被看过、且不在当前窗口附近”的分段文件。 */
  async function purgeSegments({ bvid, cid = null, height, watched = [], keepFrom = 0, keepTo = 0 } = {}) {
    const h = Math.max(360, Math.min(1080, Number(height) || 720));
    const dir = join(VIDEO, cid ? `${bvid}@${cid}@${h}` : `${bvid}@${h}`);
    const segDir = join(dir, 'segments');
    const manifestPath = join(segDir, 'manifest.json');
    let manifest = null;
    try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch { return []; }
    const removed = [];
    for (const block of manifest.blocks ?? []) {
      if (block.status !== 'done') continue;
      const covered = watched.some(([a, b]) => Number(a) <= block.from + 0.5 && Number(b) >= block.to - 0.5);
      const outsideKeep = block.to < keepFrom || block.from > keepTo;
      if (!covered || !outsideKeep) continue;
      const file = join(segDir, block.file);
      await rm(file, { force: true }).catch(() => undefined);
      block.status = 'purged';
      removed.push(block.file);
    }
    if (removed.length) {
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
      // video.m4s 是整片副本；一旦有块被清，就删掉它，靠块重拼/重下。
      await rm(join(dir, 'video.m4s'), { force: true }).catch(() => undefined);
    }
    return removed;
  }
  const bgJobs = new Map();

  /** 真后台：只下当前窗口需要的块，返回窗口文件，其余块后台继续。 */
  async function ensureSegmentedBackground({ track, dir, expected, signal, windowFrom = 0, windowSeconds = expected }) {
    const segDir = join(dir, 'segments');
    await mkdir(segDir, { recursive: true });
    const manifestPath = join(segDir, 'manifest.json');
    const initPath = join(segDir, 'init.bin');
    const sidx = await readSidx(track.url, { signal });
    if (!sidx || !sidx.refs.length) {
      const error = new Error('这个视频流没有 sidx，无法分段后台');
      error.code = 'VIDEO_NO_SIDX';
      throw error;
    }
    const bitrate = Number(track.bandwidth) || 0;
    const secondsPerBlock = bitrate > 0 ? Math.max(60, Math.min(300, Math.floor((segmentMaxBytes * 8) / bitrate))) : 300;
    const blocks = planBlocks(sidx, { blockSeconds: secondsPerBlock, maxBlockBytes: segmentMaxBytes });
    const plannedBytes = blocks.reduce((n, b) => n + b.bytes, 0) + sidx.initEnd;
    if (plannedBytes > videoTotalMaxBytes) {
      const error = new Error(`分段后总量约 ${(plannedBytes / 1048576).toFixed(0)}MB，超过整片上限 ${(videoTotalMaxBytes / 1048576).toFixed(0)}MB`);
      error.code = 'VIDEO_TOO_LARGE';
      throw error;
    }
    let manifest = null;
    try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch { manifest = null; }
    const same = manifest && manifest.durationSeconds === Math.round(expected) && manifest.initEnd === sidx.initEnd
      && Array.isArray(manifest.blocks) && manifest.blocks.length === blocks.length;
    if (!same) {
      manifest = {
        version: 1, durationSeconds: Math.round(expected), height: Number(track.height) || null,
        blockSeconds: secondsPerBlock, initEnd: sidx.initEnd,
        blocks: blocks.map(b => ({ ...b, file: `seg-${String(b.index).padStart(4, '0')}.m4s`, status: 'pending' })),
        complete: false, updatedAt: new Date().toISOString(),
      };
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    }
    if (!existsSync(initPath) || statSync(initPath).size !== sidx.initEnd) {
      writeFileSync(initPath, await rangeFetch(track.url, 0, sidx.initEnd - 1, { signal }));
    }
    const blockPath = row => join(segDir, row.file);
    const ensureBlock = async (row, useSignal = null) => {
      if (row.status === 'done' && existsSync(blockPath(row))) return;
      const buf = await rangeFetch(track.url, row.byteStart, row.byteEnd, { signal: useSignal });
      writeFileSync(`${blockPath(row)}.part`, buf);
      await rm(blockPath(row), { force: true }).catch(() => undefined);
      renameSync(`${blockPath(row)}.part`, blockPath(row));
      row.status = 'done';
      row.savedBytes = buf.length;
      manifest.updatedAt = new Date().toISOString();
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    };
    const windowEnd = Math.max(windowFrom + 1, Number(windowFrom) + Number(windowSeconds));
    const needed = manifest.blocks.filter(row => row.from < windowEnd && row.to > windowFrom);
    if (!needed.length) needed.push(manifest.blocks[0]);
    const lastIndex = manifest.blocks.findIndex(row => row === needed[needed.length - 1]);
    if (lastIndex >= 0 && manifest.blocks[lastIndex + 1]) needed.push(manifest.blocks[lastIndex + 1]);
    for (const row of needed) await ensureBlock(row, signal);
    const first = needed[0];
    const last = needed[needed.length - 1];
    const windowPath = join(TMP, `bg-${dir.split(/[\\/]/).pop()}-${Math.round(first.from)}-${Math.round(last.to)}.m4s`);
    const parts = [readFileSync(initPath), ...needed.map(row => readFileSync(blockPath(row)))];
    writeFileSync(windowPath, Buffer.concat(parts));
    // 后台把剩下的块下完（同一目录只跑一个任务）
    if (!bgJobs.has(dir)) {
      const job = (async () => {
        for (const row of manifest.blocks) {
          if (row.status === 'done') continue;
          try { await ensureBlock(row, null); } catch { break; }
        }
      })().catch(() => undefined).finally(() => bgJobs.delete(dir));
      bgJobs.set(dir, job);
    }
    return {
      path: windowPath, bytes: parts.reduce((n, b) => n + b.length, 0), cached: false,
      height: Number(track.height) || null, requested: Number(track.height) || null,
      segmented: true, background: true, temp: true, segmentStart: first.from,
      blocksReady: needed.length, blocksTotal: manifest.blocks.length, blockSeconds: secondsPerBlock,
    };
  }
  /** 整条音轨只做一次说话人分离，缓存结果供所有窗口共用。 */
  async function diarizeFull({ bvid, cid, wavPath, signal } = {}) {
    const dir = join(mediaDir, 'diarization');
    await mkdir(dir, { recursive: true });
    const dest = join(dir, `${bvid}${cid ? `@${cid}` : ''}.json`);
    try {
      const cached = JSON.parse(readFileSync(dest, 'utf8'));
      if (cached && Array.isArray(cached.diarization)) return cached;
    } catch { /* 未缓存 */ }
    const pythonless = await run(nodePath, [
      workerPath, '--model', asrModelDir, '--wav', wavPath, '--diarize-only',
    ], { timeoutMs: 600_000, signal, maxOutput: 8 * 1024 * 1024, env: { DSHAI_SHERPA_DIR: sherpaDir } });
    if (pythonless.code !== 0) return null;
    const parsed = JSON.parse(String(pythonless.stdout).trim().split('\n').filter(Boolean).at(-1) || '{}');
    if (!Array.isArray(parsed.diarization)) return null;
    writeFileSync(dest, JSON.stringify(parsed), 'utf8');
    return parsed;
  }
  async function ensureVideo({ client, bvid, cid, durationSeconds = 0, signal, credentials = null, maxBytes = videoMaxBytes, maxHeight = 480, segmented = false, windowFrom = 0, windowSeconds = 0 } = {}) {
    throwIfAborted(signal);
    if (!(await checkFfmpeg()).ok) {
      const error = new Error('本机没有可用的 ffmpeg。安装：winget install Gyan.FFmpeg；或在 profile 里配置 ffmpegPath');
      error.code = 'FFMPEG_UNAVAILABLE';
      throw error;
    }
    const wanted = Math.max(360, Math.min(1080, Number(maxHeight) || 480));
    const dir = join(VIDEO, cid ? `${bvid}@${cid}@${wanted}` : `${bvid}@${wanted}`);
    const legacyDir = join(VIDEO, String(bvid));
    await mkdir(dir, { recursive: true });
    const dest = join(dir, 'video.m4s');
    const cacheDirs = wanted <= 480 ? [dir, legacyDir] : [dir];
    const expected = Number(durationSeconds) || 0;
    if (expected > 0) {
      for (const candidateDir of cacheDirs) {
        const candidate = join(candidateDir, 'video.m4s');
        if (!(await fileSize(candidate)) ) continue;
        const got = await probe(candidate).catch(() => 0);
        if (got > 0 && Math.abs(got - expected) <= Math.max(5, expected * 0.03)) {
          return { path: candidate, bytes: await fileSize(candidate), cached: true, height: heightOfDir(candidateDir) || wanted, requested: wanted };
        }
      }
    }
    const page = await client.playurl(bvid, cid, signal, credentials, { quality: wanted });
    const tracks = Array.isArray(page.video) ? page.video.filter(row => row?.url) : [];
    if (tracks.length === 0) {
      const error = new Error('这个视频没有可下载的视频流');
      error.code = 'VIDEO_STREAM_MISSING';
      throw error;
    }
    // 在 ≤ 请求清晰度里选最接近请求高度的一档，同高度取码率最低；请求 720/1080 时才会用高清流。
    const pool = tracks.filter(row => Number(row.height) > 0 && Number(row.height) <= wanted)
      .sort((a, b) => Number(b.height) - Number(a.height) || a.bandwidth - b.bandwidth);
    const track = pool[0] ?? tracks.slice().sort((a, b) => a.bandwidth - b.bandwidth)[0];
    const actualHeight = Number(track.height) || wanted;
    const estimateBytes = expected > 0 && track.bandwidth > 0
      ? Math.ceil((track.bandwidth / 8) * expected)
      : 0;
    if (expected > 300 && estimateBytes > backgroundPrefetchBytes) {
      return ensureSegmentedBackground({ track, dir, expected, signal, windowFrom, windowSeconds: windowSeconds || expected });
    }
    if (segmented && estimateBytes > maxBytes) {
      return ensureSegmentedVideo({ track, dir, expected, signal, maxBytes });
    }
    const free = await freeBytesOf(VIDEO);
    if (free !== null && estimateBytes > 0 && estimateBytes * 1.5 + cacheMinFreeBytes > free) {
      const error = new Error(`磁盘剩余 ${(free / 1048576).toFixed(0)}MB，不足以放约 ${(estimateBytes / 1048576).toFixed(0)}MB 的视频流`);
      error.code = 'VIDEO_NO_SPACE';
      throw error;
    }
    await client.downloadMedia(track.url, { destPath: dest, maxBytes: Math.max(maxBytes, backgroundPrefetchBytes), signal, timeoutMs: 300_000 });
    return { path: dest, bytes: await fileSize(dest), cached: false, height: actualHeight, requested: wanted };
  }

  /** 从整段 wav 里切出 [from, from+seconds] 的片段。 */
  async function slice({ wavPath, from = 0, seconds = 180, signal }) {
    await mkdir(TMP, { recursive: true });
    const start = Math.max(0, Number(from) || 0);
    const span = Math.max(1, Number(seconds) || 180);
    const dest = join(TMP, `seg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.wav`);
    const out = await run(ffmpeg.path, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-ss', String(start), '-t', String(span), '-i', wavPath,
      '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', dest,
    ], { timeoutMs: FFMPEG_TIMEOUT_MS, signal });
    if (out.code !== 0) {
      const error = new Error(`音轨切片失败：${clipped(out.stderr, 180)}`);
      error.code = 'AUDIO_SLICE_FAILED';
      throw error;
    }
    return dest;
  }

  /**
   * 本地 ASR：起一个独立的 node 子进程跑 sherpa-onnx（SenseVoice）。
   * worker 会先做声学侦察；没检出人声时返回 noSpeech=true，不产生任何文本。
   */
  async function transcribe({ wavPath, language = 'zh', threads = 4, signal, diarize = false }) {
    const usable = await asrReady();
    if (!usable.ok) {
      const error = new Error('本地语音识别还没装好（缺模型或运行库）');
      error.code = usable.reason;
      throw error;
    }
    const result = await run(nodePath, [
      workerPath, '--model', asrModelDir, '--wav', wavPath,
      '--lang', language, '--threads', String(Math.max(1, Math.min(8, Number(threads) || 4))),
      ...(diarize ? ['--diarize'] : []),
    ], {
      timeoutMs: ASR_TIMEOUT_MS, signal, maxOutput: 8 * 1024 * 1024,
      env: { DSHAI_SHERPA_DIR: sherpaDir },
    });
    if (result.code !== 0) {
      const error = new Error(`语音识别失败：${clipped(result.stderr || result.stdout, 800)}`);
      error.code = 'ASR_FAILED';
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(result.stdout.trim().split('\n').filter(Boolean).at(-1) || '{}');
    } catch {
      const error = new Error('语音识别输出无法解析');
      error.code = 'ASR_BAD_OUTPUT';
      throw error;
    }
    const segments = (Array.isArray(parsed.segments) ? parsed.segments : [])
      .map(row => ({
        from: Math.max(0, Number(row?.from) || 0),
        to: Math.max(0, Number(row?.to) || 0),
        text: clipped(row?.text, 500),
        speaker: typeof row?.speaker === 'string' ? row.speaker : null,
      }))
      .filter(row => row.text);
    return {
      segments,
      noSpeech: parsed.noSpeech === true,
      speech: parsed.speech && typeof parsed.speech === 'object' ? parsed.speech : null,
      speechVerdict: typeof parsed.speechVerdict === 'string' ? parsed.speechVerdict : null,
      speakers: Array.isArray(parsed.speakers) ? parsed.speakers : [],
      diarized: parsed.diarized === true,
      features: parsed.features && typeof parsed.features === 'object' ? parsed.features : null,
      audioSeconds: Number(parsed.audioSeconds) || 0,
      decodeMs: Number(parsed.decodeMs) || 0,
      emotion: parsed.emotion && typeof parsed.emotion === 'object' ? parsed.emotion : null,
      events: Array.isArray(parsed.events) ? parsed.events : (parsed.events && typeof parsed.events === 'object' ? parsed.events : null),
      vadError: typeof parsed.vadError === 'string' ? parsed.vadError : null,
      engine: 'sherpa-onnx/sense-voice-int8',
    };
  }

  /** 镜头切点检测：ffmpeg 看完整段（零 token），返回切点秒数。 */
  async function detectSceneCuts({ videoPath, from, to, signal, threshold = sceneThreshold }) {
    const start = Math.max(0, Number(from) || 0);
    const span = Math.max(1, Number(to) - start);
    const out = await run(ffmpeg.path, [
      '-hide_banner', '-nostats', '-loglevel', 'info',
      '-ss', String(start), '-t', String(span), '-i', videoPath,
      '-an', '-vf', `select='gt(scene,${Number(threshold) || 0.28})',showinfo`,
      '-f', 'null', '-',
    ], { timeoutMs: 180_000, signal, maxOutput: 16 * 1024 * 1024 });
    if (out.code !== 0) {
      throw Object.assign(new Error(`镜头检测失败：${clipped(out.stderr, 160)}`), { code: 'SCENE_DETECT_FAILED' });
    }
    // showinfo 的 pts_time 是相对 -ss 之后的偏移，加回窗口起点
    return parseSceneTimes(out.stderr).map(row => ({ at: +(row.at + start).toFixed(2), score: row.score }));
  }

  /** video 路线取帧：切点处取图，带时间码。 */
  /** 按时间取一帧（给说话人配画面用）。 */
  async function frameAt({ videoPath, at = 0, bvid = '', width = 640, signal, frameKey = '' } = {}) {
    const dir = join(FRAME, String(frameKey || bvid || 'video'));
    await mkdir(dir, { recursive: true });
    const dest = join(dir, `spk-${Math.round(Math.max(0, Number(at) || 0))}.jpg`);
    const out = await run(ffmpeg.path, [
      '-y', '-hide_banner', '-loglevel', 'error', '-ss', String(Math.max(0, Number(at) || 0)), '-i', videoPath,
      '-frames:v', '1', '-vf', `scale=${Math.max(320, Math.floor(width / 2) * 2)}:-2`, dest,
    ], { timeoutMs: 60_000, signal });
    return out.code === 0 ? dest : null;
  }
  async function sceneFrames({ videoPath, from = 0, to = 0, maxFrames = frameMax, signal, bvid = '', width = frameWidth, stamp = true, baseOffset = 0, frameKey = '' }) {
    throwIfAborted(signal);
    const start = Math.max(0, Number(from) || 0);
    const end = Math.max(start + 1, Number(to) || start + 1);
    const offset = Math.max(0, Number(baseOffset) || 0);
    const relStart = Math.max(0, start - offset);
    const relEnd = Math.max(relStart + 1, end - offset);
    let cuts = [];
    let sceneError = null;
    try {
      cuts = await detectSceneCuts({ videoPath, from: relStart, to: relEnd, signal });
    } catch (error) {
      sceneError = String(error?.message ?? error).slice(0, 120);
    }
    const picked = pickSceneTimes(cuts, relStart, relEnd, maxFrames)
      .map(row => ({ ...row, atFile: row.at, at: row.at + offset }));
    const dir = join(FRAME, String(frameKey || bvid || 'video'));
    await mkdir(dir, { recursive: true });
    const frames = [];
    for (const row of picked) {
      const dest = join(dir, `v-${Math.round(row.at)}.jpg`);
      const build = withStamp => (withStamp
        ? ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(row.atFile), '-i', videoPath,
          '-frames:v', '1', '-vf', stampFilter(row.at, width), dest]
        : ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(row.atFile), '-i', videoPath,
          '-frames:v', '1', '-vf', `scale=${Math.max(160, Math.floor(width / 2) * 2)}:-2`, dest]);
      let out = await run(ffmpeg.path, build(stamp), { timeoutMs: 60_000, signal });
      if (out.code !== 0 && stamp) out = await run(ffmpeg.path, build(false), { timeoutMs: 60_000, signal });
      if (out.code !== 0) continue;
      frames.push({ at: row.at, cut: row.cut, path: dest });
    }
    return { frames, cuts: cuts.length, sceneError };
  }

  /** sprite 路线取帧：B 站 videoshot 雪碧图（480×270，低清）。 */
  async function spriteFrames({ client, bvid, cid, from = 0, to = 0, signal, credentials = null, maxFrames = frameMax, frameKey = '' } = {}) {
    throwIfAborted(signal);
    if (!(await checkFfmpeg()).ok) return { frames: [], reason: 'FFMPEG_UNAVAILABLE' };
    const dir = join(FRAME, String(frameKey || bvid));
    await mkdir(dir, { recursive: true });
    const metaPath = join(dir, 'shot.json');
    let shot = null;
    try { shot = JSON.parse(await readFile(metaPath, 'utf8')); } catch { shot = null; }
    if (!shot || !Array.isArray(shot.images) || !Array.isArray(shot.times)) {
      const fresh = await client.videoshot(bvid, cid, signal, credentials);
      if (!fresh.images.length || !fresh.times.length) return { frames: [], reason: 'FRAME_INDEX_EMPTY' };
      const local = [];
      for (let i = 0; i < fresh.images.length; i += 1) {
        const dest = join(dir, `sprite-${i}.jpg`);
        if (!(await fileSize(dest))) {
          await client.downloadMedia(fresh.images[i], { destPath: dest, maxBytes: SPRITE_MAX_BYTES, signal, timeoutMs: 60_000 });
        }
        local.push(dest);
      }
      shot = { ...fresh, images: local };
      await writeFile(metaPath, JSON.stringify(shot), 'utf8');
    }
    const picked = pickFrameTimes(shot.times, Math.max(0, Number(from) || 0), Math.max(0, Number(to) || 0), maxFrames);
    const frames = [];
    for (const row of picked) {
      const cells = shot.cols * shot.rows;
      const spriteIndex = Math.floor(row.index / cells);
      const cell = row.index % cells;
      const x = (cell % shot.cols) * shot.cellWidth;
      const y = Math.floor(cell / shot.cols) * shot.cellHeight;
      const sprite = shot.images[spriteIndex];
      if (!sprite) continue;
      const dest = join(dir, `frame-${Math.round(row.value)}.jpg`);
      if (!(await fileSize(dest))) {
        const out = await run(ffmpeg.path, [
          '-y', '-hide_banner', '-loglevel', 'error', '-i', sprite,
          '-vf', `crop=${shot.cellWidth}:${shot.cellHeight}:${x}:${y}`, '-frames:v', '1', dest,
        ], { timeoutMs: 30_000, signal });
        if (out.code !== 0) continue;
      }
      frames.push({ at: row.value, cut: false, path: dest });
    }
    return { frames, reason: frames.length ? null : 'FRAME_RANGE_EMPTY', lowRes: true };
  }

  /** 关键帧描述：按路线选择提示词，低清路线明确禁止"读小字"。 */
  async function describeFrames({ frames = [], route = 'sprite', lowRes = false, context = {}, signal } = {}) {
    if (!vision || typeof vision.describe !== 'function') {
      return { items: [], reason: 'VISION_NOT_CONFIGURED' };
    }
    if (!frames.length) return { items: [], reason: 'NO_FRAMES' };
    const items = [];
    for (const frame of frames) {
      throwIfAborted(signal);
      try {
        const text = await vision.describe(frame.path, {
          ...context, at: frame.at, route, lowRes: lowRes || route === 'sprite',
        }, signal);
        const clean = clipped(text, 160);
        if (clean) items.push({ at: frame.at, text: clean, cut: frame.cut === true });
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
        return { items, reason: `VISION_FAILED:${clipped(error?.message, 80)}` };
      }
    }
    return { items, reason: items.length ? null : 'VISION_EMPTY' };
  }

  /** 缓存统计：各目录占用与最旧/最新时间，给自检用。 */
  async function cacheStats() {
    const scanned = await scanCache([AUDIO, VIDEO, FRAME]);
    const free = await freeBytesOf(mediaDir);
    return { ...scanned, freeBytes: free, maxBytes: cacheMaxBytes, maxAgeMs: cacheMaxAgeMs };
  }

  /** 磁盘余量（目标目录所在盘）。 */
  const diskFree = () => freeBytesOf(mediaDir);

  /**
   * 淘汰媒体缓存：按最久未用删整个 bvid 目录，保护当前正在用的 bvid 与最新目录。
   * 参考 SAOS-3624/dsh-video-storyboard 的 pruneMedia（mtime LRU + exclude + 保最新）。
   */
  async function pruneCache({ bvid = '' } = {}) {
    let exclude = [];
    if (bvid) {
      const names = name => name === String(bvid) || name.startsWith(`${bvid}@`);
      const [audioNames, videoNames, frameNames] = await Promise.all([
        readdir(AUDIO).catch(() => []),
        readdir(VIDEO).catch(() => []),
        readdir(FRAME).catch(() => []),
      ]);
      exclude = [
        ...audioNames.filter(names).map(name => join(AUDIO, name)),
        ...videoNames.filter(names).map(name => join(VIDEO, name)),
        ...frameNames.filter(names).map(name => join(FRAME, name)),
      ];
    }
    const result = await pruneMedia({
      dirs: [AUDIO, VIDEO, FRAME],
      maxBytes: cacheMaxBytes,
      maxAgeMs: cacheMaxAgeMs,
      exclude,
    });
    if (result.removed > 0) log(`缓存淘汰：删除 ${result.removed} 个目录，释放 ${(result.freedBytes / 1048576).toFixed(1)}MB`);
    return result;
  }
  async function cleanup(olderThanMs = 6 * 60 * 60 * 1000) {
    try {
      const rows = await readdir(TMP);
      const cutoff = Date.now() - olderThanMs;
      for (const name of rows) {
        const path = join(TMP, name);
        const info = await stat(path).catch(() => null);
        if (info && info.mtimeMs < cutoff) await rm(path, { force: true }).catch(() => undefined);
      }
    } catch { /* 清理失败不影响主流程 */ }
  }


  /** 音乐视频歌词：Demucs 分离人声 + faster-whisper（外部 Python 环境）。 */
  async function transcribeLyrics({ wavPath, workDir, signal = null } = {}) {
    const python = join(lyricsDir, 'venv', 'Scripts', 'python.exe');
    if (!existsSync(python) || !existsSync(lyricsScript)) {
      const error = new Error('歌词环境不可用（缺 python 或 lyrics.py）');
      error.code = 'LYRICS_UNAVAILABLE';
      throw error;
    }
    const modelsDir = join(lyricsDir, 'models');
    const out = await runProcess(python, [lyricsScript, wavPath, workDir, modelsDir, lyricsModel], {
      timeoutMs: 900_000, signal, maxOutput: 8 * 1024 * 1024, tmpDir: TMP,
    });
    if (out.code !== 0) {
      const error = new Error(`歌词转写失败：${clipped(out.stderr || out.stdout, 300)}`);
      error.code = 'LYRICS_FAILED';
      throw error;
    }
    try {
      return JSON.parse(String(out.stdout).trim().split('\n').filter(Boolean).at(-1) || '{}');
    } catch {
      const error = new Error('歌词输出无法解析');
      error.code = 'LYRICS_BAD_OUTPUT';
      throw error;
    }
  }

  /** 音频证据：librosa 测量（速度/调性/响度/结构）+ 内容类型推断。 */
  async function audioEvidence({ wavPath, signal = null } = {}) {
    const python = join(lyricsDir, 'venv', 'Scripts', 'python.exe');
    if (!existsSync(python) || !existsSync(evidenceScript)) return null;
    try {
      const out = await run(python, [evidenceScript, wavPath], { timeoutMs: 180_000, signal, maxOutput: 2 * 1024 * 1024 });
      if (out.code !== 0) return null;
      return JSON.parse(String(out.stdout).trim().split('\n').filter(Boolean).at(-1) || 'null');
    } catch {
      return null;
    }
  }

  const lyricsPython = () => join(lyricsDir, 'venv', 'Scripts', 'python.exe');

  async function transcribeWhisper({ wavPath, model = lyricsModel, language = '', signal = null } = {}) {
    const python = lyricsPython();
    if (!existsSync(python) || !existsSync(whisperScript)) return null;
    try {
      const out = await run(python, [whisperScript, wavPath, model, language], { timeoutMs: 1_200_000, signal, maxOutput: 4 * 1024 * 1024 });
      if (out.code !== 0) return null;
      return JSON.parse(String(out.stdout).trim().split('\n').filter(Boolean).at(-1) || 'null');
    } catch { return null; }
  }

  async function detectEvents({ wavPath, signal = null } = {}) {
    const python = lyricsPython();
    if (!existsSync(python) || !existsSync(eventsScript)) return null;
    try {
      const out = await run(python, [eventsScript, wavPath], { timeoutMs: 180_000, signal, maxOutput: 1 * 1024 * 1024 });
      if (out.code !== 0) return null;
      return JSON.parse(String(out.stdout).trim().split('\n').filter(Boolean).at(-1) || 'null');
    } catch { return null; }
  }

  async function separateStems({ wavPath, workDir, signal = null } = {}) {
    const python = lyricsPython();
    if (!existsSync(python) || !existsSync(stemsScript)) return null;
    try {
      const out = await run(python, [stemsScript, wavPath, workDir], { timeoutMs: 900_000, signal, maxOutput: 2 * 1024 * 1024 });
      if (out.code !== 0) return null;
      return JSON.parse(String(out.stdout).trim().split('\n').filter(Boolean).at(-1) || 'null');
    } catch { return null; }
  }

  /** 细粒度情绪：emotion2vec（ModelScope pipeline）。 */
  async function detectEmotion2vec({ wavPath, signal = null } = {}) {
    const server = await ensureEmotionServer().catch(() => null);
    if (server) {
      try {
        const r = await fetch(`${server}/emotion`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ wav: wavPath }), signal: signal ?? AbortSignal.timeout(120_000) });
        const j = await r.json();
        if (j && j.ok && j.result) return j.result;
      } catch { /* 回退一次性脚本 */ }
    }
    const python = lyricsPython();
    if (!existsSync(python) || !existsSync(emotionScript) || !existsSync(emotionModelDir)) return null;
    try {
      const out = await run(python, [emotionScript, wavPath, emotionModelDir], { timeoutMs: 300_000, signal, maxOutput: 1 * 1024 * 1024 });
      if (out.code !== 0) return null;
      return JSON.parse(String(out.stdout).trim().split('\n').filter(Boolean).at(-1) || 'null');
    } catch { return null; }
  }

  let emotionServerPromise = null;
  const emotionUrl = () => `http://127.0.0.1:${emotionPort}`;

  async function emotionHealthy() {
    try {
      const r = await fetch(`${emotionUrl()}/health`, { signal: AbortSignal.timeout(2000) });
      if (!r.ok) return null;
      const j = await r.json();
      return j && j.ready ? j : null;
    } catch { return null; }
  }

  /** 常驻 emotion2vec：按需启动，模型只加载一次。 */
  async function ensureEmotionServer() {
    if (!existsSync(emotionServerScript) || !existsSync(emotionModelDir)) return null;
    if (await emotionHealthy()) return emotionUrl();
    if (!emotionServerPromise) {
      emotionServerPromise = (async () => {
        try {
          const child = spawn(lyricsPython(), [emotionServerScript, emotionModelDir, '--serve', String(emotionPort)], {
            stdio: 'ignore', windowsHide: true, creationFlags: 0x08000000,
          });
          child.unref();
        } catch { /* ignore */ }
        for (let i = 0; i < 90; i += 1) {
          await new Promise(r => setTimeout(r, 2000));
          if (await emotionHealthy()) return emotionUrl();
        }
        return null;
      })();
    }
    try { return await emotionServerPromise; } finally { /* keep promise for reuse */ }
  }
  return {
    tools: { ffmpeg, ffprobe },
    toolInfo: async () => {
      const ff = await checkFfmpeg();
      return {
        ffmpeg: ff,
        ffprobe: { path: ffprobe.path, source: ffprobe.source },
        installHint: 'winget install Gyan.FFmpeg；或在 profile 里把 ffmpegPath/ffprobePath 指向已有安装',
        diarization: {
          modelsDir: diarizationDir,
          available: existsSync(join(diarizationDir, 'segment.onnx')) && existsSync(join(diarizationDir, 'embedding.onnx')),
        },
      };
    },
    dirs: { MEDIA_DIR: mediaDir, AUDIO_DIR: AUDIO, VIDEO_DIR: VIDEO, FRAME_DIR: FRAME, ASR_DIR, TMP_DIR: TMP },
    checkFfmpeg,
    videoReady,
    asrReady,
    ensureAudio,
    ensureVideo,
    purgeVideo,
    purgeSegments,
    transcribeLyrics,
    audioEvidence,
    diarizeFull,
    frameAt,
    transcribeWhisper,
    detectEvents,
    separateStems,
    detectEmotion2vec,
    slice,
    transcribe,
    detectSceneCuts,
    sceneFrames,
    spriteFrames,
    describeFrames,
    pruneCache,
    cacheStats,
    diskFree,
    cleanup,
    probeDuration: path => probe(path),
  };
}

export { uniformTimes };
