# dsh-dshai-bilibili 功能详解

> 适用版本：`dsh-dshai-bilibili 0.3.16`（发布包）
> 运行环境：DSH 桌面版 0.2.2-rc 系列，Node.js ≥ 22
> 定位：DSHAI 的 B 站只读插件。所有能力以“观察”为主，不写账号内容，私信默认关闭。

---

## 1. 它是什么

`dsh-dshai-bilibili` 是给 DSHAI 用的 B 站插件，负责三件事：

1. **发现与查看公开内容**：热门、搜索、视频元数据、评论、弹幕、官方字幕；
2. **真正“看/听”视频**：本地转写、镜头切点取帧、画面描述、声音证据、说话人、多 P 续读；
3. **账号与许可**：扫码登录、只读授权、可选私信、本地草稿。

它本身不发送评论、不点赞、不投币、不发布；这些写操作在代码里没有实现。

---

## 2. 在 DSHAI 里的位置

### 2.1 两套工具

| 层 | 工具名 | 给谁用 |
| --- | --- | --- |
| 宿主工具 | `bili_discover`、`bili_audience`、`bili_comment`、`bili_watch`、`bili_media_status` | DSH 宿主 / 用户直接对话 |
| 总线工具 | `bili.discover`、`bili.audience`、`bili.watch`、`bili.browse`、`bili.media_status` | cognition 认知内核 |

两者共用同一个 B 站服务；总线工具只做只读适配，不额外拥有权限。

### 2.2 服务契约

其他插件可通过 `ctx.get('bilibili')` 访问：

- 内容：`summary`、`quota`、`lastObservation`、`swim`、`observePopular`、`readVideo`、`readSubtitles`、`readAudience`、`watchVideo`、`mediaStatus`、`listDrafts`、`draftComment`
- 账号：`accessState`、`loginStatus`、`startLogin`、`pollLogin`、`cancelLogin`、`logout`、`socialGrant` 等

---

## 3. 安装与接入

### 3.1 安装

必须用 Release 里的 `.tgz` 安装（`git` 目录安装不会带 `node_modules`）：

```powershell
dsh plugin --profile <profile> add file:D:\path\to\dsh-dshai-bilibili-0.3.16.tgz
```

### 3.2 最小配置

```yaml
- id: bilibili
  config:
    ownerMid: ''            # 可留空；首次扫码后绑定
    socialTransport: none   # 默认不读写私信
    socialAutoGrant: false
```

重启 DSH 后生效。

### 3.3 登录

设置页 → Bilibili → 扫码登录。登录成功即获得本次运行的只读浏览授权；凭证只存在内存，重启后失效。

---

## 4. 工具详解

### 4.1 `bili_discover` — 发现视频

| 参数 | 说明 |
| --- | --- |
| `mode` | `hot`（默认）看热门；`search` 按关键词搜 |
| `keyword` | search 模式必填，最多 80 字 |
| `limit` | 1–5，默认 3 |
| `order` | search 排序：`totalrank` / `click` / `pubdate` |

返回：视频元数据列表（标题、简介、UP、统计、bvid），搜索模式还会带规则挡下原因。

### 4.2 `bili_audience` — 视频是什么 + 观众在说什么

| 参数 | 说明 |
| --- | --- |
| `bvid` | 必填 |
| `cid` / `aid` | 分 P 或 av 号，可省略 |
| `commentLimit` | 评论条数 1–5，默认 5（正文完整） |
| `danmakuLimit` | 最多解析弹幕条数 1–50000，默认 2000 |

返回：元数据 + 评论样本 + 弹幕统计/样本。**不返回弹幕全量原文**。

### 4.3 `bili_comment` — 本地评论草稿

| 参数 | 说明 |
| --- | --- |
| `action` | `list` 查看最近草稿；`draft` 新建 |
| `kind` | `comment` 或 `dynamic` |
| `targetBvid` | 评论目标 BV（动态可空） |
| `text` | 正文 |
| `isTest` | 仅显式 true 标记为可清理测试草稿 |

只写本地，**不发送**；不接入 bus/cognition。

---

### 4.4 `bili_watch` — 看/听视频（核心）

