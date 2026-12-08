// 说话人分离的后处理：把 diarization 的时间段与 ASR 的句子按时间重叠对齐。
// 纯函数，便于单测；不涉及 ONNX 调用（那在 asr-worker 里）。

/** 两条区间的重叠秒数。 */
export function overlapSeconds(a, b) {
  const start = Math.max(Number(a.from) || 0, Number(b.from) || 0);
  const end = Math.min(Number(a.to) || 0, Number(b.to) || 0);
  return Math.max(0, end - start);
}

/**
 * 给每条 ASR 句子分配说话人（取重叠最多的那段）。
 * @param {Array<{from:number,to:number,text:string}>} asrSegments
 * @param {Array<{from:number,to:number,speaker:number}>} diarSegments
 * @returns {{segments:Array, speakers:Array<{id:string,seconds:number,sentences:number}>}}
 */
export function assignSpeakers(asrSegments, diarSegments) {
  const diar = (Array.isArray(diarSegments) ? diarSegments : [])
    .map(row => ({ from: Number(row.from) || 0, to: Number(row.to) || 0, speaker: Number(row.speaker) || 0 }))
    .filter(row => row.to > row.from)
    .sort((a, b) => a.from - b.from);
  const stats = new Map();
  const segments = (Array.isArray(asrSegments) ? asrSegments : []).map(row => {
    const from = Number(row.from) || 0;
    const to = Number(row.to) || from;
    let best = null;
    let bestOverlap = 0;
    for (const d of diar) {
      const overlap = overlapSeconds({ from, to }, d);
      if (overlap > bestOverlap) { bestOverlap = overlap; best = d; }
    }
    if (!best || bestOverlap <= 0) return { ...row };
    const id = `S${best.speaker + 1}`;
    const entry = stats.get(id) ?? { id, seconds: 0, sentences: 0 };
    entry.seconds = +(entry.seconds + Math.max(0, to - from)).toFixed(1);
    entry.sentences += 1;
    stats.set(id, entry);
    return { ...row, speaker: id };
  });
  return {
    segments,
    speakers: [...stats.values()].sort((a, b) => b.seconds - a.seconds),
  };
}
