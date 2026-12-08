// 镜头切点感知取帧：不再按固定间隔均匀抽帧，而是让 ffmpeg 先看完整段（零 token），
// 把"画面真正变了"的时刻挑出来，我再从这些时刻取图。
//
// 为什么（2026-11-25 参考 SAOS-3624/dsh-video-storyboard 与 ZTR66/dsh-omni）：
// - 均匀抽帧在静止/幻灯片段浪费帧，在快切段又整段漏掉；
// - 一帧=一个镜头的采样，配合时间码，才能回答"第 3 分钟发生了什么"；
// - 采样密度应当是可调参数，而不是固定写成 3 帧。
//
// 本文件只做纯计算（解析/挑选/标签），ffmpeg 调用在 media.js 里。

/** 从 ffmpeg showinfo/metadata 输出里解析切点时间（秒）。 */
export function parseSceneTimes(logText) {
  const text = String(logText ?? '');
  const rows = [];
  const nMatch = /n:\s*(\d+).*?pts_time:\s*([0-9.]+)/g;
  let match;
  while ((match = nMatch.exec(text)) !== null) {
    const at = Number(match[2]);
    if (Number.isFinite(at) && at >= 0) rows.push({ at, score: 0 });
  }
  if (rows.length === 0) {
    // 备用格式：只给了 pts_time 或 lavfi.scene_score 的日志
    const loose = /pts_time:\s*([0-9.]+)/g;
    while ((match = loose.exec(text)) !== null) {
      const at = Number(match[1]);
      if (Number.isFinite(at) && at >= 0) rows.push({ at, score: 0 });
    }
  }
  // 去重（同一时刻可能被打印多次）并按时间排序
  const map = new Map();
  for (const row of rows) {
    const key = row.at.toFixed(2);
    if (!map.has(key)) map.set(key, row);
  }
  return [...map.values()].sort((a, b) => a.at - b.at);
}

/** 窗口内没有切点时用均匀时刻兜底。 */
export function uniformTimes(from, to, count) {
  const start = Math.max(0, Number(from) || 0);
  const end = Math.max(start, Number(to) || 0);
  const n = Math.max(1, Math.min(12, Math.floor(Number(count) || 1)));
  if (n === 1) return [start];
  const span = end - start;
  return Array.from({ length: n }, (_unused, i) => +(start + (span * i) / (n - 1)).toFixed(2));
}

const labelSeconds = seconds => {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = value => String(value).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
};

/** 帧上烧的时间码（只含 ASCII，避免字体/编码问题）。 */
export function timecodeLabel(seconds) {
  return labelSeconds(seconds);
}

/**
 * 在切点里挑 maxFrames 个：均匀覆盖整个窗口，优先保留真实切点。
 * 返回 [{ at, cut }]；cuts 为空时退回均匀采样。
 */
export function pickSceneTimes(cuts, from, to, maxFrames) {
  const start = Math.max(0, Number(from) || 0);
  const end = Math.max(start, Number(to) || 0);
  const want = Math.max(1, Math.min(8, Math.floor(Number(maxFrames) || 3)));
  const inside = (Array.isArray(cuts) ? cuts : [])
    .map(row => ({ at: Number(row?.at), score: Number(row?.score) || 0 }))
    .filter(row => Number.isFinite(row.at) && row.at >= start && row.at <= end)
    .sort((a, b) => a.at - b.at);
  if (inside.length === 0) {
    return uniformTimes(start, end, want).map(at => ({ at, cut: false }));
  }
  if (inside.length <= want) return inside.map(row => ({ at: row.at, cut: true }));
  const picked = [];
  const used = new Set();
  for (let i = 0; i < want; i += 1) {
    const position = want === 1 ? 0 : Math.round(((inside.length - 1) * i) / (want - 1));
    const row = inside[position];
    if (!row || used.has(row.at)) continue;
    used.add(row.at);
    picked.push({ at: row.at, cut: true });
  }
  return picked;
}