默认一次读 **180 秒**（`seconds` 60–600），返回 `nextFrom`；同一个 `bvid` 下次不传 `from` 会接着读。超时上限 900 秒。

#### 4.4.1 文本来源

1. **官方字幕优先**：字幕覆盖率 ≥ `subtitleCoverageFloor`（默认 0.85）直接用字幕；
2. **覆盖率不够 → 本地 ASR**：避免把截断字幕当全文；
3. **音乐视频自动跳过 ASR**：多点声音证据 + 标题提示，避免把歌词/伴奏听成台词；
4. **Whisper 精读**：`asrEngine: "whisper"`，更准但慢；
5. **专名校正**：`asrCorrections` 配置可信映射，例如“巨神智能 → 具身智能”。

返回里会写清 `textSource`：`subtitle` / `asr` / `whisper` / `music` / `unavailable`，以及字幕覆盖率。

#### 4.4.2 画面

| 参数 | 说明 |
| --- | --- |
| `mode` | `auto`（默认）/ `video` / `sprite` / `off` |
| `frames` | 是否取帧，默认 true |
| `readText` | 读字模式：1080p + 帧宽 1280 + 文字优先提示词 |
| `quality` | `auto` / `360` / `480` / `720` / `1080` |

流程：

1. 优先下低码率视频流，用镜头切点取帧（`sceneThreshold` 默认 0.28）；
2. 视频流不可用/超限 → 回退 B 站雪碧图（低清）；
3. 配置了视觉模型时逐帧描述；
4. `readText` 适合 PPT、代码、字幕、界面截图。

每窗口默认最多取 `frameMax` 帧（默认 3，最大 6）。

#### 4.4.3 音频理解

| 能力 | 参数 | 说明 |
| --- | --- | --- |
| 声音证据 | `profile`（默认开） | librosa：BPM、调性、响度、结构，并推断语音/音乐 |
| 情绪 | `emotionModel` | `sensevoice`（4 类快）/ `emotion2vec`（8 类细） |
| 说话人 | `diarize` | 分离后按说话时长命名 A人/B人…；画面有名字时可替换 |
| 环境声 | `events` | PANNs 527 类，给出主要事件与计数 |
| 四轨分离 | `stems` | Demucs 4-stem 比例（慢） |
| 歌词 | `lyrics` | Demucs 分离人声 + Whisper 转写（慢） |

#### 4.4.4 下载与缓存

- `quality: auto` 使用 `defaultQuality`（默认 720）；
- 长视频可分段：5 分钟块、单块 `segmentMaxBytes`（默认 128MB）、整片 `videoTotalMaxBytes`（默认 512MB）、manifest 断点续传；
- 超过 `backgroundPrefetchBytes`（默认 128MB）走**真后台预取**：先返回当前窗口，其余后台下；
- 缓存目录 `cacheDir`，默认总上限 2GB、保留 14 天；按已看区间清理，整片覆盖 ≥98% 才整条清；
- 单次观看最多 `maxRequests`（默认 12）个请求，墙钟预算 `wallMs`（默认 120 秒）。

#### 4.4.5 多 P 与续读

| 参数 | 说明 |
| --- | --- |
| `page` | 指定第几 P（从 1 开始） |
| `autoNextPage` | 当前 P 读完自动续下一 P（默认关） |
| `maxPages` | 最多连几个 P（1–3，默认 3） |
| `binge` | 一次调用连续读多段 |
| `maxWindows` | 连看最多几段（1–6，默认 4） |
| `textOnly` | 只取字幕全文，不取画面/音频 |
| `full` / `maxChars` / `cid` | textOnly 的字幕范围控制 |

返回 `nextPage` 时，可按提示传 `page` 直接看下一 P，不必从 P1 重来。

#### 4.4.6 返回字段

| 字段 | 含义 |
| --- | --- |
| `items[]` | 观察条目（转写、画面、音乐、空段等），带 tags |
| `summary` | 本段摘要（时间、类型、BPM、调性、情绪、首中尾句） |
| `nextFrom` | 下一段起点（秒）；`done: true` 时为 null |
| `done` | 是否读到本 P 结尾 |
| `page` / `pageCount` / `nextPage` | 多 P 信息 |
| `audio` | 文本源、字幕覆盖率、语音证据、情绪、说话人、分离、事件、歌词 |
| `frames` | 取帧路线、切点数、每帧时间与描述、失败原因 |
| `video` | 清晰度、实际高度、是否后台 |
| `hint` / `next` | 下一步该怎么做（续读、下一 P、安装 ffmpeg 等） |
| `limitation` | 明确写出“只是抽样，不等于看完整条视频” |

