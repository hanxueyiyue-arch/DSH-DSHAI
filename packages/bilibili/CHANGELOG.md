# Changelog

## 0.4.0（2026-11-30）

- 工具合并：`dshai_swim + dshai_discover → bili_discover`；`dshai_read_video + dshai_audience → bili_audience`；`dshai_draft_comment + dshai_list_drafts → bili_comment`（仅本地草稿，不接入 bus/cognition）；`dshai_subtitles → bili_watch(textOnly)`；`dshai_media_status → bili_media_status`。
- 总线同步：`bilibili.video + bilibili.audience → bilibili.audience`；`bilibili.subtitles → bilibili.watch(textOnly)`；新增热门模式 `bilibili.discover(mode=hot)`。
- 设置页新增工具徽标；catalog 生成器跳过 `bili_comment`。
## 0.3.64（2026-11-30）

- 多 P 缓存键带 cid：音频 `audio/<bvid>@<cid>`、视频 `<bvid>@<cid>@<height>`、帧目录 `<bvid>-<cid>`，不再跨 P 覆盖/误命中；清理也按 cid。
- 深处理时 wallMs 自动放宽到 300 秒（whisper/emotion2vec/说话人），避免画面被跳过。
- 跨窗口说话人：整条音频只分离一次并缓存（`diarization/<bvid>@<cid>.json`），窗口句子映射到全局 G1/G2…，代号按 G 编号稳定（A人/B人…）。
- 姓名注册表：同一会话内按 `bvid#cid` 记住 G→姓名，后续窗口沿用；姓名需通过校验（排除“画面里…/张一山在雪地上…”这类描述）。
## 0.3.61（2026-11-29）

- 姓名映射：从场景帧描述里提取“标签/名牌/字幕/引号里的名字”，按时间就近贴到说话人，替换 A人/B人；同时每个说话人取最多 2 帧找自己的姓名。
- 启发式说明：场景里出现的人不一定就是正在说话的人；只在时间就近时替换，保留 `nameSource: "scene"` 便于核对。
## 0.3.58（2026-11-29）

- 多人说话人命名改为 A人 / B人 / C人 / D人（按说话时长排序），不再用“主讲/说话人2”；单人仍叫“主讲”。
## 0.3.54（2026-11-29）

- 字幕路径也能做说话人：有官方字幕时，额外跑一次分离（不采信它的转写），把说话人按时间贴到字幕句子上；多人视频因此也能有 `speakerName` / `visual`。
## 0.3.52（2026-11-29）

- 说话人配画面：多人视频在说话人段落中点取帧，让视觉模型看「谁在说话 / 画面有没有姓名、字幕标签、角标」，结果写进 `segments[].visual` 与 `speakers[].visual`。
- 用途：镜头通常会给正在说话的人；旁白、游戏语音这类画面无人的情况，让视觉模型读作者加的字幕/标签来区分。
## 0.3.51（2026-11-29）

- 说话人命名修复：ASR 段重映射时保留 `speaker` 字段，`segments[].speakerName` 不再为空；分离阈值 0.5→0.6，复杂节目不再碎成十几个说话人。
- 多 P 提示：连读后若当前 P 未读完且后面还有 P，hint 写明「还有 N 个 P，读完可传 page=N 继续，不必从 P1 重来」，并返回 `pagesRemaining`。
- 工具参数：`dshai_watch` / `bilibili.watch` 支持 `autoNextPage`、`maxPages`。
## 0.3.50（2026-11-29）

- 真后台分段：预计 >128MB 的视频只下当前窗口需要的块（+下一块），立刻返回窗口文件；其余块后台继续（manifest 记录，失败下次续传）。
- ≤128MB 仍“下完再返回”；`backgroundPrefetchBytes` 可配（默认 128MB）。
- `sceneFrames` 支持 `baseOffset`：窗口文件从块起点开始时，时间戳仍按整条视频的秒数输出；临时窗口文件用完即删。
## 0.3.49（2026-11-29）

- 自动跨 P（可选）：`autoNextPage: true` 时，当前 P 读完会继续读下一 P，最多 3 个 P；每个 P 带独立 `summary`，结果里 `pages[]` 汇总。
- 默认不自动跨 P：DSHAI 自己决定；读完会返回 `nextPage` 提示「传 page=N 继续，不必从 P1 重来」。
## 0.3.48（2026-11-29）

