# AeLocalizer CEP 开发

Windows x64 的 After Effects 停靠面板，面板目标范围为 AE 2020–2027，尚未逐版实机验收。AE 2020、2021 用会话内图层引用，重新打开工程后需要重新选择。原生汉化按宿主身份、构建号和已验证的特征单独启用。媒体页接入分段、视频增强、抠图、音轨、转写和字幕翻译，各能力支持按本机配置选择运行模型。教程页支持 B 站搜索与浮窗播放。抖音页筛选精选和片单，公开作品通过官方播放器在面板内播放。素材库支持多文件夹管理、本地媒体预览/拖放入时间轴、`.ffx` 与图层 `.aelocpreset` 预设保存。工具页包含图层、表达式、工程打包和整理工程。曲线可从首页或独立停靠面板打开。各模型的部署和时间码约定见 [媒体后端](media/README.md)。

公开版的构建入口是 [构建指南](../BUILDING.md)，使用宿主内置 CEP 接口。下文的本机增量包和 `stage-dev.ps1` 是开发联调流程，所需 SDK、组件目录及本机安装需自行准备。请勿将本机安装目录直接对外分发。

## 面板功能和本机联调

首页提供常用工具、最近使用和工具箱。用 Ctrl+K 搜索，点右上角设置切换星轨、剪辑台或绯樱。主面板底部常驻工程计时，点时长可查看累计时间、暂停计时或设置时钟。首页与媒体页共享四种内置渐变封面，也可以在设置里选择本地壁纸。

「素材 → 预设 / 效果」支持批量渲染动效、截参考图和前后对比。悬停播放已有动效，点放大图标查看详情。效果库左侧按厂商和分类筛选，点卡片添加到选层，批量模式只切换勾选。快找和效果库共用译名规则，保留 S_、BCC 等插件前缀，原生效果隐藏 ADBE 标识。预览放入工作区 `preset-media`，清缓存与换盘时保留预览及其引用。

「保存动画」保留应用到现有选层的方式。「保存图层」针对一个选层，保存图层信息、可读取的效果、变换和关键帧。将播放头移到目标时间，点「添加图层」即可在当前合成新建图层。外部素材通过原文件引用，预合成依赖当前工程中的源合成。含父子绑定或轨道遮罩时，先将关联图层预合成。首页「编辑」可调整常用工具，设置中可调整快捷导航。

「媒体 → 抠图」按单选 PNG 序列的源路径匹配已完成任务。「局部修补」只保留智能点选，默认勾选「跨区域」并应用到全段。点一下要去掉的背景，人物或线条隔开的相近颜色会一起处理。范围也可选当前帧或指定起止帧。

点选后拖动「容差」可调整最近一次同范围点选，松手后记作一次撤销。修补前后可切换对照。预览和保存用同组颜色在每帧重新计算透明度。主体与背景颜色相近时，先减小容差，或撤销后取消「跨区域」再点局部。

关闭「跨区域」后只选相连的小色块，跨帧跟踪在目标消失或匹配不可靠时停止。可拖动边界点、拖动轮廓、点边加点或右键删点。「指定帧重抠」仍按帧号或区间重新推理。

修补和重抠都另存新序列。自动导入且匹配选层时，宿主核对工程会话、合成、图层和来源，再替换选层并回读。仅导入项目栏不会换掉时间线素材。手动使用「替换所选抠图层」前选中原序列图层。

「媒体 → 增强」在视频生成时显示实时进度。分析阶段显示原片，收到增强帧后可拖动分屏线对比同一时刻的画面。时间码对应当前显示帧，暂时没有新帧时保留上一画面。点「查看实时进度」可重新展开，不会另建任务。完成后可比较首帧和播放成品。

「曲线」的「读取」和「应用」位于图表与预设之间。在 AE 中选择或切换关键帧时，面板只更新选区信息，保留当前曲线。点「读取」载入所选关键帧的曲线值。选预设、拖动控制点或编辑数字只改变预览，点「应用」写入。手柄越界时画布自动调整显示范围。

「工具 → 整理工程」可以按素材类型或文件格式归类项目栏根目录的全部或所选素材。确认时会复核当前工程、候选项目和目标目录。已有文件夹中的内容与磁盘文件保持原位，整理操作可在 AE 中一次撤销。

「教程 → 抖音 → 刷抖音」在当前映面板内打开抖音官网。专用 WebView2 子窗口跟随教程栏移动和缩放，使用独立的 `douyin-panel/profile` 会话目录。由用户在官网扫码并打开「消息」，窄面板可点「放大扫码」或「适宽」。找不到对应的面板时显示错误，禁止改用外部窗口。

