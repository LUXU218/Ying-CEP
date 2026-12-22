# CEP 离线打包工具

普通安装见 [安装指南](../../INSTALL.md)。发布版从 [构建指南](../../BUILDING.md) 的 `stage_public.py` 生成无模型的签名核心，再由 `modular_catalog.py` 组装安装包。未提供镜像时从本地目录读取分包。下面说明其他开发和联调工具，输入与输出布局各不相同。

## 完整目录打包工具

`New-OfflinePackage.ps1` 生成 Windows x64 ZIP64 安装包。输入为暂存 CEP 主目录、锁定的媒体模型目录和 Qwen 权重、可再分发的 FFmpeg 与 llama.cpp、对应源码及第三方许可、Microsoft VC Redist 和 Adobe ZXPSignCmd。构建使用 PowerShell 7 和 Python 3.8 以上版本，安装使用系统的 Windows PowerShell 5.1。

1. 根据 [CEP 开发指南](../README.md) 暂存 CEP 主目录。需要原生拖放助手和相应运行库。分层依赖用 `npm ci --omit=dev --prefix cep/integrations/layers` 安装，按 [Photoshop 构建说明](../integrations/photoshop/README.md) 补齐 `YingPhotoshop.exe`。开发暂存缺失时会警告，离线打包默认报错。仅在明确不分发联动功能时使用 `-CoreOnly` 排除整个 `integrations` 目录。
2. 用 `-PayloadMediaDirectory` 指定包含 `upstream-*`、`asr`、`matte`、`matte-v2`、`svfi` 等目录的媒体根目录，用 `-PayloadModelsDirectory` 指定包含 GGUF 权重的目录。SAM 2 存放在其他位置时才需要 `-TrackingDirectory`，用 `-MediaModelsLock` 提供与该套模型匹配的主锁文件。
3. `-FFmpegDirectory` 和 `-LlamaDirectory` 指向包含配套 DLL 的运行时目录。llama.cpp 目录须保留许可证。传入 `-LlamaVulkanArchive` 可将经过哈希校验的 b6800 Windows x64 Vulkan 后端加入签名核心，用于字幕翻译。FFmpeg 对应源码、构建参数及版本清单放在 `-CorrespondingSourceDirectory`，其中的 `Third-party.md` 同时放入签名 CEP。 [llama.cpp b6800 下载](https://github.com/ggml-org/llama.cpp/releases/tag/b6800)
4. `-VCRedist` 指向微软官方 x64 离线安装程序。正式包用 `-Certificate` 指定签名证书，通过 `AELOC_CEP_CERT_PASSWORD` 提供密码。

本机试用包用 `-QASelfSign` 自动生成有效期 3650 天的自签名证书。打包后删除临时私钥，在输出目录的 `signature-verification.txt` 查看验签结果和到期日。使用面板无需手动安装证书。

已有一套运行库时，`-PreparedPayloadDirectory` 指向同时包含 `runtime.zip` 和 `runtime-inventory.json` 的目录。构建会复制这两个文件，逐项核对 ZIP 路径和 SHA-256，原文件保留。请配套使用同一版本的模型锁和插帧运行库清单。

签名 CEP 的 `offline-payload.json` 记录候选版本、VC 版本和两个外置文件的 SHA-256。`build-inventory.json` 记录主包、模型和运行库文件的摘要。安装时先校验三个包文件，检查内外清单和扩展签名元数据，再从暂存目录替换扩展。Adobe 验签由构建端执行。

宿主点测可用 `Install.ps1 -ExtensionsDirectory <测试目录>` 安装到独立配置。已使用宿主 VC 运行库的隔离测试可加 `-SkipVCRedist`。清洁 Windows 验收用安装包默认流程并断开外网。

## 模块化分包与图形安装程序（`AeLocalizerSetup.exe`）

1. 运行 `New-ModularCatalog.ps1` 或 `python cep/packaging/modular_catalog.py`。核心输入选暂存目录或已签名 ZXP，输出选独立新目录。ZXP 按原字节复制。用 `-DryRun` 或 `--dry-run` 可先检查文件归属、组件依赖和已有锁清单，不生成归档。
2. 分包器和安装器共用 [组件定义](installer-preview.json)。实际构建生成版本 1 的 `installer-catalog.json`，包含下载地址、压缩与解压尺寸、文件数、包和关键文件的 SHA-256。清单中的 `packages` 对应同级 `packages` 目录。
3. `Build-SetupInstaller.ps1` 编译 [图形安装器](../../native/rust/cep-installer)，支持多源下载、离线包导入、组件管理和数据迁移。[外置路径配置](../local/install-paths.cjs) 依次使用参数、环境变量、`%LocalAppData%\AeLocalizer-CEP\install-paths.json` 和默认路径。

## 独立安装联动版

直接使用已生成的本机包时，保留 `AeLocalizerSetup.exe`、`installer-catalog.json` 和 `packages` 的相对位置，保存工程并退出 AE 和相关助手后运行安装器。该离线包可装到空扩展目录，包含面板、宿主桥、服务与基础媒体工具。大型媒体模型和翻译运行库单独管理。版本校验时从同一目录运行 `AeLocalizerSetup.exe --cli-verify`。

开始菜单启动数据目录里的管理器副本。它没有随附清单时会显示内置预览版本。更新或修复前，在「安装与模型」中点「导入离线包目录」，选择当前安装包所在目录，确认窗口版本与清单一致。核心包不提供模型下载。

从源码组装时先执行 `npm ci --prefix cep/frontend` 和 `npm run build --prefix cep/frontend`。用 `Build-SetupInstaller.ps1` 构建管理器。另需完整的离线基础 ZXP、匹配当前前端的联动 ZXP 和两者的可信 SHA-256、Adobe ZXPSignCmd 4.1.3 x64、PowerShell 7.2 以上版本及 Python 3.10 以上版本。

```powershell
./cep/packaging/New-LinkedInstaller.ps1 -BaseZxp $baseZxp -BaseSha256 $baseHash `
    -LinkedZxp $linkedZxp -LinkedSha256 $linkedHash -SetupExecutable $setup `
    -ZxpSignCmd $signer -Build $build -OutputDirectory $out -Version $version
```

使用两个不同的新目录。脚本核对两个输入包的摘要和签名，用当前构建的前端逐文件匹配联动版，补齐基础包里的 DLL 和许可证，再将同一份管理器放入扩展和安装目录。输出为本机自签包，可能含本机封面，仅供本机使用。构建目录里的签名中间文件在检查输出后可删除。

旧直装版迁移前用 `AeLocalizerSetup.exe --inspect-json` 记录有效路径，并核对模型、外置目录联接和个人文件。卸载时，缺少逐文件安装记录的扩展会移出 Adobe 扩展目录，卸载结果显示原件位置。重装核心后要按原路径接回这些旧版外置组件。受管安装的升级按安装记录替换文件，默认卸载保留未登记内容和外部联接。

## 本机联动增量包

`New-LinkedTrial.ps1` 使用 PowerShell 7.2 以上版本，生成配套的 `Ying-Local.zxp` 和 `YingTrial.exe`。关闭 AE、Photoshop 和相关助手后启用或还原。请保留原始试用包和同目录的 `Before-Ying` 备份，文件被其他程序改动时还原会停止。