- 跨窗口摘要：每段生成 `summary`（时间/类型/声音标签/首中尾三句），连看模式带 `summaries`。
- 说话人命名：说话最多的标「主讲」，其余「说话人2/3…」；结果里 `speakers[].name`、`segments[].speakerName`。
- 顺手修：连看循环漏传 asrEngine/stems/events/emotionModel/readText/segmented。
## 0.3.47（2026-11-29）

- 修 contentKind：单窗口会被 BGM 段骗成「音乐」；改为**多点采样（0/中/尾）+ 标题/分区音乐关键词**投票。实测：天然气讲解 → mixed（正常转写）；One Last Kiss → music（跳过 ASR）。
## 0.3.46（2026-11-29）

- 修清理逻辑：`done` 只表示窗口到结尾，不代表整条看完。改为记录**已看区间**（合并后存入 progress），只清“整块都在已看区间内、且不在当前窗口附近”的分段文件；覆盖率≥98% 才整条清。
- 清理后会删掉整片副本 `video.m4s`；下次需要时自动重下被清的块并重拼（实测 2.7 秒恢复）。
## 0.3.45（2026-11-29）

- 默认清晰度改为 720p（`defaultQuality`，可配 360/480/720/1080）；`readText` 仍强制 1080p。
- 分段下载上限：单块 128MB（`segmentMaxBytes`）、整片 512MB（`videoTotalMaxBytes`），5 分钟块优先，超限才缩短。
- 看完整条（done）后自动清掉该视频已下载的视频块，按需重下。
## 0.3.44（2026-11-29）

- Range 分段下载：解析 DASH sidx，把长视频切成 5 分钟级块（按码率自动降到 ≤64MB/块），每块一个 Range 请求，`seg-0001.m4s…` + `manifest.json` 记录顺序/字节/状态，断点续传；最后拼成 `video.m4s` 供 ffmpeg 解码。
- 触发条件：视频 >300 秒且预计 >64MB（或显式 `segmented: true`）；实测 800 秒 480p：3 块、28MB、5.8 秒下完，ffprobe 799.3 秒，700–760 秒取帧正常。
- 说明：当前是"分段顺序下载后返回"，异步后台预取还没做。
## 0.3.41（2026-11-29）

- 音乐视频 items 摘要：显示「音乐视频：… 声音：144.2 BPM · G# minor · 结构 4 段」，不再写“没有读到内容”；available 也算有内容。
- 读字模式 `readText: true`：强制 1080p、帧宽 1280，视觉提示词改为逐字读画面文字。
## 0.3.40（2026-11-29）

- contentKind 自动路由：librosa 判定为「音乐」的视频默认跳过 ASR（`reason: MUSIC_SKIP_ASR`），情绪/音乐/环境照常。
- emotion2vec 常驻服务（emotion_server.py，端口 18082）：模型只加载一次，第二次起每次约 8 秒。
- 路径整理：ASR 模型移到本地音频工具目录；Demucs 的 HF 缓存移到本地缓存目录；`check-media` 21 项。
## 0.3.39（2026-11-29）

- 细粒度情绪：`emotionModel: "emotion2vec"` 接入 emotion2vec_base_finetuned（8 类，CPU 约 8 秒/60 秒音频，含模型加载约 50 秒）。
- 修 items 摘要：Whisper 精读后 `notes/items` 也使用最终转写文本，不再显示 SenseVoice 旧文本。
## 0.3.37（2026-11-29）

- 修 VAD 真正的根因：DSH 桌面的 worker 跑在 Electron 自带 node 上，sherpa 的 `Vad` 对它创建的 ArrayBuffer 报 `External buffers are not allowed`。改为用 PATH 里的正常 node（配置 `nodePath`）。
## 0.3.36（2026-11-29）

- 修 VAD：sherpa 的 `Vad` 绑定不接受 `subarray`（External buffers are not allowed），改为传 Float32Array 副本，live 恢复 silero VAD。
## 0.3.34（2026-11-29）

- 声音理解四层：语言（SenseVoice/Whisper）、音乐（librosa：BPM/调性/结构/响度）、分离（Demucs 4-stem 比例）、情绪（SenseVoice emotion）/环境声（PANNs 527 类）。
- 新参数：`profile`（默认开，librosa 证据 + contentKind）、`asrEngine: sensevoice|whisper`、`stems`、`events`、`lyrics`；Whisper 默认 medium。
- worker：VAD 失败写入 `vadError`；能量兜底相邻段合并 1.2s；输出 emotion/events 汇总。
- 字幕路径也会跑一次 SenseVoice 取情绪/事件（`emotionProbe`）。
- bus 观察新增「声音/分离/情绪/环境声」行。
## 0.3.33（隔离区构建，2026-11-29）

