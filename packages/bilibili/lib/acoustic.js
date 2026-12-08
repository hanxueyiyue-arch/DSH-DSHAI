// 声学侦察：先判"有没有人说话"，再决定要不要让 ASR 出字。
//
// 为什么必须先判（2026-11-25 参考项目 xinhailaopo/video-watch-plus 的实测结论）：
// Whisper 系模型在**没有语音**的音频上不会返回空，它会生成最常见的模板句；
// 输出看起来完全正常，极易被当成"视频里说了什么"。判据是：
//   ① 互不重叠的多个时间窗输出完全相同的文本 → 幻觉；
//   ② 模型自报 no_speech 概率高；
//   ③ 全片只落在少数几个模板句上。
// SenseVoice 同样有这个问题，所以这里在转写之前先判一次。
//
// 两级检测：
//  - 首选 silero VAD（sherpa-onnx 内置，能区分"音乐/噪声"与"人声"，纯 BGM 判 0 段）；
//  - 没有 VAD 模型时退回 20ms RMS 能量检测（只认响度，纯 BGM 可能误判，故结果里标 source）。
//
// 本文件只做纯计算，不读文件、不碰网络，方便单测。

export const DEFAULT_FRAME_SEC = 0.02;
const SAMPLE_RATE = 16000;

const rmsToDb = value => 20 * Math.log10(Math.max(1e-9, value));

/** 把采样切成 frameSec 一帧的 RMS 序列。 */
export function rmsFrames(samples, sampleRate = SAMPLE_RATE, frameSec = DEFAULT_FRAME_SEC) {
  const size = Math.max(1, Math.round(sampleRate * frameSec));
  const out = new Float64Array(Math.max(0, Math.floor(samples.length / size)));
  for (let i = 0; i < out.length; i += 1) {
    const start = i * size;
    let sum = 0;
    for (let j = 0; j < size; j += 1) {
      const value = samples[start + j];
      sum += value * value;
    }
    out[i] = Math.sqrt(sum / size);
  }
  return out;
}

/** 响度指标（dB），VAD 与能量两条路线共用。 */
export function audioLevels(frames) {
  if (!frames || frames.length === 0) {
    return { rmsDb: -90, peakDb: -90, noise: 0, peak: 0, threshold: 0 };
  }
  const sorted = Float64Array.from(frames).sort();
  const noise = sorted[Math.max(0, Math.floor(sorted.length * 0.15))];
  const peak = sorted[Math.floor(sorted.length * 0.97)];
  let sum = 0;
  for (const value of frames) sum += value * value;
  const rms = Math.sqrt(sum / frames.length);
  return {
    rmsDb: +rmsToDb(rms).toFixed(1),
    peakDb: +rmsToDb(peak).toFixed(1),
    noise: +noise.toFixed(5),
    peak: +peak.toFixed(5),
    // 纯音/持续声的 noise≈peak，若直接用 noise*2.5 会把整段判成静音；这里把阈值压在峰值一半以下。
    threshold: +Math.max(Math.min(noise * 2.5, peak * 0.5), peak * 0.06, 0.0015).toFixed(5),
  };
}

/** 把区间秒数折算成语音占比。 */
export function regionStats(regions, totalSeconds) {
  const total = Math.max(0.001, Number(totalSeconds) || 0);
  const speechSeconds = (Array.isArray(regions) ? regions : [])
    .reduce((acc, row) => acc + Math.max(0, (Number(row.to) || 0) - (Number(row.from) || 0)), 0);
  return {
    speechSeconds: +speechSeconds.toFixed(2),
    speechRatio: +(speechSeconds / total).toFixed(3),
    silenceRatio: +(1 - speechSeconds / total).toFixed(3),
  };
}

/**
 * 能量分段（没有 VAD 时的兜底）：返回人声区间（秒）与统计量。
 * - 阈值取噪声底、峰值、绝对下限三者中的最大值；
 * - gapSec 内的小停顿不断句；
 * - detected=false 表示整段没检出人声，调用方**不应**再跑 ASR。
 */
export function analyzeRms(frames, { frameSec = DEFAULT_FRAME_SEC, gapSec = 0.3, minSpeechSec = 0.3 } = {}) {
  const levels = audioLevels(frames);
  const empty = { ...levels, detected: false, regions: [], speechSeconds: 0, speechRatio: 0, silenceRatio: 1, source: 'energy' };
  if (!frames || frames.length === 0) return empty;

  const threshold = levels.threshold;
  const gapFrames = Math.max(1, Math.round(gapSec / frameSec));
  const regions = [];
  let cursor = 0;
  while (cursor < frames.length) {
    if (frames[cursor] <= threshold) { cursor += 1; continue; }
    let end = cursor;
    let silence = 0;
    while (end < frames.length) {
      if (frames[end] > threshold) { silence = 0; end += 1; continue; }
      silence += 1;
      if (silence > gapFrames) break;
      end += 1;
    }
    const from = cursor * frameSec;
    const to = Math.max(from, (end - silence) * frameSec);
    if (to - from >= minSpeechSec) regions.push({ from, to });
    cursor = end + 1;
  }

  const totalSeconds = frames.length * frameSec;
  const stats = regionStats(regions, totalSeconds);
  return {
    ...levels,
    ...stats,
    detected: regions.length > 0 && stats.speechSeconds >= Math.max(0.5, totalSeconds * 0.01),
    regions,
    source: 'energy',
  };
}

