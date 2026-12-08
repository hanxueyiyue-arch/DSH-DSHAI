# DSHAI 独立版（DSH 插件）

> **第三方、非官方项目 · Alpha 阶段**
>

> **独立版**面向 DSH 用户，由 DSH 管理模型配置和调用。
> 本地模型原型属于开发侧实验，不随本仓库发布。
> 仓库：<https://github.com/hanxueyiyue-arch/DSH-DSHAI> · 最新版本：[v0.5.0](https://github.com/hanxueyiyue-arch/DSH-DSHAI/releases/tag/v0.5.0)
>
> 这不是 DeepSeek 官方项目，与 DeepSeek / Bilibili 均无隶属或背书关系。
> 目前处于 Alpha：接口、配置项、数据格式都可能变，已知问题和未完成项在文末列出。
>
> **⚠️ 装之前先看这一条**：cognition 的模型调用**默认开启**。装上并配好模型服务后，
> 每一次决策、抽取、反思、日记都会产生**真实的付费调用**。请先确认账号余额、
> 想好每天大概花多少；要硬限额就先装好 `dsh-dshai-budget`（不装也能跑，只是没有硬限额）。
> 想零成本试用：把 `cognition.model.enabled` 改成 `false`，其余功能照常。
>
> 其余默认都是「关着」的——不扫码、不读私信、不自主调度。

DSHAI 是跑在 DeepSeek Harness（DSH）上的一组插件：一个会记事、有倾向、能自己安排日程的认知内核，加上它用的工具总线、B 站只读工具，以及可选的预算闸门。

## 包含的包

| 包 | 版本 | 作用 | 运行时依赖 |
|---|---|---|---|
| `dsh-dshai-cognition` | 0.5.0 | 认知内核：记忆、倾向、日程、精力、反思、日记 | 无（DSH 提供模型服务） |
| `dsh-dshai-bus` | 0.0.12 | 意图总线、用户会话、B 站工具 | 无 |
| `dsh-dshai-bilibili` | 0.3.16 | B 站只读工具（热门/搜索/视频/字幕/弹幕评论/看视频）；可选扫码登录与私信 | `@deepseek-ai/*`（已打包进 Release tgz）；另需本机 **ffmpeg** + 本地模型（不随包，见下文配置） |
| `dsh-dshai-budget` | 0.5.2 | 可选的每日金额硬限额；默认不启用 | 无 |

源码在 `packages/`；可安装的 tgz 在 `dist/`（对应 GitHub Release 资产）。回归测试在 `tests/`。

B 站插件的完整功能说明（工具、参数、模型、错误码、安全边界）见 [BILIBILI.md](BILIBILI.md)。

### ffmpeg 与看视频模型（bilibili，需自行下载配置）

`bili.watch` / `bili_watch` 的“看视频”依赖本机 **ffmpeg**（视频/音频解码）和可选的本地模型；这些**都不随 tgz 附带**。不装也能用于字幕、元数据、搜索，不会把没看过的内容说成看过。

#### 1. ffmpeg（必装，否则只能读字幕）

- 需要 `ffmpeg.exe` 和 `ffprobe.exe`；
- 安装：`winget install Gyan.FFmpeg`，或从 ffmpeg.org 下载后把路径写进 profile；
- 缺 ffmpeg 时 `bili_watch` 会返回 `FFMPEG_UNAVAILABLE`，并提示安装命令与配置项；不会推进观看进度。

#### 2. 本地模型（可选，按需下载）

| 能力 | 配置项 | 说明 |
| --- | --- | --- |
| 语音转写 | `asrModelDir` | sherpa-onnx 模型目录（默认 SenseVoice）；也可用 Whisper 精读 |
| 画面描述 | `visionMode` / `visionLocalBinDir` / `visionLocalModel` / `visionLocalMmproj` | `local` 时用 llama.cpp + GGUF；也可用 `openai` 接任意 OpenAI 兼容视觉接口 |
| 说话人分离 | `asrModelDir` 下的 `diarization/` | 缺了就跳过分离，不阻塞转写 |
| 情绪/环境声 | `emotionModelDir` / 事件模型目录 | 缺哪个只降级对应能力 |

模型只给路径，不强制某一个文件；但引擎格式要匹配（SenseVoice/Whisper、llama.cpp/OpenAI 兼容）。缺失时返回 `ASR_MODEL_MISSING`、`VISION_NOT_CONFIGURED` 等明确原因。

#### 3. 如何接入 DSHAI