- 歌词：Whisper 模型可配（`lyricsModel`，默认 small）；默认改为 **medium**（实测日文准确率明显更好）。
- 修复：`lyrics.py` 在 Windows 重定向 stdout 时用 GBK 导致中文/日文乱码，强制 UTF-8。
- 实测：BV1iR1TzmEis（日文歌）medium 正确识别「歯車」「喪失の予感」「すなわち傷つく」；small 均错。

## 0.3.32（隔离区构建，2026-11-29）

- 新增歌词通道：`lyrics:true` → Demucs 分离人声 + faster-whisper 转写（外部 Python 环境，配置 `lyricsDir`）；结果在 `audio.lyrics`。
- 媒体 CDN 白名单扩展到 B 站 P2P/边缘域：`bilivideo.cn`、`mountaintoys.cn`、`szbdyd.com`、`akamaized.net`。
- `dshai_watch` 超时放宽到 15 分钟（歌词处理需要）。

## 0.3.31（隔离区构建，2026-11-29）

- ASR worker 不再用 `sherpa.readWave`，改为 JS 解析 16-bit PCM WAV（live 环境里 readWave 读切片会抛错）。

## 0.3.30（隔离区构建，2026-11-29）

- ASR 失败时错误信息带上 worker stderr（最多 800 字符），便于定位 readWave 失败的真实原因。

## 0.3.29（隔离区构建，2026-11-29）

- 修复：`service` 创建 media 时没把 `cacheDir` 传下去（0.3.28 配置不生效）。

## 0.3.28（隔离区构建，2026-11-29）

- 缓存命中时从 `@<height>` 目录名恢复 `video.height`（不再返回 null）。
- `media.slice` 失败不再冒泡成整个工具失败，归入 audioError。

## 0.3.27（隔离区构建，2026-11-29）

- 修复：`dshai_watch` 的工具参数（textSource/binge/maxWindows/diarize/quality）虽然声明了 schema，但 execute 里没转发给 service，导致线上调用被静默丢弃（0.3.26 首次实测发现）。

## 0.3.26（隔离区构建，2026-11-29）

- 画面清晰度：watch 新增 `quality`（360/480/720/1080），playurl 带 qn；视频流按「≤请求高度里最接近的一档」选择；缓存目录按画质分开（`video/<bvid>@<height>`），旧 `<bvid>` 目录在 ≤480 时兼容复用；淘汰时保护所有 `bvid@*` 目录。
- 结果新增 `video{quality,height}`；测试增至 116 条。

## 0.3.25（隔离区构建，2026-11-29）

- 连看聚合修正：`budget.requests` 改为各窗口求和，帧数按实际抓取数统计（不是已描述数）。
- 实测：两段连看 16.8 秒、16 句、816 字；分 P / 音频特征 / 校正 / 分离均过。

## 0.3.24（隔离区构建，2026-11-29）

- 修复 `media.transcribe` 的 `diarize` 参数未透传（0.3.23 的构造函数签名不同，导致 --diarize 没传给 worker）。
- 实测：四说话人样本经 `media.transcribe({diarize:true})` 12.7 秒返回 S1/S4/S3，句子带 speaker。

## 0.3.23（隔离区构建，2026-11-29）

P1 除窗口内 Range 之外的五块：

- **分 P**：`client.view` 增加 `pageList`（cid/页码/时长）；watch 支持 `page` 参数；
  进度按 `bvid#pN` 分开存（单 P 仍用 bvid 兼容旧进度）；读完一 P 返回 `nextPage` 与 `page=N` 提示。
- **连看（binge）**：`binge:true` + `maxWindows`（1-6），一次调用按预算连续读多段，
  返回 `windows[]`、合并转写、聚合画面；总线写「连看 N 段」并列出每段来源/字数。
- **音频特征**：worker 输出 `features{rmsDb,peakDb,crestDb,silenceRatio,zcr,texture}`；
  纯音/持续声的静音比阈值错误已修（阈值不再超过峰值一半）。
- **专名校正**：`asrCorrections` 显式映射（长词优先），结果带 `corrections` 计数，总线写「已校正专名 N 处」。
- **说话人分离**：`diarize`（工具参数/配置）；模型放 `<asrModelDir>/diarization/{segment,embedding}.onnx`；
  worker 用 sherpa `OfflineSpeakerDiarization`，按重叠把句子归到 S1/S2…，结果带 `speakers`；
  总线多人时写「多人（N 人）」与每人时长。实测 57 秒四说话人样本：12.7 秒出 3 个说话人。
