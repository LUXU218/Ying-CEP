# 模型怎么装

## MAM2 手选主体抠图

在图片或视频里点一下要保留的物体，或用方框圈住它，MAM2 会生成透明背景的结果。需要支持 BF16 的 NVIDIA 显卡和相应驱动。只用这个功能，下载 GitHub 核心版就够了。

1. 先查看[作者的模型页](https://huggingface.co/Chenyi007/Matting-Anything-2)和[上游项目说明](https://github.com/ChenyiZhang007/Matting-Anything-2)，确认用途符合相应授权。自有代码的 Apache-2.0 许可不授予第三方权重的使用或转发权。
2. 保存工程并退出 AE。打开安装器，勾选「MAM2 手选主体抠图」再安装。已装同版核心的用户也可从安装目录打开 `AeLocalizerSetup.exe`，保留原数据目录。
3. 安装器从作者的 Hugging Face 仓库下载两个文件，共约 1.07 GiB。GitHub 核心版还要下载约 2.74 GiB 的运行库，共约 3.81 GiB。含模型版会选中配套的精细抠图组件，运行库从本地安装。两版都不附带这两个权重。
4. 重开 AE，选中一个图片或视频图层，在「媒体 → 抠图 → 手选主体」里读取画面，点选或框选物体，选择 MAM2。自动识别主体还需要下表的抠图组件。

网络中断时，保留数据目录并重新安装，安装器会尝试续传。也可以从[对应版本的官方文件页](https://huggingface.co/Chenyi007/Matting-Anything-2/tree/0e0a8d0d9034b00c4baca88f1a0bb1397e724905)取得 `mam2_main.pt` 和 `mam2_matter.pth`，放进原安装包的 `packages` 文件夹。GitHub 版也可将同版 Release 中编号 1 到 4 的 MAM2 Runtime ZIP 放在这里。保持原名、不要解压，重新运行安装器即可。文件大小或 SHA-256 不匹配时请重新获取。请勿把自行下载的权重随套件转发。

## 含模型离线套件

GitHub 的 Windows 核心包可以单独安装。非商业离线套件另含下表中的模型和运行库。把套件完整解压，保留 `installer-catalog.json`、`packages` 和 `AeLocalizerSetup.exe` 的相对位置。启动安装器，选需要的功能，确认安装位置和空间。安装器会选中它们依赖的运行库。

| 需要做什么 | 选择的组件 | 包含的主要模型 |
| --- | --- | --- |
| 把人声变成带时间码的字幕 | 语音转字幕 | [Qwen3-ASR 和 ForcedAligner](https://huggingface.co/audio-cpp/audio.cpp-gguf)（Apache-2.0）、[Whisper tiny](https://github.com/openai/whisper)（MIT） |
| 离线翻译字幕和解释术语 | 离线字幕翻译 | [Qwen3-4B Instruct 2507 Q4_K_M](https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF)（Apache-2.0）、[llama.cpp](https://github.com/ggml-org/llama.cpp/tree/0398752dd450dfabdd1b9e289f6364c2600f6ab5)（MIT） |
| 分离人声与伴奏 | 人声与伴奏分离 | [MelBand RoFormer](https://huggingface.co/KimberleyJSN/melbandroformer)（MIT） |
| 图片抠图、跟踪主体、把遮挡处补成背景 | 图片抠图与修补 | [MODNet](https://github.com/ZHKKKe/MODNet)、[SAM 2.1 Tiny](https://huggingface.co/facebook/sam2.1-hiera-tiny)、[LaMa ONNX](https://huggingface.co/Carve/LaMa-ONNX)（Apache-2.0），[BiRefNet Lite](https://huggingface.co/FixedSeed/lattice-vision)（MIT） |
| 精细抠图 | 图片与视频精细抠图 | [BiRefNet HR](https://huggingface.co/ZhengPeng7/BiRefNet_HR-matting)（MIT）、[MatAnyone](https://github.com/pq-yang/MatAnyone/tree/e5ddc534c1fff9bb9e54cf476095d29071b7cb4f)（S-Lab 1.0，仅非商业用途） |
| 放大画面、轻量补帧 | 超分与轻量补帧 | [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN)（BSD-3-Clause）、[Real-CUGAN](https://github.com/nihui/realcugan-ncnn-vulkan) 和 [RIFE NCNN](https://github.com/nihui/rife-ncnn-vulkan)（MIT） |
| NVIDIA 显卡补帧 | 超分与高画质补帧 | [GMFSS Fortuna](https://github.com/98mxr/GMFSS_Fortuna) 与 [Practical-RIFE 4.26](https://github.com/hzwer/Practical-RIFE)（MIT），[GMFlow](https://github.com/haofeixu/gmflow)（Apache-2.0） |

## 使用与转发

- **含模型套件仅供非商业使用和分享。** [MatAnyone 的 S-Lab License 1.0](https://github.com/pq-yang/MatAnyone/blob/e5ddc534c1fff9bb9e54cf476095d29071b7cb4f/LICENSE) 限制使用和再分发。需要商业使用时，请先分别取得所需许可。这个限制不改变项目自有代码的 Apache-2.0 许可。
- 模型、Python、PyTorch、ONNX Runtime、CUDA、cuDNN、NCNN、媒体程序等各自保留原有授权。GPU 运行库仅与本应用相应功能配套提供，遵守 [NVIDIA CUDA 12.8 条款](https://docs.nvidia.com/cuda/archive/12.8.1/eula/index.html) 和 [cuDNN 条款](https://docs.nvidia.com/deeplearning/cudnn/backend/latest/reference/eula.html)。不要把专有组件拆出来作为独立 SDK 发布。未包含显卡驱动。
- 转发时保留配套声明、许可证、来源、校验清单和 FFmpeg 对应源代码。下载或导入的模型应来自可信来源。模型文件、第三方脚本和二进制程序都可能执行代码。
- 使用精细抠图或高画质补帧需兼容的 NVIDIA 显卡和驱动。普通工具无需装齐全部模型。空间不足时先只装核心，再按需添加组件。

## 套件之外的功能

- 角色拆分的 [See-through](https://github.com/shitagaki-lab/see-through) 资源体积较大，按功能单独获取，需检查各上游模型条款。当前套件也不含 TransNetV2，未配置时可使用内置规则检测转场。
- 如需把核心版补成含模型版，先退出 AE，从含模型套件运行同版安装器，保留原数据目录，勾选需要的组件后安装。不需要手动复制权重到 Adobe 的扩展文件夹。