装好 tgz 后，在你的 profile（通常是 `cordis.patch.yml`）里给 `bilibili` 加配置，重启 DSH 即生效：

```yaml
- id: bilibili
  config:
    # 必装：ffmpeg 解码器
    ffmpegPath: D:/tools/ffmpeg/bin/ffmpeg.exe
    ffprobePath: D:/tools/ffmpeg/bin/ffprobe.exe

    # 可选：本地语音模型（sherpa-onnx / SenseVoice）
    asrModelDir: D:/models/asr/sense-voice

    # 可选：本地视觉模型（llama.cpp）
    visionMode: local
    visionLocalBinDir: D:/models/llama
    visionLocalModel: D:/models/vlm/qwen25vl-3b-q4km.gguf
    visionLocalMmproj: D:/models/vlm/qwen25vl-mmproj-q8.gguf

    # 或者：任意 OpenAI 兼容视觉接口
    # visionMode: openai
    # visionBaseUrl: http://127.0.0.1:11434/v1
    # visionModel: qwen2.5-vl

    # 可选：缓存目录（视频/音频/帧）
    cacheDir: D:/data/dshai/media
```

接入后她会拿到两个工具：宿主侧 `bili_watch`（下划线），总线侧 `bili.watch`（给认知内核）。看视频时默认读 3 分钟，用 `nextFrom` 续读；`page` 指定分 P；`textOnly: true` 只取字幕全文。

> **给 AI 的一句话**：请帮我在这台电脑上把 DSHAI 的 B 站看视频配好——检查并安装 ffmpeg/ffprobe，找到或向我确认本地 ASR/视觉模型目录，备份后修改我的 DSH profile（`cordis.patch.yml`）里 `bilibili` 的 `ffmpegPath`、`ffprobePath`、`asrModelDir`、`visionMode` 等配置，改完告诉我怎么重启、用 `bili_media_status` 和 `bili_watch` 验证；缺模型时先列出需要下载的模型和官方下载方式，不要编造链接。

## 测试怎么跑

逐个文件执行（**不要用 `node --test`**：Windows 下它可能因 spawn 权限报 EPERM）：

```powershell
Get-ChildItem tests -Filter *.test.mjs | ForEach-Object { node $_.FullName }
```

每个文件打印 `PASS` / `FAIL` 行，末行是 `结果：N 通过 / M 失败`。

## 环境

- DSH 桌面版（0.2.2-rc 系列）；
- Node.js ≥ 22；
- 只有 cognition 需要模型服务（`deepseek-account`）；**模型调用默认开启**，会产生真实付费调用，详见下方说明。

## 安装