- 测试：bilibili-watch-v2 增至 109 条（音频特征/校正/分 P/连看/分离 共 26 条）。

## 0.3.22（隔离区构建，2026-11-29）

- **外部工具探测顺序**：新增 `resolveBinary()`——配置路径（存在才用）→ 插件 `vendor/ffmpeg/` → PATH；
  配置写了绝对路径但文件不存在时回落并在自检里标出。
- **自检升级**：`mediaStatus()` 新增 `ffmpegInfo{path,source,version,error,ffprobePath,ffprobeSource}`，
  缺 ffmpeg 时给出 `installHint`（`winget install Gyan.FFmpeg` 或配置 `ffmpegPath`）；
  watch 的 `FFMPEG_UNAVAILABLE` 错误也带上同样的安装指引。
- 运行时约定：`ffmpegPath`/`ffprobePath` 默认改为空（自动探测），有 vendor 时优先用包内副本。
- 测试：bilibili-watch-v2 增至 83 条（工具探测/版本/缺失提示 8 条）。

## 0.3.21（隔离区构建，2026-11-29）

本轮把定下来的 P0 做完（只动 staging）：

- **字幕仲裁进 watch**：新增 `lib/subtitle-window.js`。watch 先取官方字幕并算窗口覆盖率：
  ≥ `subtitleCoverageFloor`（默认 0.85）就用字幕（不跑 ASR），否则走 ASR 保证整窗覆盖；
  结果里新增 `audio.textSource`（subtitle/asr/unavailable）与 `audio.subtitle{available,coverage,lang,reason}`，
  `textSource: 'subtitle'|'asr'|'auto'` 可显式指定（强制字幕时允许不全字幕）。
  总线观察标题标注「官方字幕」并写明覆盖率，回退时写「字幕只覆盖 X%，已改用转写」。
- **请求预算**：单次 watch 最多 `maxRequests`（默认 12）次 B 站请求（API 与 CDN 都计数），
  超过即抛 `BUDGET_REQUESTS`，结果 `budget` 里带 `requests/maxRequests`。
- **缓存可换盘**：新增 `cacheDir` 配置（默认 `<数据目录>/media`），音频/视频/帧/临时文件都跟着走；
  `state.json`、ASR 模型仍在数据目录。
- 测试：bilibili-watch-v2 增至 75 条（新增字幕仲裁 14 条、请求预算 2 条、cacheDir 2 条）。

## 0.3.20（隔离区构建，2026-11-29）

- 媒体下载 GET 重试：`downloadMedia` 最多尝试 3 次（可配 `mediaRetries` / `mediaRetryBaseMs`），
  每次重试重新校验域名与大小、删半截文件再下；**只重试网络错误、408/429/5xx**，
  4xx、超大小、非白名单域名不重试（参考 humanism 1.7.1「仅 GET 传输异常最多三次」）。
  返回里带 `attempts`，便于观察是否重试过。
- 测试：bilibili-watch-v2 增至 57 条（新增 6 条重试断言）。

## 0.3.19（隔离区构建，2026-11-29）

- 媒体缓存自动淘汰：新增 `lib/cache-store.js`，按 mtime LRU 删除整 bvid 目录；默认总量 2GB、保留 14 天、预留 512MB。
  三条护栏（参考 SAOS-3624/dsh-video-storyboard 的 pruneMedia）：**exclude 的目录永不删也不计入**、
  **全局最新的目录永不删**（长片单个就可能超上限）、只删传入根目录内的目录；
  下载视频流前用 statfs 查磁盘余量（估算×1.5 + 预留），不够就报 `VIDEO_NO_SPACE` 回退雪碧图。
- `watchVideo` 每次开始前先淘汰（保护当前 bvid）；`mediaStatus()` 新增 `cache`（占用/上限/磁盘余量）。
- 新增配置：`cacheMaxBytes`（默认 2GB）、`cacheMaxAgeDays`（14）、`cacheMinFreeMb`（512）。
- 测试：bilibili-watch-v2 增至 51 条（新增 10 条缓存淘汰断言）。

## 0.3.18（隔离区构建，2026-11-29）

- 媒体缓存自动淘汰：新增 `lib/cache-store.js`（按 mtime LRU + 总字节上限 + 永不删最新/在用目录 + 磁盘余量预检），默认 2GB / 14 天 / 预留 512MB；`watchVideo` 每次开始前先淘汰（保护当前 bvid），`mediaStatus()` 暴露缓存占用。
在本机 refs 的参考项目基础上把"看视频"补完（只改 staging，不动线上）：

