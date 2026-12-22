# 开发和构建

本仓库包含 Windows 版面板、宿主脚本、本地服务、安装器、分包代码和测试。普通安装请按 [安装指南](INSTALL.md) 操作。构建环境需有 PowerShell 7、Node.js 24、Python 3.11 或更高版本、Rust stable MSVC x64、Visual Studio C++ 工具和 Windows SDK。编译守卫需要 [Frida Core DevKit 17.29.0](https://github.com/frida/frida/releases/tag/17.29.0) 的 Windows x86_64 版本。签名使用自行获取的 Adobe ZXPSignCmd。

在已初始化 MSVC x64 环境的终端，从仓库根目录执行。选择全新的构建目录，避免混入上次的文件。下文的 `$repo`、`$out`、`$sdk` 均为本地路径。

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$repo = (Get-Location).Path
$out = (New-Item -ItemType Directory -Path (Join-Path $repo 'out')).FullName
$sdk = Join-Path (Split-Path -Parent $repo) 'sdk'
$env:TEMP = $env:TMP = (New-Item -ItemType Directory "$out\tmp").FullName
$env:CARGO_TARGET_DIR = "$out\target"
$env:FRIDA_DEVKIT_DIR = "$sdk\frida-core"
$env:PYTHONDONTWRITEBYTECODE = '1'

npm ci --ignore-scripts --prefix cep/frontend
npm ci --ignore-scripts --prefix cep/integrations/layers
npm run build --prefix cep/frontend -- --outDir "$out\frontend"

$flags = @('-C','link-arg=/Brepro','-C','strip=debuginfo')
$roots = @($repo, $out, $env:USERPROFILE, $env:CARGO_HOME, $env:RUSTUP_HOME)
foreach ($root in $roots) {
    if ($root) {
        $flags += "--remap-path-prefix=$root=/build"
        $flags += "--remap-path-prefix=$($root.Replace('\','/'))=/build"
    }
}
$env:CARGO_ENCODED_RUSTFLAGS = $flags -join [char]31
cargo build --locked --release --manifest-path native/rust/Cargo.toml -p aelocalizer-desktop --bin AeLocalizerService -p aelocalizer-cep-installer --bin AeLocalizerSetup
& .\tools\build_guard_host.ps1 -OutputDirectory "$out\guard"
```

## 组装核心版

[运行库清单](cep/packaging/public-runtime.json) 锁定媒体程序、辅助工具和声明文件的相对路径与 SHA-256。这些文件独立于本仓库编译的前端、服务、安装器和守卫。复用同版本运行库时，先核对官方发布页的 SHA-256，解压 Windows 核心 ZIP 到 `$sdk\release`，使该目录直接包含 `packages`。只用作输入的解包副本不会用于安装。

```powershell
$version = '12.22.2'
$zxp = "$sdk\release\packages\aeloc-cep-$version-core-cep.zxp"
& "$sdk\ZXPSignCmd.exe" -verify $zxp -certInfo
[IO.Compression.ZipFile]::ExtractToDirectory($zxp, "$out\runtime")
py -3 -B cep/packaging/stage_public.py --frontend "$out\frontend" --runtime "$out\runtime" --binaries "$out\target\release" --guard "$out\guard" --output "$out\stage" --version $version
```

独立编译外部组件时，先核对来源、许可证和源代码。更换组件须同步更新对应的许可文件、源码包和运行库清单。FFmpeg 的准确版本和构建步骤在同一 Release 的 `FFmpeg-Source.zip`。用 `npm run dev --prefix cep/frontend` 启动开发服务器，在地址后加 `?mock=1` 可以在浏览器预览样例。发布构建排除浏览器演示数据和未被面板引用的样片。开发调试另见 [CEP 说明](cep/README.md)。

## 签名和生成离线清单

将原版 Microsoft VC++ x64 运行库放在 `$sdk\vc_redist.x64.exe` 并核对微软签名。下面的开发构建会生成临时自签证书，并验证 ZXP。自签不能证明 Windows 安装器的发布者身份。用自己的签名证书时，遵守 [Adobe 的分发说明](https://github.com/Adobe-CEP/Getting-Started-guides/blob/master/Package%20Distribute%20Install/readme.md)。勿提交证书、口令或日志。

```powershell
. .\cep\packaging\PackageCore.ps1
Invoke-ZxpSign "$sdk\ZXPSignCmd.exe" "$out\stage" "$out\Ying-CEP.zxp" $null 'Ying CEP' 3650
New-Item -ItemType Directory "$out\empty"
py -3 -B cep/packaging/modular_catalog.py --version $version --output "$out\kit" --core-zxp "$out\Ying-CEP.zxp" --media-dir "$out\empty" --models-dir "$out\empty" --vc-redist "$sdk\vc_redist.x64.exe" --vc-version 14.44.35211.00 --compress-level 3
Copy-Item -LiteralPath "$out\target\release\AeLocalizerSetup.exe" -Destination "$out\kit"
```

`kit` 中的安装器、清单和分包需一起保留。分发前加入使用说明、许可和对应源码，单独保留构建校验报告。按 [模型说明](MODELS.md) 确认授权后，才可用含锁定清单的媒体目录和语言模型目录生成另一套离线分包。勿把模型、测试工程、缓存、本机路径、签名密钥或开发者设置复制进核心版。

## 常用检查

```powershell
npm run check --prefix cep/frontend
node --test tests/test_cep_local.cjs
node --test cep/frontend/tests/tutorial-player-native.test.cjs
py -3 -B -m unittest discover -s cep/packaging -p test_modular_catalog.py -v
cargo test --locked --release --manifest-path native/rust/Cargo.toml -p aelocalizer-cep-installer
```

安装器测试会在临时目录创建文件和目录联接，并在本机回环地址测试断点续传。媒体、编辑器和宿主集成测试另需相应运行库、样片或已安装的软件。发布前用最终 ZIP 实装，核对分包摘要、安装文件、体检与卸载后的用户数据，再在目标 AE 构建中验证面板。