快找在输入为空或重新唤起时只显示搜索框，输入后默认列出效果。底栏默认靠右，显示效果、脚本、收藏和设置图标。点齿轮可调整位置和常驻图标，所有筛选图标都隐藏后仍能用齿轮恢复。点击放大镜清空输入并收起列表，点空白区域、其他面板或按 Esc 关闭。汉化页「脚本」下的「CEP 面板与 JSX 脚本」默认折叠。

[联动使用说明](integrations/README.md) 包含 Photoshop 拆图补图、[Blender 配对](integrations/blender/README.md)、[PR 与剪映交接](integrations/editors/README.md) 以及试用包还原方式。拆图产物保存在工作区 `layers`，与缓存分开。

[本机增量打包](packaging/New-LinkedTrial.ps1) 使用当前完整安装、前端构建、校验过的 Adobe 签名工具、独立构建和输出目录。组件目录需要 Node.js 24 与许可、按 layers 锁文件安装的 node_modules、LaMa 权重、PS 启动程序、教程浏览组件、管理器、服务和守卫。运行 `./cep/native/Build-TutorialBrowser.ps1 -OutputDirectory $Components -WebView2Sdk $sdk -VsToolsDirectory $vs` 构建教程浏览组件。此包需保留完整安装的 DLL、媒体、语言模型及外置模型联接。

## 开发环境启动

从 `cep/frontend/` 用 Node.js 执行 `npm ci`、`npm run dev`，打开终端给出的本地地址并选择「打开浏览器模拟」。执行 `npm run build` 产出 CEP 前端文件。

用 Rust x64 MSVC 构建宿主绑定服务。

```powershell
cargo build --locked --offline --release --manifest-path native/rust/Cargo.toml -p aelocalizer-desktop --bin AeLocalizerService
```

用 PowerShell 7 运行 `stage-dev.ps1`，传入新输出目录、官方 CEP 12 的 `CSInterface.js` 和新编译的服务 EXE。用 `-LocalizationArchive` 指定已校验的 Rust 基线 ZIP，或用 `-FoundationDirectory` 复用首轮 `0.1.0` 开发目录的已校验资源。`-MediaDirectory` 加入 FFmpeg、ffprobe 和同目录 DLL。`-MediaModels` 读取对应目录的 `models.lock.json`，只复制校验通过的文件。`-LlmDirectory` 按 `llm.lock.json` 校验并加入 llama.cpp 与 Qwen3 权重。脚本组装目录并生成哈希清单，安装在后续 AE 验收时单独进行。

通过 `-DragExecutable` 传入由 `cep/native/DragFile.cpp` 构建的 `AeLocalizerDragFile.exe`，提供 Windows 原生文件拖放和 Shell 缩略图。暂存脚本将它放在 `runtime/drag/` 并加入哈希清单。

直接部署扩展时，可将 `AeLocalizerSetup.exe` 通过 `-InstallerExecutable` 放入 `runtime/installer/`。安装器检测 AE 的注册位置和本地磁盘，也能通过「定位 AE 目录」指定安装目录或 Support Files。不同位置的 AE 共用 Adobe 用户扩展目录。模型和任务数据可以另选磁盘。

在映的「设置 → 模型与缓存」可查看模型、外接运行库、任务和渲染文件的占用并打开目录。「模型换盘」优先使用已配置的管理器，旧版直装扩展可使用随附管理器。默认只迁模型与运行库，可选同步迁移工作区和媒体任务。迁移前保存并退出 AE。扩展自带文件及外接目录保留原件。

「清理缓存」只清理可确认的临时项。旧渲染按大小单列，默认不选。确认其他工程不再使用后，在「核对旧渲染」中选择文件并确认。删除前检查当前工程的素材和代理引用，重新核对文件身份及任务状态。

通过 `cep/native/Build-TutorialBrowser.ps1` 和 Microsoft WebView2 SDK 1.0.3537.50 构建 x64 教程浏览器。向 `stage-dev.ps1` 传入 `-TutorialBrowserExecutable`，助手及 SDK 许可文件放在 `runtime/tutorial-browser/`。站点使用系统 Edge WebView2 Runtime 和面板专用浏览资料，官方播放器仍通过原有入口访问。 [Microsoft WebView2 SDK](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.3537.50)

