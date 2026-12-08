// 视频内容理解（v0.3.17）的验证：全部 mock，不联网、不调模型、不碰线上数据。
// 覆盖：播放地址挑选 / 媒体下载白名单 / 雪碧图归一化 / 关键帧取样 /
//       视觉通道未配置与已配置 / 子进程输出重定向 / 总线观察形态 / 认知进度与"手边工具"。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'dsh-bili-watch-'));
process.env.DSH_HOME = HOME;

let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
};

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json' },
});

// ---------- 1) 播放地址：挑最低码率音轨 ----------
const { createBiliClient } = await import('../packages/bilibili/lib/client.js');
const calls = [];
const fakeFetch = async (url) => {
  calls.push(String(url));
  const path = new URL(String(url)).pathname;
  if (path === '/x/player/playurl') {
    return json({
      code: 0,
      data: {
        dash: {
          duration: 1489,
          audio: [
            { id: 30280, bandwidth: 132116, codecs: 'mp4a.40.2', baseUrl: 'https://upos-sz-mirrorcoso1.bilivideo.com/a-132k.m4s' },
            { id: 30216, bandwidth: 65683, codecs: 'mp4a.40.2', baseUrl: 'https://upos-sz-mirrorcoso1.bilivideo.com/a-64k.m4s' },
            { id: 30232, bandwidth: 86046, codecs: 'mp4a.40.2', baseUrl: 'https://upos-sz-mirrorcoso1.bilivideo.com/a-86k.m4s' },
          ],
        },
      },
    });
  }
  if (path === '/x/player/videoshot') {
    return json({
      code: 0,
      data: {
        pvdata: true, img_x_len: 10, img_y_len: 10, img_x_size: 480, img_y_size: 270,
        index: [0, 8, 17, 27, 34], image: ['//bimp.hdslb.com/videoshotpvhdboss/x-0001.jpg'],
      },
    });
  }
  return json({ code: -404, message: 'unexpected' }, 200);
};
const client = createBiliClient({ fetchImpl: fakeFetch, spacingMs: 0 });
const page = await client.playurl('BV1KVynzcELW', 43844176013);
check('1 播放地址返回音轨', Array.isArray(page.audio) && page.audio.length === 3);
check('1 音轨按码率升序（最低在前）', page.audio[0].bandwidth === 65683, `first=${page.audio[0]?.bandwidth}`);
check('1 时长取 dash.duration', page.durationSeconds === 1489, `duration=${page.durationSeconds}`);
check('1 非法 BV 号被拒绝', await client.playurl('BVbad', 1).then(() => false, () => true));

// ---------- 2) 媒体下载白名单 ----------
let hostError = null;
try {
  await client.downloadMedia('https://evil.example.com/a.m4s', { destPath: join(HOME, 'x.m4s') });
} catch (error) { hostError = error; }
check('2 非 B 站 CDN 域名被拒绝', hostError !== null && /CDN/.test(String(hostError?.message)));
let protocolError = null;
try {
  await client.downloadMedia('http://upos-sz-mirrorcoso1.bilivideo.com/a.m4s', { destPath: join(HOME, 'y.m4s') });
} catch (error) { protocolError = error; }
check('2 非 https 地址被拒绝', protocolError !== null, String(protocolError?.message));

// ---------- 3) 雪碧图归一化 ----------
const shot = await client.videoshot('BV1KVynzcELW', 43844176013);
check('3 协议相对地址补成 https', shot.images[0].startsWith('https://bimp.hdslb.com/'), shot.images[0]);
check('3 网格与时间表可用', shot.cols === 10 && shot.rows === 10 && shot.times.length === 5);
check('3 格子尺寸可用', shot.cellWidth === 480 && shot.cellHeight === 270);

// ---------- 4) 关键帧取样 ----------
const { pickFrameTimes, createMedia } = await import('../packages/bilibili/lib/media.js');
const picked = pickFrameTimes([0, 8, 17, 27, 34, 45, 56, 70], 0, 60, 3);
check('4 只取窗口内的时间点', picked.every(row => row.value >= 0 && row.value <= 60), JSON.stringify(picked));
check('4 最多取 frameMax 张', picked.length === 3, `len=${picked.length}`);
check('4 取样覆盖窗口两端', picked[0].value <= 8 && picked[picked.length - 1].value >= 56, JSON.stringify(picked.map(r => r.value)));

// ---------- 5) 视觉通道 ----------
const { createVision } = await import('../packages/bilibili/lib/vision.js');
const offVision = createVision({ mode: 'off' });
let offError = null;
try { await offVision.describe(join(HOME, 'none.jpg'), {}); } catch (error) { offError = error; }
check('5 未配置时明确抛 VISION_NOT_CONFIGURED', offError?.code === 'VISION_NOT_CONFIGURED');