#### 4.4.7 参数全表

`bvid`、`page`、`from`、`to`、`seconds`、`textOnly`、`full`、`maxChars`、`cid`、`frames`、`mode`、`textSource`、`binge`、`maxWindows`、`diarize`、`asrEngine`、`stems`、`events`、`segmented`、`autoNextPage`、`maxPages`、`readText`、`emotionModel`、`profile`、`lyrics`、`quality`。

---

### 4.5 `bili_media_status` — 能力自检

不联网，检查：

- ffmpeg / ffprobe 是否可用；
- ASR 模型目录是否存在；
- 视觉通道是否配置；
- 缓存目录与磁盘余量。

取帧/转写失败时先跑它，能直接看出缺哪一项。

---

## 5. ffmpeg 与本地模型

### 5.1 ffmpeg（必装）

看视频的音视频解码依赖本机 `ffmpeg.exe` / `ffprobe.exe`。缺失时返回 `FFMPEG_UNAVAILABLE`，提示：

```
winget install Gyan.FFmpeg
```

或配置：

```yaml
ffmpegPath: D:/tools/ffmpeg/bin/ffmpeg.exe
ffprobePath: D:/tools/ffmpeg/bin/ffprobe.exe
```

缺 ffmpeg 时不会推进 `nextFrom`，不会把“没读到”记成“看过了”。

### 5.2 语音模型（ASR）

```yaml
asrModelDir: D:/models/asr/sense-voice   # 需含 model.int8.onnx + tokens.txt
nodePath: D:/Program Files/nodejs/node.exe  # 建议显式给真实 node
```

- 默认 SenseVoice（sherpa-onnx）；
- `asrEngine: "whisper"` 走 faster-whisper（`lyricsModel` 默认 medium）；
- `sherpaDir` 默认用插件包内 `vendor/sherpa`，发布 tgz 已带；
- `nodePath` 很重要：DSH 自带的 Electron node 会让 silero VAD 报 `External buffers are not allowed`。

### 5.3 视觉模型（VLM，可选）

**本地 llama.cpp：**

```yaml
visionMode: local
visionLocalBinDir: D:/models/llama
visionLocalModel: D:/models/vlm/qwen25vl-3b-q4km.gguf
visionLocalMmproj: D:/models/vlm/qwen25vl-mmproj-q8.gguf
visionLocalPort: 18080
```

**任意 OpenAI 兼容接口：**

```yaml
visionMode: openai
visionBaseUrl: http://127.0.0.1:11434/v1
visionModel: qwen2.5-vl
visionApiKey: ''
```

视觉模型只影响“画面描述”；`visionMode: off` 时只做转写，不编造画面。

### 5.4 其他可选模型

| 能力 | 配置 | 缺失时 |
| --- | --- | --- |
| 说话人分离 | `asrModelDir/diarization/{segment,embedding}.onnx` | 跳过分离 |
| emotion2vec | `emotion2vecDir` | 回退 SenseVoice 4 类 |
| 环境声 | 事件模型目录 | 跳过环境声 |
| 四轨分离 | Demucs 环境 | 跳过分离比例 |
| 歌词 | `lyricsDir` + Whisper | 跳过歌词 |

### 5.5 缺失时的返回

| 场景 | 返回 |
| --- | --- |
| ffmpeg 缺失 | `FFMPEG_UNAVAILABLE` + 安装命令 |
| ASR 模型缺失 | `ASR_MODEL_MISSING` |
| 视觉未配置 | `VISION_NOT_CONFIGURED` |
| 取帧失败 | `FRAME_FAILED` / `SCENE_FRAMES_EMPTY`，带 detail |
| 视频超时长限额 | `MEDIA_TOO_LONG` |
| 请求超预算 | `BUDGET_REQUESTS` |

