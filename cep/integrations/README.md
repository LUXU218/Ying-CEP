# 映 · 应用联动

安装扩展后，在 AE 的「窗口 → 扩展」打开「AeLocalizer · 映」。联动脚本位于扩展的 integrations 文件夹。需要拆图时，从含模型版安装「AI 图片抠图与拆图修补」。请先用工程副本试用，保留原稿。

## 开始使用

- **预设**　素材 → 预设。点「保存」旁的箭头选预览方式。双击卡片应用。清理请用面板的「设置 → 存储」或扩展内随包管理器。
- **点选抠图**　选一张图片或一段视频，进媒体 → 抠图。选图片主体或视频精细抠图 → 点选 / 笔刷。读取参考帧后可弹出大画布。左键加选，右键减选，滚轮缩放。模型首次加载需等待，复杂遮挡可换帧继续标注。需要已安装的对应抠图模型。
- **拆图**　媒体 → 拆图。选源图层、打开图片或取合成当前帧，点「生成分层 PSD」。拖动「检查遮挡」查看背景。可导入黑白或透明蒙版，尺寸需与原图一致。通过「最近成品」找回输出。成品在映工作区的 layers 目录。
- **Photoshop**　用「文件 → 脚本 → 浏览」运行 integrations/photoshop/YingLayers.jsx。可使用当前选区，选择合并可见图层或单层。处理使用 RGB 8 位副本，生成新 PSD。普通拆图使用本机 BiRefNet 与 LaMa，复用完整安装中的 upstream-matte 运行库，不需要云端填充或 ComfyUI。
- **动漫角色**　「角色拆分」另需高帧率补帧运行库和 NVIDIA 显卡，首次按需下载约 13.44 GB 权重及依赖，支持续传。已验证加载依赖与 PSD 读写，完整角色推理待验证。使用前请核对模型许可。
- **Blender**　选中 AE 空对象或相机，设置 → Blender，保存工程并选联动目录，点「启动 Blender 联动」或「打开 .blend 副本」。绑定后修改工作区内的位置、旋转、缩放或缓动，等待重新采样。旧版 AE 2020、2021 关闭面板后需重绑。详见 integrations/blender/README.md。
- **PR 与剪映**　设置 → PR / 剪映，或双击 integrations/editors/YingEditors.cmd。选择媒体、字幕和输出目录。PR 可选用对应版本的脚本或面板。剪映手动导入交接包，不会改写现有草稿。详见 integrations/editors/README.md。
- 「设置 → 脚本目录」可定位上述脚本。默认目录为 %APPDATA%\Adobe\CEP\extensions\AeLocalizer-CEP\integrations。也可在设置里将拆图、抠图、三维固定到左栏。

## 版本与来源

联动时保持映面板可见。不同版本的宿主和插件支持范围请以发行说明为准。

- [LaMa](https://github.com/advimman/lama) 使用 [Carve 转换的 ONNX 权重](https://huggingface.co/Carve/LaMa-ONNX/blob/main/lama_fp32.onnx)，许可见含模型套件中的 LaMa-Apache-2.0.txt。
- [See-through](https://github.com/shitagaki-lab/see-through) 按需获取，下载清单在 character/models.json 和 character/runtime.json。模型及其上游许可单独适用。
- Node.js 许可见 runtime/node/LICENSE。ag-psd、pngjs、pako 和 base64-js 保留各自目录中的 LICENSE。前端所用 core-js 和 abortcontroller-polyfill 许可在 licenses 目录。