const imagePath = join(HOME, 'frame.jpg');
writeFileSync(imagePath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
let sent = null;
globalThis.fetch = async (url, options) => {
  sent = { url: String(url), body: JSON.parse(options.body) };
  return json({ choices: [{ message: { content: '  画面里有一个控制室  ' } }] });
};
const onVision = createVision({ mode: 'openai', baseUrl: 'http://127.0.0.1:18080/v1', model: 'qwen25vl', timeoutMs: 5000 });
const described = await onVision.describe(imagePath, { at: 27 });
check('5 已配置时返回描述并去空白', described === '画面里有一个控制室', described);
check('5 请求打到 /v1/chat/completions', /\/v1\/chat\/completions$/.test(sent.url), sent.url);
check('5 图片以 data URL 传入', /^data:image\/jpeg;base64,/.test(sent.body.messages[0].content[1].image_url.url));
check('5 文本里带帧时间', /0分27秒/.test(sent.body.messages[0].content[0].text));

// ---------- 6) 子进程：输出重定向到文件（沙箱禁管道） ----------
const media = createMedia({});
const proc = await media.checkFfmpeg().then(async ok => {
  // ffmpeg 是否存在与结论无关；这里只验证 runProcess 能拿到 stdout。
  const { runProcess } = await import('../packages/bilibili/lib/media.js');
  return runProcess(process.execPath, ['-e', "console.log('hello-from-child')"], { timeoutMs: 20000 });
});
check('6 子进程 stdout 可被捕获', /hello-from-child/.test(proc.stdout), proc.stdout.slice(0, 80));
check('6 子进程退出码可读', proc.code === 0);

// ---------- 7) 总线观察形态（v0.3.18：audio/frames 结构 + 幻觉/无人声标注）----------
const bus = await import('../packages/bus/lib/tools/bilibili-extra.js');
const watchNormalized = bus.__normalizers.watch({
  ok: true, available: true, bvid: 'BV1KVynzcELW', from: 60, to: 180, nextFrom: 180, done: false,
  audio: { verdict: 'ok', text: '这一段在讲图灵 1948 年的报告' },
  frames: { route: 'video', cuts: 5, textRisk: 'medium', items: [{ at: 90, text: '画面里出现一份报告封面', cut: true }] },
});
check('7 观察只出一条（正文才不会被压成 120 字）', watchNormalized.items.length === 1);
check('7 标题带续读点与结论', /续读 from=180/.test(watchNormalized.items[0].title) && /有转写/.test(watchNormalized.items[0].title), watchNormalized.items[0].title);
check('7 正文同时含画面与转写', /画面/.test(watchNormalized.items[0].excerpt) && /转写/.test(watchNormalized.items[0].excerpt));
check('7 带 nextFrom/done 供认知记进度', watchNormalized.nextFrom === 180 && watchNormalized.done === false);
check('7 标注画面路线与文字可信度', watchNormalized.route === 'video' && watchNormalized.textRisk === 'medium');
const noSpeech = bus.__normalizers.watch({
  ok: true, available: true, bvid: 'BV1KVynzcELW', from: 0, to: 120, nextFrom: 120, done: false,
  audio: { verdict: 'no-speech', text: '', speech: { speechRatio: 0.01, rmsDb: -41 } },
  frames: { route: 'sprite', textRisk: 'low', items: [{ at: 30, text: '画面是一间教室' }] },
});
check('7 没人声时标题写清楚', /没有人声/.test(noSpeech.items[0].title) && /声学侦察/.test(noSpeech.items[0].excerpt));
const suspect = bus.__normalizers.watch({
  ok: true, available: true, bvid: 'BV1KVynzcELW', from: 0, to: 120, nextFrom: 120, done: false,
  audio: { verdict: 'suspect-duplicate', duplicates: [{ text: '请勿转载' }], uniqueRatio: 0.4, segments: [] },
});
check('7 疑似幻觉不采信并给出判据', /疑似幻觉/.test(suspect.items[0].title) && /请勿转载/.test(suspect.items[0].excerpt));
const unavailable = bus.__normalizers.watch({ ok: true, available: false, reason: 'ASR_MODEL_MISSING', hint: '缺模型' });
check('7 不可用时明确返回原因且不编内容', unavailable.available === false && unavailable.items.length === 0 && unavailable.reason === 'ASR_MODEL_MISSING');

// ---------- 8) 认知：进度合并与手边工具 ----------
const { observationSourceMeta } = await import('../packages/cognition/lib/loop/cycle.js');
const meta = observationSourceMeta(
  { result: { nextFrom: 180, done: false } },
  { tool: 'bili.watch', args: { bvid: 'BV1KVynzcELW', from: 60 } },
  Date.now(),
);
check('8 watch 参与同一 bvid 合并', meta.key === 'bvid:BV1KVynzcELW', JSON.stringify(meta));
check('8 进度记下 from/to/nextFrom', meta.progress?.from === 60 && meta.progress?.to === 180 && meta.progress?.nextFrom === 180);
check('8 未看完时 done=false', meta.progress?.done === false);
const metaDone = observationSourceMeta({ result: { nextFrom: null, done: true } }, { tool: 'bili.watch', args: { bvid: 'BV1KVynzcELW' } }, Date.now());
check('8 看完时 done=true', metaDone.progress?.done === true);

const cycleSrc = (await import('node:fs')).readFileSync(new URL('../packages/cognition/lib/loop/cycle.js', import.meta.url), 'utf8');
check('8 discover 之后把 watch 摆到手边', /bili\.discover'[\s\S]{0,260}bili\.watch/.test(cycleSrc));
check('8 video 之后把 watch 摆到手边', /bili\.audience'[\s\S]{0,260}bili\.watch/.test(cycleSrc));
check('8 subtitles 之后把 watch 摆到手边', /bili\.audience'[\s\S]{0,200}bili\.watch/.test(cycleSrc));
const { SEED_TOOLS } = await import('../packages/cognition/lib/capability/skills.js');
check('8 预置工具都来自真实注册表', SEED_TOOLS.every(name => ['bili.audience', 'bili.watch', 'bili.discover', 'heartbeat.set', 'tick.schedule', 'diary.write', 'owner.add'].includes(name)), JSON.stringify(SEED_TOOLS));
check('8 预置工具包含 bili.watch', SEED_TOOLS.includes('bili.watch'), JSON.stringify(SEED_TOOLS));
check('8 diary.write 仍在预置里（它真实存在）', SEED_TOOLS.includes('diary.write'), JSON.stringify(SEED_TOOLS));

// ---------- 收尾 ----------
try { rmSync(HOME, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exit(1);
