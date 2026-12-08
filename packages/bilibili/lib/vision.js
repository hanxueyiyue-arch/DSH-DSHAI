// 关键帧描述：接任意 OpenAI 兼容的视觉接口（远程 API 或本地 llama.cpp server）。
//
// 之所以是 OpenAI 兼容：魔搭 / 硅基流动 / 智谱 / Gemini 兼容端点 / 本地 llama-server
// 都提供 /v1/chat/completions + image_url(data:base64)。换供应商只改配置，不改代码。
//
// 文字可信度（2026-11-25 参考 xinhailaopo/video-watch-plus 的实测）：
// 低分辨率画面里，视觉模型不会说"看不清"，而是渲染一个看起来合理的内容——
// 曾把同一张 3×3 宫格里的时间码"读"出九个不同值。所以：
//  - video 路线（≥480p 单帧）：只有大字/标题才允许转述，并要求原样；
//  - sprite 路线（480×270 缩略图）：默认不转述文字，只描述画面和版式。
// 未配置时 describe 会直接抛错，由 media.describeFrames 转成明确的"不可用"原因——
// 绝不编造画面内容。
import { readFile } from 'node:fs/promises';
import { clipped } from './storage.js';

export const DEFAULT_FRAME_PROMPT = '这是视频里的一个关键帧。用一两句话（不超过 80 字）说清楚画面里正在发生什么、谁在做什么、场景是什么。'
  + '画面里的文字只在又大又清楚时才照原样转述一句；看不清就写“文字看不清”，不要猜、不要补全。不要评价，不要推测视频主题。';

export const LOW_RES_FRAME_PROMPT = '这是一张 480×270 的视频缩略图（低清）。用一句话（不超过 60 字）描述画面主体、场景和版式。'
  + '不要转述画面里的文字：低清缩略图上的小字不可信，看不清就说“文字看不清”。不要评价，不要推测视频主题。';

const MIME_BY_EXT = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

const extOf = path => {
  const match = String(path ?? '').toLowerCase().match(/\.[a-z0-9]+$/);
  return match ? match[0] : '.jpg';
};

export function createVision({
  mode = 'off',
  baseUrl = '',
  apiKey = '',
  model = '',
  timeoutMs = 45_000,
  prompt = '',
  maxTokens = 160,
  ensure = null,
} = {}) {
  const enabled = mode !== 'off' && Boolean(String(baseUrl || '').trim()) && Boolean(String(model || '').trim());
  const endpoint = enabled ? `${String(baseUrl).replace(/\/+$/, '')}/chat/completions` : '';
  const highResInstruction = String(prompt || DEFAULT_FRAME_PROMPT);

  const describe = async (imagePath, meta = {}, signal = null) => {
    if (!enabled) {
      const error = new Error('视觉模型未配置');
      error.code = 'VISION_NOT_CONFIGURED';
      throw error;
    }
    if (typeof ensure === 'function') {
      const ready = await ensure();
      if (!ready?.ok) {
        const error = new Error(ready?.reason || '本地视觉服务没有就绪');
        error.code = 'VISION_ENGINE_UNAVAILABLE';
        throw error;
      }
    }
    const buffer = await readFile(imagePath);
    const mime = MIME_BY_EXT[extOf(imagePath)] || 'image/jpeg';
    const clock = Number.isFinite(Number(meta?.at))
      ? `${Math.floor(Number(meta.at) / 60)}分${String(Math.round(Number(meta.at) % 60)).padStart(2, '0')}秒`
      : '未知位置';
    const lowRes = meta?.lowRes === true || meta?.route === 'sprite';
    const instruction = String(meta?.prompt || (lowRes ? LOW_RES_FRAME_PROMPT : highResInstruction));
    const tag = lowRes ? '（低清缩略图）' : '';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(5000, Number(timeoutMs) || 45_000));
    timer.unref?.();
    const onAbort = () => controller.abort();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          max_tokens: Math.max(32, Math.min(600, Number(maxTokens) || 160)),
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: `${instruction}${tag}\n（这一帧在视频的 ${clock}）` },
              { type: 'image_url', image_url: { url: `data:${mime};base64,${buffer.toString('base64')}` } },
            ],
          }],
        }),
      });
      if (!response.ok) {
        const body = clipped(await response.text().catch(() => ''), 160);
        throw new Error(`视觉接口 HTTP ${response.status}：${body}`);
      }
      const data = await response.json();
      const text = data?.choices?.[0]?.message?.content;
      const flat = Array.isArray(text)
        ? text.map(part => (typeof part === 'string' ? part : part?.text ?? '')).join(' ')
        : String(text ?? '');
      return flat.replace(/\s+/g, ' ').trim();
    } catch (error) {
      if (signal?.aborted) { const e = new Error('请求已取消'); e.name = 'AbortError'; throw e; }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    }
  };

  return {
    mode,
    enabled,
    model: enabled ? model : '',
    describe,
    status: () => (enabled
      ? { configured: true, mode, baseUrl: String(baseUrl).replace(/\/+$/, ''), model }
      : { configured: false, mode, reason: 'VISION_NOT_CONFIGURED' }),
  };
}
