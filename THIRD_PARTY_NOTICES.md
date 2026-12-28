# LumiaCut 第三方版权与开源许可声明

LumiaCut 默认使用 OPPO Sans 4.0。内置合成音效按 CC0 提供。工坊公开分享（YAML / JSON 配方及公开分享 ZIP）默认不包含参考视频、原声、分离音轨和完整逐字稿，并完整保留原作者与配方许可声明。本地完整备份 ZIP 包含参考切片、逐字稿及提取的音轨，仅适用于个人备份或已获明确授权的协作场景。

## 1. 商用字体白名单与显著声明（Prominent Notice）

- **OPPO Sans 4.0**：本软件界面、模板、封面、预览及导出默认视频文字统一使用 **OPPO Sans 4.0** 字体。
  - 版权所有：Copyright 2024 Guangdong OPPO Mobile Telecommunications Corp., Ltd.
  - 授权协议：OPPO Sans Fonts License Agreement（完整协议见 `apps/desktop/assets/fonts/oppo-sans/OPPO Sans 4.0 License Notice.txt`）。
  - 本软件未对 OPPO Sans 字体文件作任何修改，且不将其作为独立字体软件再分发。
- **商用字体白名单**：工程、AI 工具调用、模板、封面、预览和导出（含 ASS 字幕）统一校验商用字体白名单，仅允许：
  - `OPPO Sans`（OPPO Sans 字体授权协议）
  - `Noto Sans CJK SC` / 思源黑体（SIL OFL 1.1）
  - `Noto Serif CJK SC` / 思源宋体（SIL OFL 1.1）
  - `Smiley Sans` / 得意黑（SIL OFL 1.1）
  - `LXGW WenKai` / 霞鹜文楷（SIL OFL 1.1）
  - 任何非白名单字体都会在 Schema 与渲染层自动回退为 `OPPO Sans`。

## 2. 内置音效、在线素材与生图 API 条款

- **LumiaCut 内置 CC0 音效包**：由软件通过确定性波形合成器在本地生成的无版权音效，采用 **CC0 1.0 Universal** 许可（标记 `redistribution: allowed`），可自由商用。
- **在线素材来源与再分发权限**：所有在线导入素材均在工程 `asset.origin` 中持久化保存 `provider`、`author`、`license`、`url` 与 `redistribution`（`allowed` / `review` / `private`）：
  - **Freesound**：检索限定 Creative Commons 0（`CC0`），标记为可自由使用；商业应用调用 Freesound API 本身需遵守 https://freesound.org/docs/api/terms_of_use.html 。
  - **Pixabay / Pexels**：遵循各自内容许可（允许成片商用，但禁止单独打包转售原始素材），标记为 `review`。
  - **工坊参考视频切片**：标记为 `private`（仅限学习或单独授权后商用），导出包含此类素材时将弹出版权提醒。
- **AI 生图 API（Magpie / Gemini / OpenAI）**：
  - 供应商由用户在「AI 设置」中自主选择与配置；
  - 费用由用户绑定的对应 API 账户或第三方网关按量计费，LumiaCut 本身不收取额外佣金；
  - 上传内容仅包含用户输入的文字绘图提示词，不会自动上传工程视频、音轨或逐字稿；
  - 生成图像自动标记 `redistribution: review`，商业发布需遵守所选供应商及底层模型的使用条款。

## 3. FFmpeg 与核心开源依赖分发要求

- **FFmpeg / FFprobe**（打包目录 `resources/vendor/bin/`）：
  - 当前开发/便携构建引用 `ffmpeg-9.0-full_build`（采用 **GNU GPL v3** 许可，随发行包完整附带 `resources/vendor/FFmpeg-LICENSE.txt` 与构建清单 `resources/vendor/media-tools.json`）。
  - 随本软件分发 GPLv3 版 FFmpeg 时，必须同时附带 `FFmpeg-LICENSE.txt` 并履行 GPLv3 对应的完整源代码提供义务；如需闭源商业分发，请替换为 LGPL 编译版本（移除 libx264/libx265 等 GPL 组件，改用系统硬件编码器或 OpenH264/SVT-AV1）。
- **核心开源组件**：Electron (MIT)、React (MIT)、Zustand (MIT)、Immer (MIT)、Zod (MIT)、yaml (ISC)、GSAP (Standard No Charge License)、HyperFrames (Apache-2.0)、Lucide Icons (ISC)、FastAPI (MIT)、yt-dlp (Unlicense)、yt-dlp-ejs (Unlicense AND MIT AND ISC)、OpenTimelineIO (Apache-2.0)、LanceDB (Apache-2.0)、pyJianYingDraft (Apache-2.0)、defusedxml (PSF-2.0)。

## 4. 本地 AI 模型权重清单（与 `services/ai-sidecar/models.lock.json` 逐项对应）

所有按需下载的本地模型权重均在 `services/ai-sidecar/models.lock.json` 锁定仓库、版本修订号（revision）与 SHA-256 校验值：

| 槽位 | 锁定仓库 (Hugging Face) | 锁定 Revision | 许可协议 / 署名说明 |
| --- | --- | --- | --- |
| `transnet` | `edgetools/transnetv2` | `4b2cef0e4f24` | MIT License（原论文 Souček & Lokoč, TransNet V2） |
| `demucs` | `smank/htdemucs-onnx` | `fb1fd25aa626` | MIT License（原模型 Meta Research / Demucs） |
| `clap` | `laion/clap-htsat-unfused` | `8fa0f1c6d043` | Apache-2.0（LAION-AI CLAP） |
| `birefnet` | `onnx-community/BiRefNet_lite-ONNX` | `de15b22ba131` | MIT License（原模型 ZhengPeng7 / BiRefNet） |
| `modnet` | `Xenova/modnet` | `fa2fa546052f` | Apache-2.0（人像抠像，ONNX Runtime DirectML 推理） |
| `yunet` | `opencv/face_detection_yunet` | `3cc26e7f1014` | MIT License（YuNet 人脸检测，按需下载） |
| `punkt` | `RedHatAI/nltk-punkt-tab` | `c677a47506d0` | Apache-2.0（NLTK Punkt 分句表） |
| `qwen` | `Qwen/Qwen2.5-0.5B-Instruct` | `7ae557604adf` | Apache-2.0（Alibaba Qwen Team） |
| `sensevoice` | `csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17` | `2365baeacb50` | FunASR Model License v1.1（原模型 FunAudioLLM/SenseVoiceSmall；ONNX 转换 csukuangfj） |
| `whisper` | `Systran/faster-whisper-base` | `ebe41f70d5b6` | MIT License（OpenAI Whisper / Systran CTranslate2） |
| `align-zh` | `jonatasgrosman/wav2vec2-large-xlsr-53-chinese-zh-cn` | `99ccb2737be2` | Apache-2.0（Jonatas Grosman / Meta Wav2Vec2 XLSR-53） |
| `align-en` | `facebook/wav2vec2-base-960h` | `22aad52d435e` | Apache-2.0（Meta AI / Facebook Wav2Vec2） |
