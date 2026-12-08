// 语音转写子进程：sherpa-onnx + SenseVoice（int8，CPU）。
//
// 为什么是子进程：sherpa-onnx 是原生模块，模型 200MB 级；放进宿主进程会
// 既占内存又可能把 DSH 一起带崩。这里只做一件事——吃 wav、吐带时间戳的 JSON。
//
// 先侦察再转写（2026-11-25 参考 xinhailaopo/video-watch-plus 的实测）：
// 没有语音的音频喂给 ASR，模型不会返回空，而是生成模板句。所以这里先用 VAD/能量判一次，
// detected=false 就直接返回 { noSpeech:true }，**不跑 ASR**，从根上避免伪造字幕。
// VAD 优先用 silero（能区分纯 BGM 与人声）；模型缺失时退回能量检测，并在 source 里标明。
//
// 用法：node asr-worker.mjs --model <dir> --wav <path> [--lang zh] [--threads 4] [--force]
// 输出（stdout 最后一行）：{
//   segments:[{from,to,text}], noSpeech, audioSeconds, decodeMs, modelMs,
//   speech:{detected,source,regions,speechSeconds,speechRatio,silenceRatio,rmsDb,peakDb}
// }
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { analyzeRms, audioFeatures, audioLevels, guessTexture, mergeRegions, rmsFrames, speechFromVad, speechVerdict, zeroCrossRate } from './acoustic.js';
import { assignSpeakers } from './diarization.js';

const argv = process.argv.slice(2);
const opt = (name, fallback = '') => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const has = name => argv.includes(name);

const modelDir = opt('--model');
const wavPath = opt('--wav');
const language = opt('--lang', 'zh');
const threads = Math.max(1, Math.min(8, Number(opt('--threads', '4')) || 4));
const force = has('--force');

if (!modelDir || !wavPath) {
  console.error('缺少 --model 或 --wav');
  process.exit(2);
}

const vendorDir = process.env.DSHAI_SHERPA_DIR || join(process.cwd(), 'vendor', 'sherpa');
const require = createRequire(join(vendorDir, 'index.js'));
let sherpa;
try {
  sherpa = require('sherpa-onnx-node');
} catch (error) {
  console.error('加载 sherpa-onnx-node 失败：' + (error?.message || error));
  process.exit(3);
}

const tLoad = Date.now();
let recognizer = null;
const loadRecognizer = () => {
  if (recognizer) return recognizer;
  recognizer = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      senseVoice: {
        model: join(modelDir, 'model.int8.onnx'),
        language,
        useInverseTextNormalization: 1,
      },
      tokens: join(modelDir, 'tokens.txt'),
      numThreads: threads,
      debug: 0,
      provider: 'cpu',
    },
  });
  return recognizer;
};

/** silero VAD：分块喂、即时 pop，避免内部环形缓冲溢出。 */
function vadRegions(samples, sampleRate, vadModel) {
  const vad = new sherpa.Vad({
    sileroVad: {
      model: vadModel,
      threshold: 0.5,
      minSpeechDuration: 0.25,
      minSilenceDuration: 0.3,
      maxSpeechDuration: 20,
    },
    sampleRate,
    numThreads: 1,
    provider: 'cpu',
    debug: 0,
  }, 60);
  const regions = [];
  const pop = () => {
    while (!vad.isEmpty()) {
      const seg = vad.front();
      vad.pop();
      const from = seg.start / sampleRate;
      const to = (seg.start + seg.samples.length) / sampleRate;
      if (to > from) regions.push({ from: +from.toFixed(2), to: +to.toFixed(2) });
    }
  };
  const chunk = Math.max(512, Math.round(sampleRate * 0.5));
  for (let i = 0; i < samples.length; i += chunk) {
    // sherpa 的 Vad 绑定不接受 subarray（external buffer），必须传普通 Float32Array 副本
    vad.acceptWaveform(Float32Array.from(samples.subarray(i, Math.min(samples.length, i + chunk))));
    pop();
  }
  vad.flush();
  pop();
  return regions;
}


