# 映 · Ying CEP

Windows 版 After Effects 停靠面板。可以在同一处查看插件中文译名、调节关键帧曲线、整理素材和预设、拆分镜头，或把处理好的字幕与图像序列放回时间线。

[下载 Windows 安装包](https://github.com/LUXU218/Ying-CEP/releases/latest) · [模型选装](MODELS.md) · [安装与卸载](INSTALL.md) · [开发和打包](BUILDING.md)

## 第一次安装

1. 在 [Releases](https://github.com/LUXU218/Ying-CEP/releases) 的 **Assets** 中只下载文件名以 `Windows-x64.zip` 结尾的安装包。安装器会按需下载 MAM2 运行库。源码和四个 Runtime 分包都不用提前下载。
2. 对照同页的 `SHA256SUMS.txt` 核对文件。把 ZIP 完整解压到本地文件夹，保存工程并退出 AE。
3. 双击文件夹里的 `AeLocalizerSetup.exe`，选择数据目录。想点选或框选抠图主体时，先勾选「MAM2 手选主体抠图」。点「立即安装」。
4. 重开 AE，选择「窗口 → 扩展 → AeLocalizer · 映」。可以先新建合成，选中一对关键帧，在「曲线」里点「读取」，确认面板能读取选区。

> **签名与提示**　CEP 扩展使用项目自签证书。Windows 安装器没有受信任的 Authenticode 签名，系统可能显示未知发布者或阻止运行。来源不明、校验不符或策略拦截时请停止安装。请保持系统防护、Adobe 签名验证和 CEP 调试设置不变。详见 [安装指南](INSTALL.md)。

## 面板主题

在首页打开「设置 → 主题」。**简约**使用纯色面板和线条图标。深色和亮色下都可以选暖杏、银灰或豆沙。**个性**可搭配不同色调和本地图片、视频。新装默认简约，已有自定义壁纸或其他配色的用户会保留个人设置。切换主题不会删除壁纸。

## 选哪个版本

| 版本 | 提供的内容 | 适用场景 |
| --- | --- | --- |
| GitHub 核心版 | CEP 面板、汉化服务、曲线、预设与素材管理、图层工具、媒体工具和 FFmpeg | 先使用面板和常规剪辑工具，无需模型 |
| 含模型离线套件 | 同一核心包，另带转写、翻译、分离、抠图、修补、超分和补帧组件 | 需要在本机运行模型，仅供非商业使用和分享 |

**两版都可以选装 MAM2。** 需要支持 BF16 的 NVIDIA 显卡。勾选后，安装器从[作者的 Hugging Face 仓库](https://huggingface.co/Chenyi007/Matting-Anything-2)直接获取两个权重。核心版还会从 GitHub 下载运行库。装好后在 AE 里选中单个图层，进入「媒体 → 抠图 → 手选主体」。

语音转字幕、自动识别主体等功能需要对应的离线组件。已有含模型套件时，可以运行套件里的安装器，或点「导入离线包」选择能看到 `installer-catalog.json` 的文件夹。详见 [模型说明](MODELS.md)。

## 主要功能

- **汉化**　按照 AE 构建和插件的可用能力显示效果及参数译名。无法可靠识别的控件保留原文。
- **动画**　读取所选关键帧的缓动，编辑曲线并应用到选区。只切换选区不会覆盖正在编辑的曲线。
- **素材与媒体**　管理素材、图层预设和效果预览，检测镜头，处理音轨、字幕和视频，导入输出。可以在局部修补里用智能点选调整已生成的抠图序列。
- **联动**　支持 [Photoshop、Blender、Premiere Pro 和剪映工作流](cep/integrations/README.md)。各软件需另行安装。

## 兼容、隐私与反馈

面向 Windows x64。CEP 清单覆盖 AE 2020 到 2027，实际可用性与具体构建、第三方插件及安全策略有关。原生汉化还有独立的构建限制，见 [兼容性](docs/COMPATIBILITY.md)。暂不支持 macOS。

处理敏感工程前请阅读 [数据与联网说明](PRIVACY.md)。使用问题请在 [Issues](https://github.com/LUXU218/Ying-CEP/issues) 附上版本和复现步骤，安全问题请走 [私密报告](SECURITY.md)。反馈前检查截图和日志中的路径与账号信息。

## 许可

项目自有代码采用 [Apache License 2.0](LICENSE)。[NOTICE](NOTICE) 和 [LICENSE-MIT](LICENSE-MIT) 保留原有署名与许可。模型、FFmpeg 和其他外部组件各自适用 [第三方条款](THIRD_PARTY_NOTICES.md)。

[![Made with Slint](https://raw.githubusercontent.com/slint-ui/slint/v1.19.1/logo/MadeWithSlint-logo-whitebg.png)](https://slint.dev/)
