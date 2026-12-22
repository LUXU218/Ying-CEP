# CEP 媒体后端

面板通过 v1 本机接口提交媒体任务。队列将原始 AE 选区、输入覆盖、处理设置、状态及产物写入各自的任务目录。相同任务可以取消，以原设置重试，或在打开下一次面板时继续查看完成的结果。FFmpeg 与 ffprobe 由 CEP 运行时目录或者 AELOC_CEP_FFMPEG、AELOC_CEP_FFPROBE 提供。

## 时间和输入

POST /media/probe 接收 {path}，返回本地文件的时长、帧率、宽高及音视频流类型。POST /jobs 接收 {kind, selection, options, inputs?}。选区保留提交时的范围及图层身份。JSX 渲染的文件、从文件入口选中的媒体或用于识别的分离人声，均可用 inputs 中的 {layerId,path,sourceIn?,sourceOut?} 定位。覆盖输入从 0 开始并取合成处理时长，可显式传入同长度的源区间。

切点、重复区间和媒体产物的 start 均使用 AE 合成秒数，字幕条目的 start/end 使用处理区间相对秒数。抠图序列首帧产物提供 frameRate 和 frames，供 AE 按素材帧率导入。逐层产物都以 layerId 对应原选区中的图层。独立图片探测没有时长时可用一帧时长构造选区。

## 任务

| kind | 主要设置与产物 |
| --- | --- |
| sceneDetection | 默认镜头切换，可指定 mode: fixed 和 seconds；返回预览、切点和缩略图。 |
| sceneExport | 优先使用 cutsByLayer 中已复核的合成时间切点，可再按算法或固定时长切分；返回各段 MP4 及放置时间。 |
| enhance | 面板默认对视频去重。deduplicate 可选 off、review、remove、repair，keepByLayer 列出要保留的重复区间起点。可设置 fps、scale（2 或 4）、model（general 或 anime）、mute 和 preview。 |
| matte | mode: person 处理人物图像或视频，mode: subject 处理主体图片，mode: track 跟踪一条视频中点选的主体，mode: videoFine 自动精细抠一条视频。返回直通 Alpha 的 PNG 或 PNG 序列。 |
| audio | mode: extract 提取 WAV，mode: separate 分离人声与背景，各轨从同一采样起点开始。 |
| transcribe | language 默认 auto。转写返回处理区间相对字幕与 SRT，可用分离后的人声覆盖输入。 |
| subtitleTranslation | captionsByLayer 提供校对后的源字幕，languages 可选 en、ja、ko。译文共享原文时间码，每个语种有独立 SRT。 |
| subtitleExport | captionsByLayer 提供编辑后的字幕，可带 language 标记。直接输出 SRT。 |

镜头检测通过 FFmpeg scdet 比较缩小后的 RGB 画面。相邻帧差结合前后各四帧的局部变化量判断切点，隔帧差用于排除单帧闪光。阈值、合成时间对齐、固定时长和已复核切点沿用原接口。

增强页点击预览后才处理开头最多五秒，返回原片与处理结果供拖动对比（同时开启去除重复帧与超分/补帧时，预览对比原片按保留帧时间轴对齐；单独复核去重可使用 `review` 模式，该模式不校验无关的补帧或超分模型且与正式任务共用同一分析配置，勾选保留定格后切换至去除或修复模式会保留已选区间，`keepByLayer` 使用独立上限校验，多图层结果列表会标明所属图层名；超分、去重、复核或静音有声图层时前端前置禁用不兼容的替换图层素材选项）。视频增强通过 FFmpeg 二进制输出管道将满量程 YUV 帧流式送入帧分析引擎（不落盘完整 YUV 临时文件），对 320p 及以上视频采用单管道双尺度（低分 160×90 全图快速分离 + 2×/3× 高分紧凑人物包围盒未平滑局部动作复核），在动态滑窗剔除黑边后，基于静态抗噪残差与长间隔漂移防护、全局平移/缩放及双层视差背景运动估计、可自动随方向反转重建的多帧累计平移锚点、1px 定向镂空背景缝隙与抗锯齿混合边界过滤、贴边台标/水印/字幕条过滤、独立静止前景特征以及轮廓外 2D 实心外伸肢体检测，以图像特征启发式判断静态重复帧及“人物主体静止、仅背景运动（含横/纵/斜向与双层视差）”的重复帧（覆盖常规、高速、慢速带噪与中远景一拍二/拍三场景），并结合局部动作复核尽量保护纯风景平移（含台标、字幕、低对比云层慢移与中途翻转空镜）及压缩口型、眨眼、外伸肢体等细节动作；仅补帧不去重（`off + fps`）时走低分仅转场检测轻量路径。该算法属于启发式视觉分析，在极小中远景微动作、复杂非刚体遮挡或极端周期纹理背景下的精度仍有边界，复杂素材建议先用 `review` 模式复核并勾选保留定格。去重在区间数不超过 512 时采用平衡二叉树 `select` 表达式与精确时基一次重建保留帧，超过 512 个离散区间时自动切换单遍 O(N) 原始 YUV 流式过滤管道（自动按 ffprobe 显示旋转元数据对齐解码与编码显示宽高，带背压与双进程退出等待，兼容 VFR、非零入点、旋转视频与超长片）；音轨采用单次顺序 PCM 流式切分（带异步背压补零）、整数累计采样计数并按源视频流起始 PTS 偏移对齐，导出后由 ffprobe 核验输出视频帧数；去重后继续补帧时沿用映射后的原切镜与转场边界。选择超分和补帧时，先超分再补帧。静态图片仅做超分，透明图的 RGB 单独送入模型，原 Alpha 放大后合回。