// 自己解析 16-bit PCM WAV：避免 sherpa.readWave 在沙箱/路径场景下失败。
// 我们切出来的音频永远是 pcm_s16le 单声道 16kHz，这个解析器足够。
function readWavSamples(path) {
  const buf = readFileSync(path);
  if (buf.length < 44) throw new Error(`wav 太小（${buf.length}B）`);
  if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') {
    throw new Error('不是 WAV 文件');
  }
  let pos = 12; let fmt = null; let dataStart = -1; let dataLen = 0;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('latin1', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(pos + 8),
        channels: buf.readUInt16LE(pos + 10),
        sampleRate: buf.readUInt32LE(pos + 12),
        bits: buf.readUInt16LE(pos + 22),
      };
    } else if (id === 'data') {
      dataStart = pos + 8;
      dataLen = Math.min(size, buf.length - dataStart);
      break;
    }
    pos += 8 + size + (size % 2);
  }
  if (!fmt || dataStart < 0) throw new Error('wav 缺少 fmt/data 块');
  if (fmt.format !== 1 || fmt.bits !== 16) throw new Error(`不支持的 wav 格式 format=${fmt.format} bits=${fmt.bits}`);
  const total = Math.floor(dataLen / 2);
  const channels = Math.max(1, fmt.channels);
  const frames = Math.floor(total / channels);
  const samples = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    let sum = 0;
    for (let c = 0; c < channels; c += 1) sum += buf.readInt16LE(dataStart + (i * channels + c) * 2);
    samples[i] = (sum / channels) / 32768;
  }
  return { samples, sampleRate: fmt.sampleRate || 16000 };
}

const wave = readWavSamples(wavPath);
const samples = wave.samples;
const sampleRate = wave.sampleRate || 16000;
const audioSeconds = samples.length / sampleRate;

// 只做说话人分离（整条音频一次，供跨窗口共用）
if (has('--diarize-only')) {
  const diarDir = opt('--diar-models') || join(modelDir, 'diarization');
  if (!existsSync(join(diarDir, 'segment.onnx')) || !existsSync(join(diarDir, 'embedding.onnx'))) {
    console.error('缺分离模型'); process.exit(4);
  }
  const sd = new sherpa.OfflineSpeakerDiarization({
    segmentation: { pyannote: { model: join(diarDir, 'segment.onnx') } },
    embedding: { model: join(diarDir, 'embedding.onnx') },
    clustering: { numClusters: -1, threshold: 0.6 },
    minDurationOn: 0.3,
    minDurationOff: 0.5,
  });
  const rows = sd.process(Float32Array.from(samples));
  process.stdout.write(JSON.stringify({ audioSeconds, diarization: rows.map(row => ({ from: row.start, to: row.end, speaker: row.speaker })) }) + '\n');
  process.exit(0);
}

// ---- 声学侦察（零 token；VAD 优先，能量兜底）----
const frames = rmsFrames(samples, sampleRate);
const levels = audioLevels(frames);
let speech = null;
let vadError = null;
const vadModel = join(modelDir, 'silero_vad.onnx');
if (existsSync(vadModel)) {
  try {
    const regions = vadRegions(samples, sampleRate, vadModel);
    speech = speechFromVad(regions, audioSeconds, levels);
  } catch (error) {
    vadError = String(error?.message || error).slice(0, 200);
    console.error('VAD 失败，退回能量检测：' + (error?.message || error));
    speech = null;
  }
}
if (!speech) speech = analyzeRms(frames);

const features = { ...audioFeatures(frames), zcr: zeroCrossRate(samples) };
features.texture = guessTexture({ speechRatio: speech.speechRatio, rmsDb: features.rmsDb, silenceRatio: features.silenceRatio, zcr: features.zcr });

