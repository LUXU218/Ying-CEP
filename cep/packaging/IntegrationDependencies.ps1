function Confirm-CepIntegrations {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$CepRoot,
        [string]$NodeExecutable,
        [switch]$Development
    )
    $modules = Join-Path $CepRoot 'integrations/layers/node_modules'
    $helper = Join-Path $CepRoot 'integrations/photoshop/YingPhotoshop.exe'
    $issues = @()
    foreach ($name in 'pngjs', 'ag-psd') {
        $manifest = Join-Path $modules "$name/package.json"
        if (!(Test-Path -LiteralPath $manifest -PathType Leaf)) { $issues += $manifest }
    }
    # 在暂存目录实际加载入口，避免只复制了包清单或遗漏 ag-psd 的间接依赖。
    if (!$issues.Count -and $NodeExecutable) {
        $probe = @'
const path = require('path');
for (const [name, entry] of [['pngjs', 'PNG'], ['ag-psd', 'writePsdBuffer']]) {
  const dir = path.resolve(process.argv[1], name);
  try {
    if (typeof require(dir)[entry] !== 'function') throw new Error('缺少导出 ' + entry);
  } catch (error) {
    console.log(dir + ' - ' + error.message);
    process.exitCode = 1;
  }
}
'@
        $details = & $NodeExecutable -e $probe $modules
        if ($LASTEXITCODE) { $issues += "无法加载 $modules 下的生产依赖（退出码 $LASTEXITCODE）。" + ($details -join "`n") }
    }
    if (!(Test-Path -LiteralPath $helper -PathType Leaf)) { $issues += $helper }
    if (!$issues.Count) { return }
    $message = "分层或 Photoshop 联动依赖缺失或不可用：`n" + ($issues -join "`n") +
        "`n在仓库根目录执行 npm ci --omit=dev --prefix cep/integrations/layers。" +
        "用 cep/integrations/photoshop/build.ps1 -OutputDirectory <独立构建目录> 构建，" +
        "将 YingPhotoshop.exe 复制到 cep/integrations/photoshop 后重新暂存。"
    if ($Development) { Write-Warning $message }
    else { throw $message }
}
