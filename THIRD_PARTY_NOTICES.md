# 第三方组件和分发范围

仓库中的项目代码采用 [Apache License 2.0](LICENSE)。[NOTICE](NOTICE) 与 [原 MIT 许可](LICENSE-MIT) 保留原代码署名。第三方源码、二进制文件、网站内容、商标和模型适用各自条款。请保留对应许可证，单独确认你计划的使用和分发方式。

## CEP 扩展和安装器

| 组件 | 来源和许可 |
| --- | --- |
| 面板及脚本汉化 | 部分实现改编自 After Effects Plugin Localizer，© 2026 verse。源码见 `native/rust/panels/LICENSE`，二进制版见 `licenses/Panels-MIT.txt`。 |
| 前端 | [React、React DOM、Scheduler](https://github.com/facebook/react)、[core-js](https://github.com/zloirock/core-js)、[abortcontroller-polyfill](https://github.com/mo/abortcontroller-polyfill) 等依赖的原始许可随扩展提供。 |
| PSD 读写 | [ag-psd](https://github.com/Agamnentzar/ag-psd)、[pngjs](https://github.com/pngjs/pngjs)、[base64-js](https://github.com/beatgammit/base64-js)、[pako](https://github.com/nodeca/pako) 的许可见 `integrations/layers/node_modules` 下对应目录。 |
| 本地服务 | [Node.js](https://nodejs.org/) 及随附依赖的许可见 `runtime/node/LICENSE`。Rust 依赖清单与许可见 `licenses/rust-distributed.json`、`licenses/rust-licenses.txt`。 |
| 安装器界面 | [Slint 1.19.1](https://github.com/slint-ui/slint/tree/v1.19.1)，采用 [Slint Royalty-free Desktop, Mobile, and Web Applications License 2.0](https://github.com/slint-ui/slint/blob/v1.19.1/LICENSES/LicenseRef-Slint-Royalty-free-2.0.md)。分发页面保留官方署名徽标。 |
| 本机汉化守卫 | [Frida Core 17.29.0](https://github.com/frida/frida-core/tree/17.29.0)，wxWindows Library Licence 3.1。随附许可、特别例外和 GNU Library GPL 文本见 `licenses/frida-core-*.txt`。 |
| Windows 运行库 | Microsoft Visual C++ 与 WebView2 组件遵循 Microsoft 条款。运行库及本机助手附带的许可证和声明保留在 `runtime` 对应目录。 |
| 媒体转码 | [FFmpeg n8.1.4](https://github.com/FFmpeg/FFmpeg/tree/n8.1.4) 通过独立的 FFmpeg 和 ffprobe 进程运行，启用 GPL、x264、libvpx、Opus 和 zlib。此构建按 GPL-2.0-or-later 分发。见 `licenses/ffmpeg` 及同版 `FFmpeg-Source.zip` 中的源代码、依赖源包、配置与构建脚本。转发二进制包时一并提供对应源码。 |

公开版通过 After Effects 内置的 CEP 接口访问宿主。Adobe 软件、SDK 和签名工具需要单独取得，适用 Adobe 条款。本项目与 Adobe 没有官方隶属或背书关系。

## 可选组件

GitHub 核心安装包不附模型。MAM2 的两个权重由用户选择后从[作者的 Hugging Face 仓库](https://huggingface.co/Chenyi007/Matting-Anything-2)直接下载。[上游代码](https://github.com/ChenyiZhang007/Matting-Anything-2)及各依赖保留原有许可。四个 MAM2 Runtime ZIP 为本应用配套运行库，包含 Python、PyTorch、SciPy、CUDA 和 cuDNN 等组件。各分包的 `matte/notices` 中附有运行库使用说明。请保留依赖目录内的第三方许可。

含模型套件仅用于非商业分享，完整条款、来源和限制见 [模型说明](MODELS.md) 及该套件的许可证目录。单独使用任一组件时，请检查该组件自身的授权。