使用相同的 WebView2 SDK 运行 `cep/native/Build-QuickEffects.ps1`，向 `stage-dev.ps1` 传入生成的 `-QuickEffectsExecutable`。面板连接本机服务后，AE 编辑窗口中按 Ctrl+Space 打开「快速找效果」。键入名称筛选，方向键选择，Enter 应用到选中的图层，Esc 关闭。浏览器模拟也可用相同快捷键。

- SDK 文件的 SHA-256 为 `3C45400984772B88CDF4604B4763A29219F8071FDEDB9A1FA19D997349003783`。[Adobe CEP 12 SDK](https://github.com/Adobe-CEP/CEP-Resources/blob/master/CEP_12.x/CSInterface.js)
- 文件夹中需保留 Rust 服务、守卫、`resources` 与原许可，便携基线 ZIP 的 SHA-256 为 `DB65E7273491F098BD19431DF81DE71A14173647DD7914BD27129413C6EA4091`。本地 FFmpeg 用于开发验证，候选安装包应锁定可分发构建并按其许可提供对应资料。[FFmpeg](https://ffmpeg.org/legal.html)
- `llm.lock.json` 记录 `runtime` 和 `model` 的 `version`、`source`、`license`。`files` 将相对路径映射到 SHA-256，至少列出 `llama/llama-server.exe` 和 `Qwen3-4B-Instruct-2507-Q4_K_M.gguf`，同时列出所需 DLL 和许可证。字幕翻译优先使用锁中可选的 Vulkan 后端，完成任务后释放显存。缺少后端或启动失败时，字幕翻译与随包补译共用按需启动的本机 CPU 进程。独立开发可通过 `AELOC_CEP_LLAMA_URL` 接入 `http://127.0.0.1:<端口>/v1`，该进程由提供者管理。

## 共享 v1 接口

CEP 使用 Adobe CSInterface 启动 JSX 调用，React 用带 Bearer 令牌的本地 HTTP 请求访问随面板启动的后台。回包使用 `{ok:true,data}` 或 `{ok:false,error:{code,message}}`。启动返回包含 `/v1` 的本地地址。面板用完整 AE 构建号核对后台状态。

汉化首次探测尚无本机适配记录的 AE 构建时，目录探针需要向临时目录写出效果目录。如果 AE 弹出脚本写入权限提示，可在专用测试配置的「首选项 → 脚本和表达式」中允许脚本写入文件和访问网络，再复测启动及恢复。在用户配置中排查时先以 AE 原生提示判断权限，避免把所有目录超时归为同一原因。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /capabilities` | 协议版本、运行模式、汉化与各媒体任务的可用状态 |
| `GET /localization/status` | 引擎状态、宿主完整构建号、补译状态和适配原因 |
| `POST /localization/start`、`POST /localization/stop` | 启用当前宿主汉化、停用并报告原文恢复 |
| `GET /dictionary?q=…` | 查询词典 |
| `POST /media/probe` | 探测独立文件，返回时长、帧率和媒体流类型 |
| `POST /jobs` | 提交 `{kind,selection,options,inputs?}`，由任务类型确定设置 |
| `GET /jobs`、`GET /jobs/:id` | 任务、状态、进度、切点、缩略图和短视频预览 |
| `POST /jobs/:id/cancel`、`POST /jobs/:id/retry` | 取消或使用原选区创建新的任务 |
| `GET /library`、`GET /tutorials` | 读素材和教程工作区，各自的写接口保存标签、收藏、进度与时间点笔记 |
| `POST /library/folders/add`、`POST /library/folders/remove` | 按素材类别添加或移除多个本地素材目录 |
| `POST /library/presets/save`、`POST /library/presets/read` | 保存和读取动画预设或 `.图层.aelocpreset` 图层预设 |
| `GET /storage/info`、`POST /storage/open-dir`、`POST /storage/launch-manager` | 统计存储分类、定位目录、打开换盘或模型管理 |
| `POST /storage/clear-cache`、`POST /storage/clear-old-renders` | 清理临时项，或按确认的文件标识核对并删除旧渲染 |
| `POST /library/thumbnail`、`POST /library/preview` | 获取可见素材缩略图及兼容编码的本地视频预览 |
| `POST /tutorials/discover`、`POST /tutorials/player` | 搜索 B 站、筛选抖音本地片单，按教程 `id` 获取官方播放器地址 |

面板用 `$._aelocCep.dispatch(json)` 读选区与回填。选区包含项目会话、合成、图层和媒体的身份与时间。JSX 的 `selection` 接受 `layer`（图层入出点）或 `workArea`（图层与工作区交集）。`sourceIn/sourceOut` 是源文件秒数，`rangeStart/rangeEnd` 是合成秒数。分段切点以合成秒数返回，预览从源区间开始，最长 12 秒。

`applySceneCuts` 接收 `{selection,results:[{layerId,cuts}]}`。必须传入提交时的完整选区。JSX 在写入前核对原来源与范围，所有选层在一次撤销组里处理。用户可以在后台处理期间切换图层或合成。原图层失效时任务和切点仍保留，可从任务区查看。

`prepareMedia` 在提交前冻结来源。AE 需要先渲染的图层用 `inputs` 提交临时媒体。`applyMediaOutputs` 和 `applySubtitles` 按原选区回填。独立文件产物可导入工程，或通过 `/workspace/export` 复制到用户选择的目录。PNG 序列导出到独立子目录并保留帧名。「保存到素材库」通过 `/library/save` 把产物复制到库目录，后续可独立于任务目录复用。

面板默认把本次提交的最终视频、图片和 PNG 序列回填到对应来源层正上方。独立文件输出导入提交时的 AE 项目面板。每项任务一次撤销。关闭自动导入后，可以手动回填或替换兼容素材。字幕识别页显示阶段和条目，取样音频只作为识别输入。

补帧、超分和重复帧修复的非预览成品导入时自动预合成，按处理区间建立两个线性时间重映射关键帧。叠加模式在原层上方新建预合成层，保留成片像素尺寸并缩放到合成画幅。独立文件在项目栏创建带重映射图层的合成。导入前重新核对工程与来源，期间只移动播放头或取消选中不影响回填。

字幕翻译保留识别时间码，将可编辑的段落文字写到来源合成的画面层上方。多个语言版本同时保留，切换版本复用已有文字层。当前活动项仍为来源合成而查看器仅显示素材或单层时，写入后切回合成查看器并保留播放头。面板提示字幕的最近时间区间或正在遮挡字幕的图层独奏。

素材库的视频卡直接读取源文件显示缩略画面。鼠标悬停时静音播放，移出停止悬停预览。点击卡片或使用键盘可直接播放。

随包提供 Windows 原生拖放助手时，可从普通素材卡直接拖入 AE 项目面板或合成时间线。投放位置与撤销由 AE 处理。素材详情仍可使用「导入 AE」。

预设和效果可用「换素材」指定主图片或视频，用「加背景」指定独立底图。重新渲染后卡片更新，预览记录保留输入路径。主画面完全不透明时会遮挡底图。生成预览不会改写 `.ffx` 或 `.aelocpreset`，「添加图层」读取保存的图层信息，应用普通预设和效果时使用当前选层。

## 样片与检查

```powershell
$qa = Join-Path $env:TEMP ('ying-qa-' + [guid]::NewGuid().ToString('N'))
.\cep\fixtures\generate.ps1 -OutputDirectory (Join-Path $qa 'foundation-fixtures')
$env:AELOC_CEP_FIXTURES = Join-Path $qa 'foundation-fixtures'
$env:AELOC_CEP_TEST_ROOT = Join-Path $qa 'scratch/media'
$env:AELOC_CEP_FFMPEG = (Get-Command ffmpeg.exe).Source
$env:AELOC_CEP_FFPROBE = (Get-Command ffprobe.exe).Source
node --test cep/media/jobs.test.cjs cep/media/beats.test.cjs cep/media/qwen-asr.test.cjs cep/media/mam2-routing.test.cjs cep/media/separation-routing.test.cjs cep/media/separation-worker.test.cjs cep/host/bridge.test.cjs cep/local/workspace.test.cjs cep/local/tutorials.test.cjs cep/local/localization-routes.test.cjs tests/test_cep_local.cjs
```

`scene-source.mp4` 有重复帧、两个镜头切换和原声，`alpha.png` 和 `reference.zh.srt` 分别供后续透明通道和字幕检查。先在隔离 AE 空白工程加载 `fixtures/prepare-ae.jsx`，再用 `$._aelocCepFixture.create(<样片绝对路径>)` 创建包含裁剪输入和同源参考层的临时合成。使用图层区间时，已裁剪图层的入出点是 3.5–7.5 秒，默认阈值应检出合成时间 4.25 和 6.25 秒。应用后检查三段位置、同源层、切换选区期间的回填和一次撤销。
