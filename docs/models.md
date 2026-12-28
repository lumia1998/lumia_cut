# 本地模型、下载与显卡选择

普通剪辑、预览、字幕排版和导出可以直接使用。只做视频人像抠像时，下载 `modnet` 即可，权重占 24.69 MiB。静态抠图使用另一组 `birefnet`，占 213.63 MiB。

在「元素」中使用 Magpie 生图时，可选三种背景模式。

| 模式 | 本地模型的使用条件 |
| --- | --- |
| 透明背景 PNG | 请求服务端生成透明图。收到带透明背景的图像直接导入，收到不透明图像则尝试本地 BiRefNet。 |
| 生成后去背景 | 请求常规图片，收到不透明图像后用本地 BiRefNet 抠图。 |
| 保留原图背景 | 直接导入服务端返回的画面，跳过本地抠图。 |

收到图片后，如果本地去背景失败，原图仍会加入素材库并显示提示。若服务端直接拒绝请求，可查看报错信息后手动更换模式。[生成与去背景流程](../apps/desktop/electron/main/index.ts)

## 下载到指定硬盘

1. 从「AI 设置 → 网络与本地 MCP」启动本地服务。在「本地模型」查看实际目录、各组大小与校验状态。
2. 点击「迁移模型目录」并选择目标父目录。例如选 `F:\` 时，客户端会使用 `F:\LumiaCut\models`。迁移时先校验复制结果，再切换目录，最后移除已核对一致的旧权重。中断后可选同一目标继续。如果目标中存在同名异内容的文件，请另选空目录。
3. 按用途点击「下载」。断点续传、校验和修复均在这一页完成。更换媒体工程和清理代理文件各自独立于模型迁移。
4. 手动下载时按 `<模型目录>/<模型 ID>/<完整 revision>/<文件相对路径>` 存放。例如 MODNet 最后两层为 `onnx/model.onnx`。多个文件的组需按清单逐个下载。随后在客户端点「校验」。[文件名、字节数、版本与 SHA-256 清单](../services/ai-sidecar/models.lock.json)

## 按需下载清单

共 12 组、40 个文件，合计 4,235,663,914 字节，即 4039.44 MiB，约 3.94 GiB。首次运行还会生成约 0.23 MiB 的英文断句目录。实际使用时还需给应用、解码缓存、模型中间结果及输出文件留出空间。

v9 修订版在测试机上使用随包清单逐个核对了 `F:\LumiaCut\models` 中的 40 个文件，大小和 SHA-256 均一致。C 盘原目录 `%APPDATA%\LumiaCut\lumiacut\models` 仅占 0.23 MiB。检查时 Windows 自动管理的分页文件占 29.00 GiB，休眠文件占 12.45 GiB。这些是当时的占用量，缺少变动前的快照，无法据此确定 C 盘空间减少的全部原因。

| 模型 ID | 用途 | MiB | 文件数 | 固定版本下载页 |
| --- | --- | ---: | ---: | --- |
| `modnet` | 视频动态人像抠像，DirectML | 24.69 | 1 | [Xenova/modnet](https://huggingface.co/Xenova/modnet/tree/fa2fa546052fba4c08921230a26cc69a333fca12) · [权重直下](https://huggingface.co/Xenova/modnet/resolve/fa2fa546052fba4c08921230a26cc69a333fca12/onnx/model.onnx) |
| `birefnet` | 静态图片、视频单帧与封面主体抠图，CPU | 213.63 | 2 | [onnx-community/BiRefNet_lite-ONNX](https://huggingface.co/onnx-community/BiRefNet_lite-ONNX/tree/de15b22ba131738a16dff04aab8bdf8dc32e3ac1) |
| `yunet` | 人脸追踪与美颜定位 | 0.22 | 1 | [opencv/face_detection_yunet](https://huggingface.co/opencv/face_detection_yunet/tree/3cc26e7f1014a5ee5d74a42acee58bafc9d0a310) · [权重直下](https://huggingface.co/opencv/face_detection_yunet/resolve/3cc26e7f1014a5ee5d74a42acee58bafc9d0a310/face_detection_yunet_2023mar.onnx) |
| `transnet` | 镜头切分 | 29.80 | 1 | [edgetools/transnetv2](https://huggingface.co/edgetools/transnetv2/tree/4b2cef0e4f246904228785e9f0a693a2363e0a6b) · [权重直下](https://huggingface.co/edgetools/transnetv2/resolve/4b2cef0e4f246904228785e9f0a693a2363e0a6b/transnetv2.onnx) |
| `demucs` | 人声与伴奏分离 | 290.22 | 1 | [smank/htdemucs-onnx](https://huggingface.co/smank/htdemucs-onnx/tree/fb1fd25aa6260c253d86bbb4aa26b73aebc79f10) · [权重直下](https://huggingface.co/smank/htdemucs-onnx/resolve/fb1fd25aa6260c253d86bbb4aa26b73aebc79f10/htdemucs.onnx) |
| `clap` | 声音语义检索 | 587.26 | 7 | [laion/clap-htsat-unfused](https://huggingface.co/laion/clap-htsat-unfused/tree/8fa0f1c6d0433df6e97c127f64b2a1d6c0dcda8a) |
| `sensevoice` | 本机语音指令识别 | 228.45 | 2 | [csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17](https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/tree/2365baeacb507f821a0c8120fcee3d484dba7a07) |
| `whisper` | 逐字稿基础转写 | 141.03 | 4 | [Systran/faster-whisper-base](https://huggingface.co/Systran/faster-whisper-base/tree/ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66) |
| `align-zh` | 中文词级时间对齐 | 1217.21 | 5 | [jonatasgrosman/wav2vec2-large-xlsr-53-chinese-zh-cn](https://huggingface.co/jonatasgrosman/wav2vec2-large-xlsr-53-chinese-zh-cn/tree/99ccb2737be22b8bb50dcfcc39ad4d567fb90cfd) |
| `align-en` | 英语词级时间对齐 | 360.12 | 6 | [facebook/wav2vec2-base-960h](https://huggingface.co/facebook/wav2vec2-base-960h/tree/22aad52d435eb6dbaf354bdad9b0da84ce7d6156) |
| `punkt` | 英文断句数据 | 0.23 | 4 | [RedHatAI/nltk-punkt-tab](https://huggingface.co/RedHatAI/nltk-punkt-tab/tree/c677a47506d03f8873bd35d77333dd18915beb7f) |
| `qwen` | 本地文字摘要与分析 | 946.57 | 6 | [Qwen/Qwen2.5-0.5B-Instruct](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct/tree/7ae557604adf67be50417f59c2c2f167def9a775) |

## 硬件与处理范围

- Windows x64 上的视频抠像使用 ONNX Runtime DirectML，需要兼容 DirectX 12 的显卡和驱动。AMD 和 NVIDIA 使用同一份 ONNX 权重。在「视频抠像 · DirectML」中可指定显卡，自动模式按专用显存从大到小选择。保存后选择视频，在属性面板点击「视频动态人像抠像（透明 MOV）」。
- 模型推理禁用 CPU 回退。显卡不可用时会报错，任务进度会显示实际适配器，Windows 计数器可用时还会显示进程 GPU 使用率。FFmpeg 解码、图像预处理、边缘修正和 ProRes 编码仍会使用 CPU。[设备选择和推理配置](../services/ai-sidecar/app/matting.py)
- 已在 Ryzen 7 9800X3D、32 GiB 内存、Radeon RX 9070 16 GiB 的 Windows 机器上跑通。NVIDIA 需要实机复测。最低内存与显存门槛尚未逐卡测定，权重文件大小与推理时显存峰值是两个指标。
- 用发布包运行 10 秒 1920 × 1080、24 fps 的 FFmpeg 测试图。推理尺寸为 768 × 448，输出 1280 × 720、240 帧透明视频，耗时 9.80 秒，文件 107.24 MiB。Windows 计数器约每秒采样一次，共 12 次，抠像 Python 进程采样最大值为专用显存 330.54 MiB、共享显存 34.98 MiB、内存工作集 204.99 MiB。统计范围限于该进程，编辑器、FFmpeg、驱动和其他模型另占资源。采样间隔内仍可能有更高的瞬时值。
- 处理区间取片段的源入点和出点。推理输入长边最多 768 像素，透明 MOV 的长边最多 1280 像素、24 fps，视频流为 ProRes 4444，原音轨由原片保留。任务执行前及执行中检查剩余空间，成功后将结果作为新素材加入工程。
- 建议先取含发丝、快速移动和硬切的几秒素材检查边缘。在相同分辨率与内容下，可用短样片的文件大小按时长估算长片的输出空间。模型迁移后，工程素材、预览代理、渲染临时文件以及系统分页文件仍占用各自所在硬盘的空间。