补帧支持高于源素材帧率的小数目标，最高为 [AE 帧率字段上限 999 fps](https://helpx.adobe.com/after-effects/desktop/work-with-footage-items/import-and-interpret-footage-items/importing-interpreting-footage-items.html)。转场与镜头边界检测采用**混合主副引擎**：若已通过模块化包 `pack-transitions`（共享 `runtime-onnx-cpu`）及 `models.transitions.lock.json` 部署 MIT 开源的 [TransNetV2](https://github.com/soCzech/TransNetV2) ONNX 模型（约 29.8 MB），则在同一遍 FFmpeg 解码流中实时下采样 48×27 RGB24 并发喂入流式滑窗推理（零二次解码；推理侧输入滑窗缓冲恒定不超过 100 帧且按 50 帧窗口流式输出至紧凑 `Float32Array`，主分析器逐帧指标数组随总帧数线性增长），带停滞看门狗自动终止无响应进程并释放 FFmpeg 背压，将硬切与渐变转场在去重前注入边界，同时叠加轻量规则覆盖常规硬切、翻转硬切、多尺度慢叠化、淡入淡出、同/跨镜头最长 0.5 秒（60fps 支持至 30 帧）亮/暗场闪光、四向运动补偿擦除、模糊/甩镜与高频混沌转场；未安装可选模型时直接使用内置规则，若已安装但清单损坏、缺文件或推理运行时异常，则记录日志与 `transitionFallback` 自动回退至内置规则（不吞掉取消或 SHA-256 完整性错误）。PG104、Practical-RIFE 4.26（采用流式生成器调度与二分位置预览反查）与 FFmpeg 分段补帧（多段分批前以 `-select_streams V:0` 多点抽样核验严格 CFR 且拒绝窗口内重复/缺失 PTS）统一按精确有理数边界与全局步长采样相位对齐，并对模型输出序列执行连续编号与非空校验及 ffprobe 帧数核验（高质量后端输出不完整时可进入兼容回退链，但不吞掉取消、磁盘空间或完整性校验错误；旧版 RIFE NCNN 卡顿修复先写临时 PNG 并校验 PNG 文件头后再原子覆盖原帧）。有首尾参考帧且不跨切镜或转场的最多 0.25 秒短卡顿支持修复；使用 PG104 或 Practical-RIFE 4.26 同时执行修复与补帧时，跳过重复帧按原画关键帧位置与全局精确步长批量直通插值（无须旧版 RIFE NCNN）；回退路径仅在实际存在可修复区间时校验旧版 RIFE。任务结果的 `upscaleModel`、`interpolationModel`、`transitionModel` 记录实际模型与后端，发生回退时由 `interpolationFallback`、`transitionFallback` 说明原因。去重结果叠加回填到 AE 时，原层处于独奏态会自动为叠加层继承 `solo`；整层缩短会自动隐藏原层视频（支持撤销与回滚）以防结尾露出原片尾部；若源素材视频起始 PTS 晚于音频起点，则仅静音新层覆盖起至原层末尾的区间以保留片头原有声音；局部工作区去重缩短时长时保留原层并追加界面提示提醒工作区后半段画面衔接，若原层本身静音或原层音频已含关键帧/表达式，会静音叠加层避免意外出声或双轨叠音，宿主返回的全部提示均会在前端结果区展示。以上改动已通过离线算法、前端交互、TransNetV2 ONNX 推理与 FFmpeg/JSX 回归测试，实际 GPU 模型推理、长片内存压力与 AE 实机音画回填仍需独立实机验收。

进入抠图页、切换模式和更换图层均不提交取帧任务。点击「读取参考帧」后，面板提交 `{mode, preview:true, pickFrame:true}`。需要 AE 渲染的图层会在按钮旁提示渲染范围。参考任务固定原选区、输入路径和源文件指纹。切帧传 `seedId` 与从零开始的 `frameIndex`。单帧最多 32 点，每笔按路径采样成一组保留点或排除点，最多联合 16 帧。冻结标注只锁定当前选区的编辑，解冻可继续修改。

`POST /media/matte-preview` 接收 `{seedId, mode, prompt?}`。省略 prompt 会校验模型并预热当前帧，提供归一化坐标的 box 或 points 后返回半透明选区 PNG 和轮廓。视频跟踪使用 SAM 2.1，精细模式使用 MAM2 的引导模型。单帧预览不建立媒体任务，不写成品，不包含时序传播或边缘精修。仅有排除点的修正帧在整段处理时结合跟踪结果生效。服务复用当前帧特征，空闲 90 秒、切换模型、开始正式处理或退出时释放。

正式任务使用同一 `seedId` 及完整 `prompt`，保持处理区间、帧率和回填位置。处理预览最多五秒。素材修改后需要重新读取参考帧。

## 静态拆图

媒体 → 拆图和 Photoshop 脚本使用同一个 [本地程序](../integrations/layers/run.cjs)。自动抠图使用 BiRefNet，手工蒙版使用透明度或灰度。LaMa 在修补区域内合成背景。自动模式默认扩展 12 像素，PS 已建选区时默认 4 像素。可编辑蒙版和隐藏原图随 PSD 保存。

在扩展目录执行 `runtime\node\node.exe integrations\layers\run.cjs <图片绝对路径> split 12`。用 `cutout` 或 `erase` 可以只抠图或隐藏主体。最后可附加与原图尺寸一致的蒙版绝对路径。角色分层单独使用 `character`，按需下载组件。模型来源见[使用说明](../integrations/README.md)。

## 模型部署接口

模型适配器按能力独立加载。分别使用 CEP 的 runtime/media 目录，或进程启动时指定的 AELOC_CEP_MODELS_ROOT。此目录放置 models.lock.json，顶层 models 对象按下表选择键，每个条目提供 executable、weight、source、version、license 和 files（相对路径到 64 位十六进制 SHA-256 的映射）。separation 另需 config。可执行文件、权重、配置、配套 DLL 与运行资源应全部列入该条目。路径相对于模型目录。运行前按锁定哈希校验文件，能力查询只会为含完整声明和文件的条目标示已配置。

| 键 | 适配器和部署要求 |
| --- | --- |
| rife | RIFE NCNN Windows 版，模型目录名需含 rife-v4，weight 指向 flownet.param，同目录有 flownet.bin。可从官方 Windows release 验证适用构建与权重。 [RIFE NCNN](https://github.com/nihui/rife-ncnn-vulkan/releases/tag/20221029) |
| esrganGeneral、esrganAnime | 传入 Real-ESRGAN NCNN 可执行文件，权重目录使用上游的 models 文件夹。通用锁定 realesrgan-x4plus.param/bin。动漫的 weight 指向 realesr-animevideov3-x4.param，files 同时锁定 x2 和 x4 的 param/bin 两组文件，运行时由 NCNN 按倍率选择。通用 2× 使用 4× 模型推理后缩回 2×。 [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN/releases/tag/v0.2.5.0) |
| modnet、birefnet | 传入随包 Python 解释器及本地 ONNX 权重，部署 NumPy、Pillow 和 ONNX Runtime。MODNet 输出 Alpha，BiRefNet Matting 输出未经过 sigmoid 的最终 Alpha logits。先用模型官方导出验证节点形状、透明边缘和视频稳定性。 [MODNet ONNX](https://github.com/ZHKKKe/MODNet/tree/master/onnx) · [BiRefNet Matting](https://huggingface.co/ZhengPeng7/BiRefNet-matting) |
| sam2 | SAM 2.1 Hiera Tiny 在原生 Windows CPU 上推理。使用 `stage-subject-runtime.py` 从校验过的上游文件生成 `upstream-sam2` 和合并后的模型锁，和原媒体依赖放在同一运行时目录。复用人声分离的 Python、PyTorch 及抠图的 Pillow。 [SAM 2.1](https://github.com/facebookresearch/sam2) · [Hiera Tiny 官方权重](https://huggingface.co/facebook/sam2.1-hiera-tiny/blob/de431c4043854a71d8101e17995dfe596bf101a5/sam2.1_hiera_tiny.pt) |
| separation | 使用锁定的两轨 Mel-Band RoFormer 权重和 YAML 进行本地推理，支持 `roformer:cuda`（优先，内存映射原权重并以 FP32 一次上传到 GPU）与 `roformer:cpu`（纯 CPU 兼容模式）。同一媒体队列的连续分离复用已载入的模型，空闲 60 秒、其他媒体任务开始、取消或退出媒体服务时释放。文件元数据按批次读取，变化的文件仍核验锁定哈希。 [audio-separator](https://github.com/nomadkaraoke/python-audio-separator) · [Mel-Band RoFormer](https://huggingface.co/KimberleyJSN/melbandroformer) |
| whisper | 官方 whisper-cli 加同版 DLL 和多语言 GGML 权重。输入从处理区间转换为 16 kHz 单声道 PCM WAV，调用本地 CLI 输出 SRT。 [whisper.cpp](https://github.com/ggml-org/whisper.cpp/releases/tag/v1.8.2) · [Whisper GGML 权重](https://huggingface.co/ggerganov/whisper.cpp) |

增强附加锁为同一模型目录的 `models.svfi.lock.json`。它沿用原锁的字段和哈希格式。随包解释器、框架和本地依赖的额外文件清单用 `runtimeManifest` 指定，并将它自身的哈希写入该模型的 `files`。补帧前校验附加清单内的文件。原锁继续提供通用超分、旧模型和卡顿修复。

| 键 | 增强附加锁 |
| --- | --- |
| cuganAnime2x | Real-CUGAN NCNN/Vulkan 20220728，`models-pro/up2x-conservative.param/bin`。 |
| cuganAnime4x | 同一 Release 的 `models-se/up4x-conservative.param/bin`。 [固定发布](https://github.com/nihui/realcugan-ncnn-vulkan/releases/tag/20220728) |
| pg104 | GMFSS Fortuna Union 原版权重，`weight` 指向 Union 权重目录内的 `fusionnet.pkl`，`config` 指向推理源码根目录内的许可证。使用 CUDA 版 PyTorch 和 PyTorch 实现的 softsplat。 [GMFSS Fortuna](https://github.com/98mxr/GMFSS_Fortuna) |
| rife426 | Practical-RIFE 4.26 官方目录，`weight` 指向 `train_log/flownet.pkl`。解释器缺少 Pillow 时，`config` 可指向已锁定的 Pillow 包 `__init__.py`。 [Practical-RIFE](https://github.com/hzwer/Practical-RIFE) |

语音识别附加锁为 `models.asr.lock.json`。锁内 `preferred: "qwen3Asr"` 选择 Qwen3-ASR-0.6B，`weight` 指向 ASR Q8_0 GGUF，`config` 指向 Forced Aligner Q8_0 GGUF。随包的 audio.cpp v0.9.7 用固定分段和逐词对齐输出。处理区间的 16 kHz 样本偏移转换为图层相对秒数，字幕边界取自真实对齐结果。保留原 Whisper 锁和短片补静音通路。Qwen 可从 Vulkan 切到 CPU，进程仍失败时可用 Whisper。 [audio.cpp 模型接口](https://github.com/0xShug0/audio.cpp/blob/v0.9.7/docs/models/qwen3_asr.md)

转场检测附加锁为 `models.transitions.lock.json`（`schemaVersion: 1`），`models.transnetv2` 使用 MIT 协议的 [TransNetV2](https://github.com/soCzech/TransNetV2) ONNX 权重（`upstream-transnetv2/transnetv2.onnx`）并复用 `upstream-matte` 轻量 ONNX Runtime Python 解释器。可使用 `stage-transitions-runtime.py` 从校验过的上游制品生成该附加锁目录；未部署该锁时自动使用内置轻量规则转场检测。

字幕翻译可接同一 CEP 本机服务管理的 llama.cpp 推理进程。独立本机开发也可指定 AELOC_CEP_LLAMA_URL、AELOC_CEP_LLAMA_MODEL 和可选 AELOC_CEP_LLAMA_API_KEY。仅使用本机 HTTP 端点，翻译采用按条目约束的 JSON 输出。 [llama.cpp HTTP 接口](https://github.com/ggml-org/llama.cpp/tree/master/tools/server) · [Qwen3-4B-Instruct-2507](https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507)

视频精细抠图可使用 `models.matte-v2.lock.json` 中的 MatAnyone 或 `models.matte.lock.json` 中的 [MAM2](https://github.com/ChenyiZhang007/Matting-Anything-2/tree/6b60ac0280fa0607df13509f5bd78e9d005f787c)。自动抠图通过 BiRefNet 生成引导遮罩，手动选区共用 MAM2 引导模型。模型缩小视频推理时，回到原尺寸后根据原图亮度与遮罩的局部相关性调整半透明边缘。源帧已有透明度只乘入一次。指定视频主体使用 CPU 上的 SAM 2.1，去除没有连接到任何前景的低置信度残影。

源码树外的发行载荷记录运行库、权重、许可和 SHA-256。媒体测试覆盖真实 FFmpeg 文件与时间轴，使用本地模拟回包验证翻译接口。设置 `AELOC_CEP_TRACKING_FIXTURE` 可执行真实 SAM 2.1 的裁剪、跟踪和序列回执测试。模型推理、安装包与 AE 实机分别验收。