原则：**缺什么说什么，不假装看过**。

---

## 6. 配置参考

```yaml
- id: bilibili
  config:
    # 账号与权限
    ownerMid: ''
    socialTransport: none
    socialAutoGrant: false

    # 读取限额（滚动小时 / UTC 计数日）
    readHourly: 300
    readDaily: 2000

    # 音视频
    ffmpegPath: D:/tools/ffmpeg/bin/ffmpeg.exe
    ffprobePath: D:/tools/ffmpeg/bin/ffprobe.exe
    asrModelDir: D:/models/asr/sense-voice
    nodePath: D:/Program Files/nodejs/node.exe
    lyricsModel: medium            # Whisper 精读/歌词用的模型

    # 视觉
    visionMode: local             # off / local / openai
    visionLocalBinDir: D:/models/llama
    visionLocalModel: D:/models/vlm/qwen25vl-3b-q4km.gguf
    visionLocalMmproj: D:/models/vlm/qwen25vl-mmproj-q8.gguf

    # 下载与缓存
    defaultQuality: 720
    segmentMaxBytes: 134217728
    videoTotalMaxBytes: 536870912
    backgroundPrefetchBytes: 134217728
    cacheDir: D:/data/dshai/media
    cacheMaxBytes: 2147483648
    cacheMaxAgeDays: 14

    # 取帧
    frameMax: 3
    frameWidth: 640
    sceneThreshold: 0.28
    videoMaxSeconds: 900
    videoMaxBytes: 67108864
    wallMs: 120000
    maxRequests: 12

    # 文本
    subtitleCoverageFloor: 0.85
    asrCorrections: { "巨神智能": "具身智能" }
    maxMediaSeconds: 0
```

---

## 7. 数据与缓存

- 数据目录：`$DSH_HOME/dsh-dshai/bilibili/`
- `state.json`：身份、策略、配额、历史，**不含凭证**
- 凭证：只在运行期内存，重启失效
- 媒体缓存：`cacheDir`（默认 `<数据目录>/media`），音频/视频/帧/临时文件
- 清理：按已看区间删旧块；整片覆盖 ≥98% 才整条清；缓存超限按最久未用淘汰

---

## 8. 权限与安全

### 8.1 能力表

已实现并默认可用的公开只读能力：

- `feed.popular.read` 热门
- `video.read` 视频信息
- `video.search` 视频搜索
- `video.subtitles` 官方字幕
- `video.audience` 弹幕与评论
- `video.media` 视频内容（转写 + 画面）

可选、需登录/授权：

- `dm.read` 读取用户私信
- `dm.send` 发送用户私信（受绑定、每日上限、Budget、幂等约束）

未实现、不可用：

- 点赞、投币、收藏、转发、发动态、发评论、发弹幕、上传、直播写入等全部写操作。

### 8.2 登录即授权

- 扫码成功并校验通过后，获得本次运行的只读浏览权限；
- 未配置 `ownerMid` 时需手动 `socialBind`；配置后可自动绑定；
- `socialAutoGrant: false` 时私信仍需手动 `socialGrant`；
- `logout()` 会中止在途请求、撤销全部授权、清除内存凭证。

### 8.3 安全边界

- 只连 `https://api.bilibili.com`，只读路径白名单；
- GET、`redirect: error`、30 秒超时、响应上限 8MB；
- HTTP 412/429 或风控码触发全局暂停，指数退避，最长 40 分钟；
- 单次请求至少间隔 3 秒；
- Cookie 只在 `nav` 校验时携带，不写日志、不进 API 响应。

---

## 9. 设置页

- 扫码登录 / 退出登录；
- 账号状态、本次运行权限；
- 读取配额（小时/日）；
- 能力 Policy 开关；
- 私信授权与发送状态；
- 版本与工具徽标。

---

## 10. 典型用法

看一个 BV：

```text
bili_watch({ bvid: "BV1...", from: 0, seconds: 180 })
```

只有标题时先搜：

```text
bili_discover({ mode: "search", keyword: "关键词" })
→ 拿 bvid → bili_watch({ bvid })
```

多 P 指定第 2 P：

