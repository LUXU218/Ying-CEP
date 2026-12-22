# 映 · Premiere Pro 和剪映交接

在完整 Windows 安装目录双击 `YingEditors.cmd`，添加媒体、SRT 或已完成的映媒体任务 `job.json`，选输出目录，点「生成交接包」。可多次添加不同文件夹的素材。新建的 `Ying-*` 目录可整体复制到另一台电脑。导入后保留此目录，移走素材会让剪辑工程失去引用。

- 拆图可同时选择 `background.png` 和 `foreground.png`。可编辑 PSD 供支持的宿主另行导入。共享 AE 成片时直接选渲染文件。
- 勾选节拍、分段或提取 WAV 时，每次只选一个音视频源。需要随包提供的 FFmpeg 和 ffprobe。「按镜头分段」按画面变化另存 H.264 MP4 片段，保留原文件。透明视频请使用原文件，分段版不带透明度。
- 映任务的字幕按图层起点移到合成时间。单独选择的 SRT 保留原时间。切点和节拍写入 `timing.csv`，秒数从零开始，帧编号按所填帧率计算。有标记时还会生成 `*-timing.wav` 提示音轨。

## Premiere Pro

**25.6 及以上**可用 Adobe UXP Developer Tool 加载 [uxp/manifest.json](uxp/manifest.json)，打开「映 · 素材交接」。选择交接包目录后，点击「导入媒体与字幕」。将 SRT 从素材箱拖到序列创建字幕轨。在目标序列打开时，可另点「写入序列节拍和切点」，重复写入会跳过同名同时间的标记。重复导入媒体可能产生副本。

「链接 AE 工程中的合成」独立选择已保存的 AEP，通过 Premiere Pro 原生接口导入全部合成，需要两端安装兼容版本。源工程和依赖素材需继续可用。接口参见 Adobe [Project](https://developer.adobe.com/premiere-pro/uxp/ppro-reference/classes/project) 和 [Markers](https://developer.adobe.com/premiere-pro/uxp/ppro-reference/classes/markers)。

**支持 ExtendScript 的旧版**可用 ExtendScript Debugger 连接 Premiere Pro 后运行 [YingPremiere.jsx](YingPremiere.jsx)，选择交接包目录。脚本新建素材箱。已打开序列时可确认添加标记，支持创建字幕轨的宿主还可确认添加首条 SRT。其他字幕从素材箱拖入。

## 剪映桌面版

1. 导入交接包内的视频、图片和音频。透明前景放上轨，背景放下轨，起点对齐。需要分段时依编号排列 `*-clip-*.mp4`，避免和原视频重复铺放。
2. 通过当前版本的本地字幕入口导入 SRT。此步骤需要支持本地字幕的桌面版本。[CapCut 桌面版的导入说明](https://www.capcut.com/help/how-to-import-subtitles)可作参考，国内版菜单可能不同。
3. 把提示音轨对齐到时间零点，按波形尖峰卡点，导出前静音或移除提示音轨。交接方式不读写剪映草稿，不自动创建时间线。

## 验证

在此目录运行 `node tests/export.test.cjs <独立临时目录> <FFmpeg工具目录>`。需 Node.js 24 和同目录的 `ffmpeg.exe`、`ffprobe.exe`。测试用真实媒体验证转码、分段、音轨与时间码，用模拟对象验证 Premiere Pro 导入流程。
