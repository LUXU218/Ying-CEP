# 含模型版怎么选

GitHub 的 Windows 核心包可以单独安装。非商业离线套件另含下表中的模型和运行库。把套件完整解压，保留 `installer-catalog.json`、`packages` 和 `AeLocalizerSetup.exe` 的相对位置。启动安装器，选需要的功能，确认安装位置和空间。安装器会选中它们依赖的运行库。

| 需要做什么 | 选择的组件 | 包含的主要模型 |
| --- | --- | --- |
| 把人声变成带时间码的字幕 | AI 语音转字幕 | [Qwen3-ASR 和 ForcedAligner](https://huggingface.co/audio-cpp/audio.cpp-gguf)（Apache-2.0）、[Whisper tiny](https://github.com/openai/whisper)（MIT） |
| 离线翻译字幕和解释术语 | AI 离线字幕翻译 | [Qwen3-4B Instruct 2507 Q4_K_M](https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF)（Apache-2.0）、[llama.cpp](https://github.com/ggml-org/llama.cpp/tree/0398752dd450dfabdd1b9e289f6364c2600f6ab5)（MIT） |
| 分离人声与伴奏 | AI 人声与伴奏分离 | [MelBand RoFormer](https://huggingface.co/KimberleyJSN/melbandroformer)（MIT） |
| 图片抠图、跟踪主体、把遮挡处补成背景 | AI 图片抠图与拆图修补 | [MODNet](https://github.com/ZHKKKe/MODNet)、[SAM 2.1 Tiny](https://huggingface.co/facebook/sam2.1-hiera-tiny)、[LaMa ONNX](https://huggingface.co/Carve/LaMa-ONNX)（Apache-2.0），[BiRefNet Lite](https://huggingface.co/FixedSeed/lattice-vision)（MIT） |
| 精细抠图 | AI 图片与视频精细抠图 | [BiRefNet HR](https://huggingface.co/ZhengPeng7/BiRefNet_HR-matting)（MIT）、[MatAnyone](https://github.com/pq-yang/MatAnyone/tree/e5ddc534c1fff9bb9e54cf476095d29071b7cb4f)（S-Lab 1.0，仅非商业用途） |
| 放大画面、轻量补帧 | AI 超分与轻量补帧 | [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN)（BSD-3-Clause）、[Real-CUGAN](https://github.com/nihui/realcugan-ncnn-vulkan) 和 [RIFE NCNN](https://github.com/nihui/rife-ncnn-vulkan)（MIT） |
| NVIDIA 显卡补帧 | AI 高画质补帧 | [GMFSS Fortuna](https://github.com/98mxr/GMFSS_Fortuna) 与 [Practical-RIFE 4.26](https://github.com/hzwer/Practical-RIFE)（MIT），[GMFlow](https://github.com/haofeixu/gmflow)（Apache-2.0） |

## 使用与转发

- **含模型套件仅供非商业使用和分享。** [MatAnyone 的 S-Lab License 1.0](https://github.com/pq-yang/MatAnyone/blob/e5ddc534c1fff9bb9e54cf476095d29071b7cb4f/LICENSE) 限制使用和再分发。需要商业使用时，请先分别取得所需许可。这个限制不改变项目自有代码的 Apache-2.0 许可。
- 模型、Python、PyTorch、ONNX Runtime、CUDA、cuDNN、NCNN、媒体程序等各自保留原有授权。GPU 运行库仅与本应用相应功能配套提供，遵守 [NVIDIA CUDA 12.8 条款](https://docs.nvidia.com/cuda/archive/12.8.1/eula/index.html) 和 [cuDNN 条款](https://docs.nvidia.com/deeplearning/cudnn/backend/latest/reference/eula.html)。不要把专有组件拆出来作为独立 SDK 发布。未包含显卡驱动。
- 转发时保留配套声明、许可证、来源、校验清单和 FFmpeg 对应源代码。下载或导入的模型应来自可信来源。模型文件、第三方脚本和二进制程序都可能执行代码。
- 使用精细抠图或高画质补帧需兼容的 NVIDIA 显卡和驱动。普通工具无需装齐全部模型。空间不足时先只装核心，再按需添加组件。

## 套件之外的功能

- [MAM2 实验权重](https://huggingface.co/Chenyi007/Matting-Anything-2) 未随包分发。上游发布的[源码](https://github.com/ChenyiZhang007/Matting-Anything-2)与实验权重分开提供。套件支持 MatAnyone 自动抠图和已抠图序列的局部修补。新建手动选区时需要的 MAM2 权重需另行取得许可。
- 已有合规 MAM2 权重时，先装精细抠图及依赖，关闭 AE。在数据目录的 `media-models` 下按 `optional-manifests/models.matte.lock.json` 所列的相对路径和 SHA-256 核对两个文件 `matte/weights/mam2_main.pt` 和 `matte/weights/mam2_matter.pth`。把清单放在 `media-models` 根目录后重开 AE。不要覆盖其他版本的清单或混放不匹配的文件。
- 角色拆分的 [See-through](https://github.com/shitagaki-lab/see-through) 资源体积较大，按功能单独获取，需检查各上游模型条款。当前套件也不含 TransNetV2，未配置时可使用内置规则检测转场。
- 如需把核心版补成含模型版，先退出 AE，从含模型套件运行同版安装器，保留原数据目录，勾选需要的组件后安装。不需要手动复制权重到 Adobe 的扩展文件夹。