/** 用 silero VAD 的区间合成同一份统计结构。 */
export function speechFromVad(regions, totalSeconds, levels = null) {
  const list = (Array.isArray(regions) ? regions : [])
    .map(row => ({ from: Number(row.from) || 0, to: Number(row.to) || 0 }))
    .filter(row => row.to > row.from);
  const stats = regionStats(list, totalSeconds);
  return {
    ...(levels ?? {}),
    ...stats,
    regions: list,
    detected: list.length > 0 && stats.speechSeconds >= Math.max(0.5, totalSeconds * 0.01),
    source: 'silero-vad',
  };
}

/** 把区间合并/切成可转写的片段（单片不超过 maxSegmentSec 秒）。 */
export function mergeRegions(regions, { maxSegmentSec = 25, joinGapSec = 0.2 } = {}) {
  const list = (Array.isArray(regions) ? regions : [])
    .map(row => ({ from: Number(row.from) || 0, to: Number(row.to) || 0 }))
    .filter(row => row.to > row.from)
    .sort((a, b) => a.from - b.from);
  const merged = [];
  for (const row of list) {
    const last = merged.at(-1);
    if (last && row.from - last.to < joinGapSec && row.to - last.from <= maxSegmentSec) {
      last.to = Math.max(last.to, row.to);
      continue;
    }
    merged.push({ ...row });
  }
  const pieces = [];
  for (const row of merged) {
    let from = row.from;
    while (row.to - from > maxSegmentSec) {
      pieces.push({ from, to: from + maxSegmentSec });
      from += maxSegmentSec;
    }
    if (row.to - from > 0.05) pieces.push({ from, to: row.to });
  }
  return pieces;
}

const normalizeText = text => String(text ?? '')
  .replace(/[\s，。、！？；：,.!?;:"'（）()【】<>《》~—-]/g, '')
  .trim();

/**
 * ASR 幻觉证伪（视频后置检查）：
 * 真实语音的每个片段文本都不同；幻觉的签名是"互不重叠的时间窗却输出完全相同的文本"。
 * 返回 verdict: 'ok' | 'suspect-duplicate' | 'suspect-uniform' | 'no-content'。
 */
export function asrHallucination(segments, { minSegments = 3, uniqueRatioFloor = 0.5 } = {}) {
  const rows = (Array.isArray(segments) ? segments : [])
    .map(row => ({ from: Number(row.from) || 0, to: Number(row.to) || 0, text: normalizeText(row.text) }))
    .filter(row => row.text.length > 0);
  if (rows.length === 0) return { verdict: 'no-content', uniqueRatio: 0, duplicates: [] };
  const seen = new Map();
  const duplicates = [];
  for (const row of rows) {
    const prev = seen.get(row.text);
    if (prev && (row.from >= prev.to || prev.from >= row.to)) {
      duplicates.push({ text: row.text.slice(0, 40), a: [prev.from, prev.to], b: [row.from, row.to] });
      continue;
    }
    if (!prev) seen.set(row.text, row);
  }
  const uniqueRatio = +(new Set(rows.map(row => row.text)).size / rows.length).toFixed(3);
  let verdict = 'ok';
  if (duplicates.length > 0) verdict = 'suspect-duplicate';
  else if (rows.length >= minSegments && uniqueRatio <= uniqueRatioFloor) verdict = 'suspect-uniform';
  return { verdict, uniqueRatio, duplicates: duplicates.slice(0, 3), segments: rows.length };
}

/** 人声结论：给上层决定"这段有没有东西可听"的单一入口。 */
export function speechVerdict(analysis) {
  if (!analysis?.detected) return 'no-speech';
  if (analysis.speechRatio < 0.15) return 'sparse';
  return 'speech';
}

/**
 * 可测的音频特征（不是形容词）：响度、峰值、动态、静音占比、过零率、纹理猜测。
 * 参考 ZTR66/dsh-omni 的 audio_analyze 思路；这里只做纯计算，不引入 FFT。
 */
export function audioFeatures(frames) {
  const levels = audioLevels(frames);
  if (!frames || frames.length === 0) {
    return { ...levels, crestDb: 0, silenceRatio: 1, texture: 'silent' };
  }
  const threshold = levels.threshold;
  let silent = 0;
  for (const value of frames) if (value <= threshold) silent += 1;
  const silenceRatio = +(silent / frames.length).toFixed(3);
  const crestDb = +(levels.peakDb - levels.rmsDb).toFixed(1);
  return { ...levels, crestDb, silenceRatio, texture: 'unknown' };
}

/** 过零率（0-1）：语音通常 0.02-0.15，纯音乐/噪声往往更高或更稳。 */
export function zeroCrossRate(samples) {
  if (!samples || samples.length < 2) return 0;
  let crosses = 0;
  for (let i = 1; i < samples.length; i += 1) {
    if ((samples[i - 1] >= 0) !== (samples[i] >= 0)) crosses += 1;
  }
  return +(crosses / (samples.length - 1)).toFixed(4);
}

/**
 * 纹理猜测：只用来给观察加一句"这段以音乐/环境声为主"，
 * 不参与"有没有人声"的判定（那个交给 VAD）。
 */
export function guessTexture({ speechRatio = 0, rmsDb = -90, silenceRatio = 1, zcr = 0 } = {}) {
  if (rmsDb <= -55) return 'silent';
  if (speechRatio >= 0.15) return 'voice';
  if (silenceRatio >= 0.7) return 'sparse';
  if (zcr >= 0.2) return 'noisy';
  return 'music-or-ambience';
}
