# Photoshop 拆图

在 Windows 的 Photoshop 打开一张图片或 PSD，选择“文件 → 脚本 → 浏览”，运行映扩展安装目录中的 `integrations/photoshop/YingLayers.jsx`。脚本调用同目录的 `YingPhotoshop.exe`。若将脚本单独复制到脚本菜单目录，它会查找当前用户的标准 CEP 扩展路径。

- 选择合并可见画面或当前图层、组。已有选区时默认沿用，保留羽化和镂空。没有选区时自动识别主体。
- 主体分层和移除都会修补背景。移除模式默认隐藏主体。仅抠图会保留主体及其蒙版。
- 角色分层使用整个输入，首次使用需下载约 13.4 GB 的本地模型。

脚本在副本中导出 8 位 RGB PNG。当前图层或组会单独显示，依赖其他图层的剪贴、混合和调整效果可能与合成画面不同。处理完成后打开工作区 `layers` 下的新 PSD。原文档保持打开，原有图层和原稿文件不变。

## 构建和检查

用 Windows .NET Framework 4.x 编译。将 `build.ps1 -OutputDirectory <扩展目录>/integrations/photoshop` 的两个产物与扩展的 Node 运行库、拆图代码和模型配套分发。

离线验证时，将 `PS_STAGE` 设为已组装的扩展根目录，将 `TEMP` 和 `TMP` 指向任务临时目录。运行 `node --test cep/integrations/photoshop/tests/bridge-smoke.cjs` 可检查处理链和输出 PSD。该测试不打开 Photoshop。
