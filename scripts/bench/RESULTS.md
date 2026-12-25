# LumiaCut 验证记录

## 第四阶段交付版

2026 年 12 月 24 日，Windows 11 专业版，Ryzen 7 9800X3D、32 GB 内存、RX 9070，驱动 32.0.32031.5009。Electron 42.4.0，HyperFrames 0.10.68，FFmpeg 9.0-full_build，Python 3.11（`yt-dlp 2026.12.12`、`lancedb 0.25.3`、`pyarrow 21.0.0`、`onnxruntime 1.23.2`）。以下数据均采集自最新打包产物 `release\LumiaCut\LumiaCut.exe`（`LUMIA_PACKAGED=1`）。

### 4K 代理预览与原片导出实测（`tests/uhd.spec.ts`）

4 秒 `3840 × 2160` 测试源（含立体声静音轨），导入时生成 `1920 × 1080` 代理用于剪辑播放，导出读取原始 4K 文件并校验流分辨率、编码器、帧数与音画时长。

| 工程规格 | 1080p 代理播放 | 丢帧 | 导出编码器 | 输出分辨率与帧数 | 音画时长 | 导出耗时 |
| --- | ---: | ---: | --- | --- | --- | ---: |
| 4K30 | 30.39 fps | 0 / 76 | `h264_amf` | 3840 × 2160 / 120 帧 | 4.000000s / 4.000000s | 4.070 秒 |
| 4K30 | 30.39 fps | 0 / 76 | `hevc_amf` | 3840 × 2160 / 120 帧 | 4.000000s / 4.000000s | 4.030 秒 |
| 4K30 | 30.39 fps | 0 / 76 | `libx265`（软件回退） | 3840 × 2160 / 120 帧 | 4.000000s / 4.000000s | 6.365 秒 |
| 4K60 | 60.24 fps | 0 / 151 | `h264_amf` | 3840 × 2160 / 240 帧 | 4.000000s / 4.000000s | 6.081 秒 |

### 第四阶段功能与回归验证覆盖

- **单元测试**：Vitest 11 文件 / 49 用例全通过（含 30 条凭证两层检索、Windows 媒体句柄占用时原位原子更新、ZIP 路径穿越/重名原子拒绝、`yt-dlp` 区间缓冲与 B 站弹幕热度聚合、MCP `load_skill_evidences` / `search_sfx_semantic` / `search_fx_templates`）；Python Pytest 9 用例全通过（TransNetV2 滑窗、Demucs 取消、CLAP 分窗索引、离线权重缓存）。
- **打包版 EXE 全量端到端验证（`LUMIA_PACKAGED=1`）**：`workshop`（4/4，含建技能、本地凭证截取、悬停播放、挂载、ZIP 导出与脱源重导、句柄打开状态下编辑备注、关窗提交草稿、非法链接回退本地导入、封面工坊上传/高能帧/16:9 与 9:16 PNG 导出）、`uhd`（2/2）、`alpha`、`compositing`、`drop`、`motion`、`multitrack`、`operations`、`assistant`（2/2）、`editor`、`effects` 全部通过（模型/外网样本门控的 4 项用例按预期跳过，需配合 `LUMIA_MODELS` / `LUMIA_SPEECH_SAMPLE` / `LUMIA_LINK_SAMPLE` 启用）。

## 第三阶段交付版

2026 年 12 月 24 日，Windows 11 专业版，Ryzen 7 9800X3D、32 GB 内存、RX 9070，驱动 32.0.32031.5009。Electron 42.4.0，HyperFrames 0.10.68，FFmpeg 9.0-full_build。打包版使用默认同步设置，当前桌面刷新率 144 Hz。

12 秒的 1080p60 测试视频、独立静音轨和一条 HyperFrames 滑入花字。入场与退场各 3 秒。预热 250 ms，测量约 10.5 秒的视频帧呈现回调及 Chromium 播放质量计数。两个采样时刻另做预览和导出图像对比。

| 项目 | 结果 |
| --- | --- |
| 启动 / 播放首帧 | 769 ms / 12.8 ms |
| 平均 / 最低约一秒 | 60.02 fps / 59.58 fps |
| 丢帧 | 0 / 631 |
| 进程 CPU 之和 / 工作集之和 | 3.94% / 1166 MiB |
| GPU 视频引擎 / 3D 引擎 / 专用显存 | 16% / 2% / 591 MiB |
| 项目和缓存 | 40.1 MiB，导出临时目录已清理 |
| 带动效导出 | 32.305 秒，h264_amf，720 帧，H.264 与 AAC 均为 12 秒 |

六种模板、五种缓动、分割和裁剪时钟、提案校验、沙箱、超时与失败清理均有测试。透明 PNG 和 MOV 已实际导出并检查 Alpha，MOV 为 1280 × 720、24 fps、72 帧、ProRes 4444。1080p30 叠画样片为 120 帧，音视频均为 4 秒。在第 1 和 2.5 秒将预览与成片统一到 640 × 360 比对，文字中心偏差均低于 0.4 像素，文字 RGB 各通道均值差低于 3。位置关键帧另在第 0、0.5、1 秒测量。实体麦克风和云端图片服务实网调用未覆盖，云端适配器使用模拟响应验证。

复测前在项目根目录构建 Windows 客户端，并使用已下载的本地模型与普通话测试音频运行集成测试。