- 声学侦察先行：`lib/acoustic.js` 用 20ms RMS 判"有没有人声"；`detected=false` 时 ASR worker
  直接返回 `{noSpeech:true}`，**不再整段强制转写**（避免 Whisper/SenseVoice 在纯 BGM 上编模板句）。
- ASR 幻觉证伪：互不重叠的时间窗输出相同文本 / 文本多样化过低 → `suspect-duplicate`，
  转写不采信，但把判据写进观察（参考 xinhailaopo/video-watch-plus 的实测判据）。
- 画面两条路线：`video`（ffmpeg 镜头切点检测 → 切点处取帧，带时间码，宽度可配）与
  `sprite`（B 站 videoshot 雪碧图，低清）；auto 模式优先 video，超预算/失败自动回退，
  结果里如实报告走了哪条、文字可信度（`textRisk`）。
- 视觉提示词按路线降级：低清缩略图默认**禁止转述画面文字**，看不清就说看不清（同上的铁律）。
- 预算与限额：单次墙钟预算 `wallMs`（默认 120s）、视频流下载上限 `videoMaxBytes`（默认 64MB）、
  人工时长限额 `maxMediaSeconds`（可信配置，模型不能提高）。
- 工具与观察：`dshai_watch` 新增 `mode`（auto/video/sprite/off）；总线观察标题标注
  "没有人声 / 转写疑似幻觉 / 画面走哪条路线"，进度仍用 `nextFrom/done` 合并。
- `mediaStatus()` 增加 video/limits/speechGuard 三项自检。
- 新增 `tests/bilibili-watch-v2.test.mjs`（39 条，纯函数 + mock）；旧 `bilibili-watch.test.mjs`
  更新到新结构（37 条）。

## 0.3.16（原地补丁，2026-11-25）

- 新增“听懂视频”能力：watchVideo（服务层）/ dshai_watch（宿主工具）/ bilibili.watch（认知总线工具）。
  取 B 站 DASH 音轨（优先最低码率）→ ffmpeg 转 16k 单声道 wav → 本地 sherpa-onnx + SenseVoice int8 转写
  （带时间戳；子进程跑，崩了不带走宿主）→ 从 videoshot 雪碧图裁关键帧 → 可选 OpenAI 兼容视觉模型
  （含本地 llama.cpp + Qwen2.5-VL-3B，插件自己拉起 llama-server）描述画面。
- 按窗口读、可续读：默认 180 秒，返回 from/to/nextFrom/done；同一 bvid 再次调用且不传 from 时
  从上次进度继续（进度存 state.json 的 media.progress）。
- 新的只读外联：/x/player/playurl、/x/player/videoshot 两个公开接口；音轨/雪碧图走独立媒体下载通道，
  域名白名单（*.bilivideo.com / *.hdslb.com）、无 Cookie、限大小、限跳转、最多 3 跳。
- 新增能力项 video.media（PUBLIC_READ，默认 allow）与 mediaStatus() 自检（ffmpeg / ASR 模型 / 视觉通道 / 缓存目录）。
- 工具超时：dshai_watch 单独给 300 秒（其它工具仍 20 秒）。
- 新增 tests/bilibili-watch.test.mjs（34 条断言，全 mock，不联网）。

## 0.3.15 — 2026-11-19

- 首次登录即可用：新增配置 `ownerMid`（用户 B 站 mid）。扫码成功后自动绑定用户账号、初始化内容策略，并按 `socialAutoGrant` 签发 `dm:owner` read/send 会话授权；未配置 `ownerMid` 时保持旧行为。
- 新增 `tests/social-owner-bootstrap.test.mjs`：首次登录冷启动、重复 poll 不重复授权、未配置 ownerMid 的旧行为。
- 测试：Bilibili 插件 40 个测试文件逐文件通过。

## 0.3.5 — 2026-11-06

- 字幕：`readSubtitles({ full: true })` 可返回完整正文；默认仍保留 500–12000 字限制，`truncated` 反映真实截断。
- 评论：`readVideo` / `readAudience` 的评论正文不再截断到 400/800 字。
- 新增服务层 `listUserVideos({ mid, limit, order })`，返回 UP 主公开视频列表；**不新增 Agent 工具**，工具面仍为 7 个。
- 保持登录、owner-only、grant、dailySendMax、Budget、Autonomy 接口不变。
- 相关测试：Bilibili 201/201；隔离安装 0.3.5 验收通过；真实单条发送成功。