const base = {
  audioSeconds: +audioSeconds.toFixed(2),
  features,
  noSpeech: false,
  segments: [],
  speech,
  speechVerdict: speechVerdict(speech),
  modelMs: 0,
  decodeMs: 0,
  vadError,
};

if (!speech.detected && !force) {
  base.noSpeech = true;
  process.stdout.write(JSON.stringify(base) + '\n');
  process.exit(0);
}

const pieces = speech.detected
  ? mergeRegions(speech.regions, { maxSegmentSec: 25, joinGapSec: 1.2 })
  : [{ from: 0, to: audioSeconds }]; // --force 且没检出人声：整段直译

const modelMs = Date.now() - tLoad;
const recognizerReady = loadRecognizer();
const decodeStart = Date.now();
const segments = [];
for (const piece of pieces) {
  const startSample = Math.floor(piece.from * sampleRate);
  const endSample = Math.min(samples.length, Math.ceil(piece.to * sampleRate));
  if (endSample - startSample < sampleRate * 0.2) continue;
  const stream = recognizerReady.createStream();
  stream.acceptWaveform({ samples: Float32Array.from(samples.subarray(startSample, endSample)), sampleRate });
  recognizerReady.decode(stream);
  const result = recognizerReady.getResult(stream);
  const text = String(result?.text ?? '').replace(/<\|[^|]*\|>/g, '').replace(/\s+/g, ' ').trim();
  const emotion = String(result?.emotion ?? '').replace(/<\|([^|]*)\|>/g, '$1').trim();
  const event = String(result?.event ?? '').replace(/<\|([^|]*)\|>/g, '$1').trim();
  // 只有标点/空白（静音段常见）就丢弃，别把"。"写进转写。
  if (!text || !/[\p{L}\p{N}]/u.test(text)) continue;
  segments.push({
    from: +piece.from.toFixed(2),
    to: +piece.to.toFixed(2),
    text,
    ...(emotion ? { emotion } : {}),
    ...(event ? { event } : {}),
  });
}
const decodeMs = Date.now() - decodeStart;

// 说话人分离（可选）：模型在 <modelDir>/diarization/，没配就跳过。
const diarize = has('--diarize');
const diarDir = opt('--diar-models') || join(modelDir, 'diarization');
let speakers = [];
let finalSegments = segments;
if (diarize && existsSync(join(diarDir, 'segment.onnx')) && existsSync(join(diarDir, 'embedding.onnx'))) {
  try {
    const sd = new sherpa.OfflineSpeakerDiarization({
      segmentation: { pyannote: { model: join(diarDir, 'segment.onnx') } },
      embedding: { model: join(diarDir, 'embedding.onnx') },
      clustering: { numClusters: -1, threshold: 0.6 },
      minDurationOn: 0.3,
      minDurationOff: 0.5,
    });
    const rows = sd.process(Float32Array.from(samples));
    const assigned = assignSpeakers(segments, rows.map(row => ({ from: row.start, to: row.end, speaker: row.speaker })));
    finalSegments = assigned.segments;
    speakers = assigned.speakers;
  } catch (error) {
    console.error('diarization 失败：' + (error?.message || error));
  }
}


const emotionCounts = {};
const eventCounts = {};
for (const row of finalSegments) {
  if (row.emotion) emotionCounts[row.emotion] = (emotionCounts[row.emotion] || 0) + 1;
  if (row.event) eventCounts[row.event] = (eventCounts[row.event] || 0) + 1;
}
const dominantOf = counts => Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || null;

process.stdout.write(JSON.stringify({
  ...base,
  segments: finalSegments,
  emotion: { dominant: dominantOf(emotionCounts), counts: emotionCounts },
  events: { dominant: dominantOf(eventCounts), counts: eventCounts },
  speakers,
  diarized: speakers.length > 0,
  modelMs,
  decodeMs,
  segmentsCount: pieces.length,
}) + '\n');