```powershell
$env:LUMIA_PACKAGED = '1'
$env:LUMIA_MODELS = '1'
$env:LUMIA_SPEECH_SAMPLE = Join-Path $env:TEMP 'lumia-zh-test.wav'
pnpm exec playwright test --output=test-results/phase3
$env:LUMIA_FX_BENCH = '1'
pnpm exec playwright test --config scripts/bench/playwright.config.ts --output=test-results/phase3-bench
Remove-Item Env:LUMIA_FX_BENCH,Env:LUMIA_PACKAGED,Env:LUMIA_MODELS,Env:LUMIA_SPEECH_SAMPLE
```

## 第一阶段历史记录

2026 年 12 月 24 日，Windows 11 专业版，Ryzen 7 9800X3D，8 核 16 线程，系统可用物理内存约 31.1 GiB，AMD Radeon RX 9070，驱动 32.0.32031.5009。Electron 42.4.0，FFmpeg 9.0-full_build，硬件编码 h264_amf，软件编码 libx264。

## 打包客户端实测

使用隔离的本地工程，在 Electron 中切换到离线模式。12 秒 60 fps 的 FFmpeg 测试图、12 秒空白立体声音轨、一条覆盖全片的 OPPO Sans 文字轨。预热约 0.9 秒，采样约 8 秒。统计 requestVideoFrameCallback 的 presentedFrames 和 getVideoPlaybackQuality 的丢帧数。首帧延迟从点击播放到首个视频帧回调。导出计时包含编码器探测及输出检查。

| 启动模式 | 画面 | 启动 ms | 首帧 ms | 平均 fps | 最低约一秒 fps | 丢帧 | 12 秒导出耗时 | 导出倍速 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 默认 | 1080p | 482 | 35.1 | 31.98 | 31.82 | 226 / 483 | 3.990 秒 | 3.01 |
| 默认 | 720p | 559 | 1.5 | 32.11 | 31.99 | 226 / 484 | 5.022 秒 | 2.39 |
| 解除同步限制的诊断 | 1080p | 468 | 2.9 | 59.94 | 59.36 | 0 / 481 | 4.983 秒 | 2.41 |
| 解除同步限制的诊断 | 720p | 499 | 3.6 | 59.98 | 59.48 | 0 / 481 | 4.978 秒 | 2.41 |

系统列出了 144 Hz 显卡输出，但本次 Electron 测试会话只提供一个 1920 × 1080、32 Hz 的显示目标。默认模式的两次测试均触发帧率断言。对照组仅在测试启动参数中加入 `--disable-frame-rate-limit` 和 `--disable-gpu-vsync`，验证解码及合成能力。默认模式仍须在可用刷新率至少 60 Hz 的桌面会话中复测。基准脚本按平均帧率至少 59、每个约一秒窗口至少 55 检查。

| 模式 | 画面 | Electron CPU 合计 | 各进程工作集之和 MiB | 视频编解码引擎 | GPU 进程独占显存 MiB | 工程含缓存 MiB |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 默认 | 1080p | 3.51% | 1179 | 15% | 327 | 40.10 |
| 默认 | 720p | 2.93% | 1149 | 11% | 254 | 18.66 |
| 诊断 | 1080p | 11.77% | 1206 | 15% | 300 | 40.10 |
| 诊断 | 720p | 11.30% | 1148 | 9% | 233 | 18.66 |

CPU 来自 Electron 的进程采样，各进程工作集求和可能重复计入共享内存。GPU 来自 Windows 性能计数器的单次采样。磁盘占用在导出清理后统计，临时写入峰值尚未测量。

## 成片、关闭和恢复

- 1080p、720p 硬件编码各完成 2 次，720 帧、12.000 秒。AAC 轨 12.000 秒。按分辨率对两次输出分别做 FFmpeg PSNR 比较，Y、U、V 全部为 inf，720 帧内未检测到像素差异。
- 1080p、720p 软件编码各验证了 300 帧，视频和 AAC 轨均为 5.000 秒。两次 1080p 软件编码的解码画面 SHA-256 均为 `1680ced11abcb348dac6493e8f2b2197cad6954cbcc2d5d3863691271a6eb1c6`。音轨使用静音样本，验证覆盖流时长与采样延迟计算，真实对白口型同步仍需实片验证。
- 自动保存后强制结束测试客户端进程树，单独删除测试代理，重启后恢复 3 项素材、5 个片段和书签，重建代理后播放成功。取消导出后验证了目标文件及临时目录清理。
- 错误导入、多选复制删除、切换场景、文字裁剪、图形旋转和透明度、无音轨导出及关窗前提交名称均通过。
- 多轨测试将两个独立视频叠放，缩小上层到 50%，两条音轨使用相同的本机 Windows 界面点击声，分别设置 100% 和 50% 音量。四个播放器同时推进，导出取样验证中心与边缘画面。隐藏上层并静音第二音轨后再次导出，两次解码的音频 RMS 比为 1.495，预期值为 1.5。
- 文件拖放测试一次拖入本地视频、图片和音频，验证自动分轨、同轨接续、跨轨拖动、落点预览、整批撤销重做和素材库追加。

## 复现

构建本地 EXE 后在项目根目录运行。两组结果分别写入 `test-results/benchmark` 和 `test-results/diagnostic` 下各用例的 `report.json`。

```powershell
pnpm package:win
$env:LUMIA_PACKAGED = '1'
pnpm exec playwright test
pnpm exec playwright test --config scripts/bench/playwright.config.ts
$env:LUMIA_UNCAPPED = '1'
pnpm exec playwright test --config scripts/bench/playwright.config.ts
Remove-Item Env:LUMIA_UNCAPPED
Remove-Item Env:LUMIA_PACKAGED
```
