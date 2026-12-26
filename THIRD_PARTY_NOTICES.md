# LumiaCut 第三方版权与开源许可声明

本软件遵循严格的商用版权规范：默认仅内置免费可商用/开源字体，内置音效全部为 CC0 公共领域合成音效，公开分享的风格配方（YAML/JSON）不包含受版权保护的原视频与音频文件。

## 1. 字体授权声明（显著声明 / Prominent Notice）

- **OPPO Sans 4.0**：本软件界面与默认视频文字使用 **OPPO Sans 4.0** 字体。
  - 版权所有：Copyright 2024 Guangdong OPPO Mobile Telecommunications Corp., Ltd.
  - 授权协议：OPPO Sans Fonts License Agreement（完整协议见 `apps/desktop/assets/fonts/oppo-sans/OPPO Sans 4.0 License Notice.txt`）。
  - 本软件未对 OPPO Sans 字体文件作任何修改，且不将其作为独立字体软件再分发。
- **可选开源字体白名单**：仅白名单列出的开源可商用字体（思源黑体 / 思源宋体 / 得意黑 / 霞鹜文楷，均采用 SIL OFL 1.1）允许在文字属性中选择；已移除微软雅黑（Microsoft YaHei）等非免费商用回退字体。

## 2. 内置音效与特效

- **LumiaCut 内置 CC0 音效包**：由软件通过确定性波形合成器在本地生成的无版权音效，采用 **CC0 1.0 Universal** 许可，可自由商用。
- **在线素材检索**：Freesound 检索默认强制过滤 `Creative Commons 0` 许可；Pixabay / Pexels 遵循各自官方内容许可协议。

## 3. 媒体工具与开源依赖

- **FFmpeg / FFprobe**（`vendor/bin/`）：当前开发/便携构建引用 `ffmpeg-9.0-full_build`（采用 **GNU GPL v3** 许可，全文见 `vendor/FFmpeg-LICENSE.txt`）。如需用于闭源商业分发，请替换为 LGPL 编译版本（移除 libx264/libx265 等 GPL 组件，改用系统硬件编码器或 OpenH264/SVT-AV1），或依照 GPLv3 履行对应源代码分发义务。
- **核心开源组件**：Electron (MIT)、React (MIT)、Zustand (MIT)、Immer (MIT)、Zod (MIT)、yaml (ISC)、GSAP (Standard No Charge License)、HyperFrames、Lucide Icons (ISC)、FastAPI (MIT)、yt-dlp (Unlicense)、OpenTimelineIO (Apache-2.0)、LanceDB (Apache-2.0)。
- **本地 AI 模型**：SenseVoice (Apache-2.0)、Whisper / faster-whisper (MIT)、WhisperX (BSD-2-Clause)、Qwen2.5-0.5B-Instruct (Apache-2.0)、BiRefNet (MIT)、TransNetV2 (MIT)、Demucs (MIT)、LAION-CLAP (CC0 / MIT)。对外商用分发前请复核各 HuggingFace 权重仓的原始 LICENSE 文件。
