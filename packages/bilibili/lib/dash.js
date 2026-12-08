// DASH 分段下载：解析 sidx，把视频切成 5 分钟级块，用 Range 按块取。
// 只依赖 fetch 与 Buffer，不引入新依赖。
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com';

function bigSize(buf, pos) {
  const size = buf.readUInt32BE(pos);
  if (size !== 1) return { size, header: 8 };
  const large = Number(buf.readBigUInt64BE(pos + 8));
  return { size: large, header: 16 };
}

/** 从 m4s 头部解析 sidx；返回 null 表示没有。 */
export function parseSidx(buf) {
  let pos = 0;
  while (pos + 8 <= buf.length) {
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const { size, header } = bigSize(buf, pos);
    if (!Number.isFinite(size) || size < header) break;
    if (type === 'sidx') {
      let p = pos + header;
      const version = buf[p];
      p += 4; // version + flags
      p += 4; // reference_ID
      const timescale = buf.readUInt32BE(p) || 1000;
      p += 4;
      let ept = 0;
      if (version === 0) { ept = buf.readUInt32BE(p); p += 4; } else { ept = Number(buf.readBigUInt64BE(p)); p += 8; }
      let firstOffset = 0;
      if (version === 0) { firstOffset = buf.readUInt32BE(p); p += 4; } else { firstOffset = Number(buf.readBigUInt64BE(p)); p += 8; }
      p += 2; // reserved
      const count = buf.readUInt16BE(p);
      p += 2;
      const refs = [];
      let byteCursor = pos + size + firstOffset;
      for (let i = 0; i < count; i += 1) {
        if (p + 12 > buf.length) return null;
        const ref = buf.readUInt32BE(p); p += 4;
        const duration = buf.readUInt32BE(p); p += 4;
        p += 4; // sap
        const refSize = ref & 0x7fffffff;
        refs.push({ byteStart: byteCursor, byteEnd: byteCursor + refSize - 1, size: refSize, duration });
        byteCursor += refSize;
      }
      return {
        boxStart: pos, boxEnd: pos + size, version, timescale, ept, firstOffset, refs,
        initEnd: pos + size + firstOffset,
        totalDuration: refs.reduce((n, row) => n + row.duration, 0) / timescale,
      };
    }
    pos += size;
  }
  return null;
}

async function rangeFetch(url, start, end, { signal } = {}) {
  const headers = { Range: `bytes=${start}-${end}`, 'User-Agent': UA, Referer: REFERER, Accept: '*/*' };
  let target = url;
  for (let hop = 0; hop < 3; hop += 1) {
    const r = await fetch(target, { headers, redirect: 'manual', signal });
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get('location');
      if (!loc) throw new Error(`CDN 跳转缺地址（HTTP ${r.status}）`);
      target = new URL(loc, target).toString();
      continue;
    }
    if (r.status !== 206 && r.status !== 200) throw new Error(`Range 请求失败 HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  }
  throw new Error('CDN 跳转过多');
}

/** 读取头部并解析 sidx（不下载整段）。 */
export async function readSidx(url, { signal, probeBytes = 256 * 1024 } = {}) {
  const head = await rangeFetch(url, 0, probeBytes - 1, { signal });
  const sidx = parseSidx(head);
  if (!sidx) return null;
  return { ...sidx };
}

/** 按目标块长（秒）/最大字节分组引用；返回块列表（字节范围连续）。 */
export function planBlocks(sidx, { blockSeconds = 300, maxBlockBytes = 64 * 1024 * 1024 } = {}) {
  const ticks = sidx.timescale || 1000;
  const blocks = [];
  let cursor = sidx.ept;
  let cur = null;
  for (const ref of sidx.refs) {
    if (!cur) {
      cur = { index: blocks.length + 1, first: ref, last: ref, startTick: cursor, accumTick: 0 };
    }
    cur.last = ref;
    cur.accumTick += ref.duration;
    const bytes = cur.last.byteEnd - cur.first.byteStart + 1;
    if (cur.accumTick >= blockSeconds * ticks || bytes >= maxBlockBytes) {
      blocks.push({
        index: cur.index,
        from: cur.startTick / ticks,
        to: (cur.startTick + cur.accumTick) / ticks,
        byteStart: cur.first.byteStart,
        byteEnd: cur.last.byteEnd,
        bytes,
      });
      cur = null;
    }
    cursor += ref.duration;
  }
  if (cur) {
    blocks.push({
      index: blocks.length + 1,
      from: cur.startTick / ticks,
      to: (cur.startTick + cur.accumTick) / ticks,
      byteStart: cur.first.byteStart,
      byteEnd: cur.last.byteEnd,
      bytes: cur.last.byteEnd - cur.first.byteStart + 1,
    });
  }
  return blocks;
}

export { rangeFetch };
