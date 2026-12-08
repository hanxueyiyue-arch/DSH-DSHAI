// 本地视觉模型服务（llama.cpp llama-server）的生命周期管理。
//
// 为什么要它：她的机器是 6GB 显存的 3060，跑 Qwen2.5-VL-3B 正好；但模型加载要十几秒，
// 每次抽帧都重启服务太贵。所以第一次用画面描述时拉起，之后复用；DSH 退出时关掉。
// 端口冲突/二进制缺失/加载失败都返回明确原因，不阻塞转写主路径。
import { spawn } from 'node:child_process';
import { existsSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { clipped } from './storage.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function createVlmServer({
  binDir = '',
  modelPath = '',
  mmprojPath = '',
  port = 18080,
  gpuLayers = 99,
  ctxSize = 4096,
  startTimeoutMs = 120_000,
  log = () => {},
} = {}) {
  const exe = binDir ? join(binDir, 'llama-server.exe') : '';
  const base = `http://127.0.0.1:${port}`;
  let child = null;
  let starting = null;
  let lastError = null;

  async function health() {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      timer.unref?.();
      const response = await fetch(`${base}/health`, { signal: controller.signal });
      clearTimeout(timer);
      if (!response.ok) return { ok: false, reason: `HTTP ${response.status}` };
      const body = await response.json().catch(() => ({}));
      return { ok: body?.status === 'ok' || body?.status === undefined, body };
    } catch (error) {
      return { ok: false, reason: clipped(error?.message, 80) };
    }
  }

  function missing() {
    const reasons = [];
    if (!exe || !existsSync(exe)) reasons.push('llama-server.exe 不存在');
    if (!modelPath || !existsSync(modelPath)) reasons.push('视觉模型文件不存在');
    if (!mmprojPath || !existsSync(mmprojPath)) reasons.push('视觉投影（mmproj）文件不存在');
    return reasons;
  }

  async function start() {
    const reasons = missing();
    if (reasons.length) return { ok: false, reason: reasons.join('；') };
    if (child) return { ok: true, reused: true };
    const args = [
      '-m', modelPath,
      '--mmproj', mmprojPath,
      '-ngl', String(Math.max(0, Number(gpuLayers) || 0)),
      '-c', String(Math.max(1024, Number(ctxSize) || 4096)),
      '--host', '127.0.0.1',
      '--port', String(port),
      '--no-webui',
    ];
    const logFile = join(binDir, 'llama-server.log');
    let logFd = null;
    try { logFd = openSync(logFile, 'a'); } catch { logFd = null; }
    try {
      child = spawn(exe, args, {
        cwd: binDir,
        windowsHide: true,
        // 不走管道：沙箱里子进程用命名管道会 EPERM；日志直接写文件。
        stdio: ['ignore', logFd ?? 'ignore', logFd ?? 'ignore'],
        detached: false,
      });
    } catch (error) {
      lastError = clipped(error?.message, 160);
      child = null;
      return { ok: false, reason: `启动失败：${lastError}` };
    } finally {
      if (logFd !== null) { try { closeSync(logFd); } catch { /* 忽略 */ } }
    }
    let stderr = '';
    child.on('exit', code => {
      log('视觉服务退出', code);
      child = null;
    });
    const deadline = Date.now() + Math.max(15_000, Number(startTimeoutMs) || 120_000);
    while (Date.now() < deadline) {
      const probe = await health();
      if (probe.ok) return { ok: true, baseUrl: `${base}/v1`, loadedMs: 0 };
      if (!child) {
        lastError = clipped(stderr, 300) || '进程已退出';
        return { ok: false, reason: `视觉服务启动失败：${lastError}` };
      }
      await sleep(1500);
    }
    return { ok: false, reason: `视觉服务 ${Math.round(startTimeoutMs / 1000)} 秒内没有就绪：${clipped(stderr, 200)}` };
  }

  async function ensure() {
    const probe = await health();
    if (probe.ok) return { ok: true, baseUrl: `${base}/v1` };
    if (!starting) {
      starting = start().finally(() => { starting = null; });
    }
    return starting;
  }

  function stop() {
    if (!child) return;
    try { child.kill(); } catch { /* 已退出 */ }
    child = null;
  }

  return { ensure, stop, health, base, missing, get running() { return Boolean(child); } };
}