从 [Releases](https://github.com/hanxueyiyue-arch/DSH-DSHAI/releases) 下载四个 `.tgz`（版本要和下面一致，对不上会装错分支），然后：

```powershell
dsh plugin --profile <profile> add file:D:\path\to\dsh-dshai-cognition-0.5.0.tgz
dsh plugin --profile <profile> add file:D:\path\to\dsh-dshai-bus-0.0.12.tgz
dsh plugin --profile <profile> add file:D:\path\to\dsh-dshai-bilibili-0.3.16.tgz
# 可选
dsh plugin --profile <profile> add file:D:\path\to\dsh-dshai-budget-0.5.2.tgz
```

当前版本（v0.5.0）的直链：

| 包 | 下载地址 |
|---|---|
| cognition 0.5.0 | [dsh-dshai-cognition-0.5.0.tgz](https://github.com/hanxueyiyue-arch/DSH-DSHAI/releases/download/v0.5.0/dsh-dshai-cognition-0.5.0.tgz) |
| bilibili 0.3.16 | [dsh-dshai-bilibili-0.3.16.tgz](https://github.com/hanxueyiyue-arch/DSH-DSHAI/releases/download/v0.5.0/dsh-dshai-bilibili-0.3.16.tgz) |
| bus 0.0.12 | [dsh-dshai-bus-0.0.12.tgz](https://github.com/hanxueyiyue-arch/DSH-DSHAI/releases/download/v0.5.0/dsh-dshai-bus-0.0.12.tgz) |
| budget 0.5.2 | [dsh-dshai-budget-0.5.2.tgz](https://github.com/hanxueyiyue-arch/DSH-DSHAI/releases/download/v0.5.0/dsh-dshai-budget-0.5.2.tgz) |

> **bilibili 必须用 tgz 安装。** 它运行时需要 `@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery` 等包，这些包在 npm 上没有匹配版本，已通过 `bundledDependencies` 打进 tgz 的 `node_modules`。从 git 目录直接安装不会带依赖。

## 配置

配置写在你自己的 profile 里（不要改包内文件）。示例：

```yaml
- id: cognition
  config:
    stateRoot: D:/data/dshai/cognition   # 记忆/倾向/日记都放这里
    timeZone: Asia/Shanghai
    cognition:
      loop: true
      model:
        enabled: true
        provider: deepseek-account
        model: deepseek-flash
        agentPreset: dshai
    recall:
      mode: p4
      association: true
    personality:
      enabled: true
    journal:
      enabled: true

- id: bilibili
  config:
    ownerMid: ''
    # 默认 none：不读不写私信；real-read 只读；real-send 读取+发送（需自行承担平台规则风险）
    socialTransport: none
    socialAutoGrant: false

- id: cognition-bus
  config:
    scheduler:
      enabled: false
    ownerSession:
      enabled: false
      sendMode: dry-run
```

### 预算（可选）

`dsh-dshai-budget` 默认 `disabled: true`，装了不会运行。要启用：

1. 先写 `<DSH_HOME>/dsh-dshai/budget/config.json`，至少包含 `limits.tokens`、`limits.cost.micros`、`limits.cost.currency: CNY` 和 `prices`；
2. 再把 profile 里的 `budget` 条目改为 `disabled: false`。

**没配置就启用，cognition 的付费调用会被预算闸门阻断。** 不打算配置就别装，cognition 没有 budget 也能正常运行。

## 数据

默认数据目录（`DSH_HOME` 下的 `dsh-dshai/`）：

```
dsh-dshai/cognition/   cognition 的记忆、倾向、日记、日程、技能
dsh-dshai/bilibili/          B 站账号、策略、面板状态
dsh-dshai/bus/              总线诊断
dsh-dshai/budget/            预算配置、账本、储蓄
```

升级时沿用原 profile 的 `stateRoot`。Cognition 0.5.0 首次打开旧数据目录时会备份旧记忆，把记忆和可核实的原话引用导入 B；迁移遇到错误时继续读写旧库，并记录失败原因。跨机器迁移先复制旧数据目录，再在插件配置顶层指定 `stateRoot`。B 站登录凭证只存在运行期内存，重启后需要重新扫码。

## 构建发布包

在每个 `packages/<name>` 目录里：

```powershell
npm pack
```

bilibili 的 `package.json` 里已声明 `dependencies` + `bundledDependencies`，`npm pack` 会把依赖一并打进 tgz（约 9.6 MB，含 sherpa 原生库；模型仍不包含）。把产物放到 `dist/` 并上传到 GitHub Release。

## 本次更新（V0.5.0 · 2026-12-08）

- **B 记忆库**：长期记忆、原始经历、工作进度分库管理；`memory.json` 首次升级会先备份，再按旧编号导入；导入失败自动回退旧库。
- **主动做事**：接入本地 A 引擎语义，模型可选择“做 / 休息 / N 分钟后再看”；预约到点只醒一次，重启不重复派发。
- **独立版模型**：只使用 DSH 配置的宿主模型，不再包含本地 1.7B / Ollama 的运行参数。
- **设置页**：概览显示版本、当前记忆后端、迁移状态和主动状态；记忆页读取当前使用的库；B 站设置页移除失效入口。设置 → DSHAI 设置 → 记忆 里可点「迁移并切换到 B 库」，会先备份再迁移，失败继续用旧库。
- **B 站看视频（bili.watch / bili_watch）**：本地转写 + 镜头切点取帧 + 可选画面描述；支持分 P、`page` 指定、`nextFrom` 续读、字幕全文（`textOnly`）、多窗口连看。缺 ffmpeg / 模型时明确返回原因，不推进进度、不假装看过。
- **看视频记忆**：观看回执的 `nextFrom` 写入 B 工作记忆（“看到 mm:ss”）；工具结果经 `memoryBridge.observe()` 落 B，最近观察直接进入她的模型输入，避免“看完就忘”。

升级提示：要启用 B 记忆，请显式配置：

```yaml
- id: cognition
  config:
    bMemory:
      enabled: true
      sole: true
      focusWriter: b
```

不配置 `bMemory` 则继续使用旧库；主动行为、预算、外发仍各自独立开关。

## 本次更新（2026-11-26）

### cognition 0.4.1：修复"新装用户无法设置身份"

**问题**：全新安装时，人设卡会在用户还没填任何内容之前就被创建并锁定
（`initial` 全是 null，`locked: true`）。于是设置页点保存会被后端直接拒绝
（`reason: persona-locked`），而前端仍然提示"身份已保存"——**假成功**。

**修复**：

- 身份不完整（缺姓名或缺性别）时，**不再生成人设文件、也不锁定**，留给用户完成初始化
- 姓名和性别都填好后，才落盘并锁定；此后写入会被拒绝
- 设置页现在会显示真实结果：`身份已保存，人设已锁定` / `已保存（性别未填，人设尚未锁定）` / `初始人设已锁定，不能再修改`

**新增回归测试** `tests/persona-init.test.mjs`（25 条断言）：空身份不锁定、部分填写不锁定、
齐全后锁定、二次读取幂等、锁定后 `appendHistory` 不覆盖 `initial`、`derivedPersona` 从记忆派生。

顺带修掉一个**时间相关的 flaky 测试**：`tick-schedule-bus.test.mjs` 原先假设"当前段一定是白天段"，
在 00:00–08:00 之间运行必然失败；已改为按真实小时判断。

**说明**：加版本号是因为改了行为（设置页从"假成功"变成真实生效），
bilibili / bus / budget 版本不变。

## 本次更新（2026-11-25）

### cognition 0.4.x：记忆更新关系的替换词门槛

同一主题的新记忆要让旧记忆失效（`update`），现在除了标题相似，还要求新内容里出现**明确的替换说法**
（改成 / 改为 / 换用 / 换成 / 调整成 / 升级到 / 作废 / 取代 / 不再 / 取消 等）。

起因是线上数据实测：8 对被判成"更新"的记忆里，正文相似度只有 0.152~0.514，全部是**标题相同但讲的是另一件事**
（典型来源是「更正：X」这种标题把不同对话塞进同一主题）。而"真更新"与"真误伤"的正文相似度区间完全重叠
（0.061~0.391 vs 0.032~0.250），任何字符相似度阈值都会同时漏放和误伤，所以改用语义硬门槛。

### bilibili 0.3.16：让"看过"和"看过元信息"可区分

- `dshai_read_video` 的描述改写：明确它只拿到标题/简介/评论，要了解视频内容必须调 `dshai_subtitles`；
- `readVideo` 返回值新增 `next` 字段，直接给出下一步该调什么；
- `readSubtitles` 返回值新增 `nextFrom`：被 `maxChars` 截断时等于最后一句的 `to`，可据此续读；
  区间读到头或无可读内容时为 `null`。

### 预算闸门：区分「没装」和「装了但坏了」

之前 `budget` 服务取不到时会落到"没有预算"分支，**静默放行付费调用**。现在分三态：

| 状态 | 判定 | 行为 |
|---|---|---|
| 没装 / 用户主动禁用 | `ctx.get('budget')` 返回 `null`/`undefined` | 照常调模型（预算不是强制依赖） |
| 已注册但服务异常 | 取服务抛错，或返回对象缺 `reserve`/`settle` | **拒绝付费调用**，抛 `BUDGET_BLOCKED`，回落确定性策略 |
| 正常 | 接口齐全 | 预留 → 调用 → 结算；拿不到 usage 时不按 0 结算 |

### 模型调用默认开启

`cognition.model.enabled` 默认为 `true`。开启状态下每一次决策、抽取、反思、日记都会产生**真实付费调用**，
所以装之前请先确认三件事：① 账号里有余额；② 已想好每天大概花多少；③ 要硬限额就装好 `dsh-dshai-budget`。

想零成本试用：在 profile 里把它改成 `false`。此时认知循环、记忆读写、日记、日程仍然工作，
只是"这一轮说还是不说、做什么"走确定性策略而不是模型判断，不会产生任何模型费用。

另外 `agentPreset` 是可选依赖：全新环境没装配套预设包时，cognition 会跳过挂载并按无预设继续，
不会因此让模型调用失败。

### 预设缺失不再导致调用失败

`cognition.model.agentPreset` 指向的预设是**可选依赖**。全新环境只装了 cognition、没装配套预设包时，
之前 `agentPresets.mount` 会抛错并让整次模型调用失败。现在挂载失败只记一条警告，按"无预设的裸 Agent"继续。

### 发布前脱敏

- `lib/self/tendency-seed.json` 清空：不再携带任何来自真实运行环境的倾向、反思记录、记忆引用与时间戳；
  种子导入机制保留（`items` 为空 = 没有种子，启动迁移直接跳过），使用者可自行按格式填写。
- 本地绝对路径、账号 mid、cookie/token、会话 id、个人化的角色名与对话称呼、测试里的真实视频号与真实对话片段，
  全部替换或移除。复扫 9 类标记均为 0 处。
- 第三方依赖（13 个，均 MIT）的 LICENSE 与版权声明随 tgz 保留。

### 验证状态

```
383 条断言通过 / 0 失败（21 个测试文件，逐个执行）
4 个包入口均可 import，导出结构正常
4 个 tgz 已重新打包，内容复查无个人数据残留
```

### 已知问题与未完成（不要求本轮修完）

1. **真正理解视频**：目前只有标题、简介、评论、官方字幕；没有画面理解，也没有音频转写。
   很多视频没有官方字幕，此时 `dshai_subtitles` 会明确返回 `SUBTITLE_EMPTY`。
2. **观察合并的覆盖面**：只有 `bilibili.video/subtitles/audience` 会生成合并键，`discover`（搜索列表）不生成，
   所以"搜到过"和"看过"目前是两条独立记忆。
3. **偏好层重复只在写入侧合并**：`findSimilarPreference`（阈值 0.72）能拦住新写入的重复偏好，
   但历史上已存在同主题多条时，注入侧不会再去重（试过三种文本相似度量，都会误伤，所以放弃）。
4. **`reflection` 直写记忆绕过质量门**：反思链路直接写 `memory.json`，不经过 `scoreMemoryQuality`，
   这些条目没有质量分档。数量少，暂未统一。
5. **正文字符相似度无法区分「同一件事的新说法」与「同标题不同事」**：实测两者区间完全重叠，
   目前靠替换词这个语义门槛兜底，仍有漏判可能。
6. **QQ 插件未包含**：尚未完成，不在本次发布范围。
7. **Budget 三态有一个判不了的空档**（记录，不在本轮修）：
   闸门同时读 `ctx.get('budget', false)`（宽松）和 `ctx.get('budget', true)`（严格）来区分
   「没装」「失活」和「正常」。它能覆盖**服务仍注册但提供者非 ACTIVE** 的失活情形，
   但**无法区分「用户主动禁用」和「服务故障注销」**——这两种情况在宽松读取里都是 `undefined`，
   闸门会按「没装」处理并放行付费调用。
   要精确区分需要读「用户实际是否启用了 budget」的配置状态；那属于不可靠的旁路猜测，
   所以**保持 Budget 为可选插件、不做状态推断**。遇到预算账本异常时，请先确认 budget 插件本身是否还在运行。
8. **Alpha 阶段**：数据格式（`memory.json` / `behavior.json` / `trace/*.jsonl`）可能随后续版本迁移，
   升级前请自行备份 `stateRoot`。

### 已知问题：从源码构建而不是装 tgz

`dsh-dshai-bilibili` 的 13 个依赖（`@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery`、
`@deepseek-ai/cordis` 等，版本固定在 `0.2.2-rc.2` / `3.19.0` / `4.1.0`）**不在 npm 公共 registry 上**
——它们随 DSH 本体分发。所以：

- 从 git 仓库直接 `npm install` / `npm pack` **会因为依赖解析失败而构建不出来**；
- 官方安装包（`dist/` 里的 tgz）通过 `bundledDependencies` 把这些依赖一并打进去了，所以能直接装；
- 想从源码构建，得先把这些包从你自己的 DSH 安装里取出来（例如从 DSH 的 `node_modules`
  或 `app.asar` 内提取）放到能解析的路径，再执行 `npm pack`。

另外三个包（`cognition` / `budget` / `bus`）没有这个限制，但它们的运行前提同样依赖 DSH 宿主。

## 注意

- B 站接口为非官方接口，使用需遵守平台规则；默认不读不写私信，请自行评估 `real-send` 的风险。
- 登录凭证只保存在当前进程内存，不落盘；但本地状态文件仍可能包含你的 B 站 mid、浏览记录等，请勿把 `dsh-dshai/` 数据目录提交到公开仓库。
- **从旧版本升级时保留原数据目录**：旧版把数据放在 `bili-fish/`，新版默认用 `dsh-dshai/`。
  升级后如果发现记忆、日记、预算账本"空了"，是路径没对上。二选一：
  1. 在 profile 里把 `stateRoot` 指到旧目录（**顶层配置项，不在 `cognition:` 下面**）；
  2. 或把 `<DSH_HOME>/bili-fish/` 整个改名为 `<DSH_HOME>/dsh-dshai/`。
  换目录前先备份；`stateRoot` 里的 `memory.json` / `behavior.json` 是这个项目的全部历史。
- 本项目按 MIT 协议提供，不提供任何担保。

## License

MIT