```text
bili_watch({ bvid: "BV1...", page: 2, from: 0, seconds: 300 })
```

只读字幕全文：

```text
bili_watch({ bvid: "BV1...", textOnly: true, full: true })
```

排障：

```text
bili_media_status()
```

---

## 11. 已知限制

- 本地模型、ffmpeg 不随包附带，需要自行安装/配置；
- 画面只是按镜头切点抽样几帧，不等于看完整条视频；
- 转写/画面描述都有模型误差，结果里会标注；
- 多人分离在重叠说话、嘈杂环境下可能合并误差；
- 音乐视频默认跳过 ASR，歌词需显式 `lyrics: true`；
- 私信默认关闭，写操作全部未实现；
- 登录凭证不持久化，重启需重新扫码；
- 本地视觉服务首次加载需要时间，超时会返回明确原因。

---

## 12. 验证与测试

```powershell
node tests/bilibili-watch.test.mjs
node tests/bilibili-watch-v2.test.mjs
node tests/bilibili-tools.test.mjs
```

- `bilibili-watch`：看视频主链路
- `bilibili-watch-v2`：字幕/ASR/取帧/预算/分 P 等契约
- `bilibili-tools`：工具参数与返回

---

## 13. 工具名变更与使用注意

本次更新起工具名合并/改名：宿主侧统一为 `bili_*`，总线侧统一为 `bili.*`。旧名不再注册，但读取旧数据时会自动归一。

### 13.1 新名字

| 层 | 新名 | 说明 |
| --- | --- | --- |
| 宿主 | `bili_discover` | 热门 / 搜索 |
| 宿主 | `bili_audience` | 元数据 + 评论 + 弹幕 |
| 宿主 | `bili_comment` | 本地草稿（不发布） |
| 宿主 | `bili_watch` | 看/听视频 |
| 宿主 | `bili_media_status` | 能力自检 |
| 总线 | `bili.discover` | 热门 / 搜索 |
| 总线 | `bili.audience` | 元数据 + 评论 + 弹幕 |
| 总线 | `bili.watch` | 看/听视频 |
| 总线 | `bili.browse` | 只读热门（旧 browse） |
| 总线 | `bili.media_status` | 能力自检 |

### 13.2 旧名 → 新名

```text
bilibili.browse     → bili.browse
bilibili.discover   → bili.discover
bilibili.video      → bili.audience
bilibili.audience   → bili.audience
bilibili.subtitles  → bili.watch
bilibili.watch      → bili.watch

dshai_swim          → bili_discover
dshai_discover      → bili_discover
dshai_read_video    → bili_audience
dshai_audience      → bili_audience
dshai_subtitles     → bili_watch
dshai_watch         → bili_watch
dshai_media_status  → bili_media_status
dshai_draft_comment → bili_comment
dshai_list_drafts   → bili_comment
```

### 13.3 会自动处理的部分

- `skills/tool-usage.json`：读取时把旧名归一到新名，并把旧名/新名的次数合并成一条；
- `memory.nextToolHints`：读取时归一，避免下一轮去调不存在的工具；
- `memory.pendingSearch.results`：读取时归一；
- 总线配置 `allowTools`：旧名会先归一，再和新注册表匹配；
- 提示词、catalog、工具列表：发布包内已统一成新名。

### 13.4 需要手动改的部分

以下内容不会被自动重写，看到旧名要手动替换：

- 你自己写的提示词、技能、脚本、自动化流程；
- 旧日记/旧记忆正文里的“用 bilibili.watch 看过”这类描述（只是文本，不影响新调用）；
- 旧观看进度（`source.tool` 是 `bilibili.watch`）不会和新进度合并，但新观看会正常记；
- 第三方插件里按旧名调用的代码。

### 13.5 配置白名单示例

如果 profile 里限制了 `allowTools`，请写新名（写旧名也会被归一）：

```yaml
- id: cognition-bus
  config:
    allowTools:
      - bili.browse
      - bili.discover
      - bili.audience
      - bili.watch
      - bili.media_status
```

### 13.6 自查

接入后先跑：

```text
bili_media_status()
```

再用 `bili_watch` 看一段；如果她仍然说旧名，让她重新 `tools.list` 或直接按新名调用。
