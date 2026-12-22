#Requires -Version 7.0

function Get-CoreInventory([string]$Stage) {
    $files = Get-ChildItem -LiteralPath $Stage -File -Recurse -Force | Sort-Object FullName
    Get-FileHash -LiteralPath $files.FullName -Algorithm SHA256 | ForEach-Object {
        [ordered]@{ path = [IO.Path]::GetRelativePath($Stage, $_.Path).Replace('\', '/'); sha256 = $_.Hash }
    }
}

function Invoke-ZxpSign($Tool, $Stage, $Archive, $Certificate, $Label, $Days) {
    $report = Join-Path (Split-Path -Parent $Archive) 'signature-verification.txt'
    $password = $env:AELOC_CEP_CERT_PASSWORD
    if ($Certificate) { $Certificate = (Resolve-Path -LiteralPath $Certificate).Path }

    # ZXPSignCmd writes private keys and verification copies to both the working and temp directories.
    $parent = Split-Path -Parent $Stage
    $temp = New-Item -ItemType Directory -Path (Join-Path $parent ('sign-' + [guid]::NewGuid().ToString('N')))
    $previousTemp, $previousTmp = $env:TEMP, $env:TMP
    Push-Location -LiteralPath $temp.FullName
    try {
        $env:TEMP = $env:TMP = $temp.FullName
        if (!$Certificate) {
            $Certificate = Join-Path $temp.FullName 'session.p12'
            $key = [byte[]]::new(32)
            $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
            try { $rng.GetBytes($key) } finally { $rng.Dispose() }
            $password = [BitConverter]::ToString($key).Replace('-', '')
            & $Tool -selfSignedCert CN Local AeLocalizer $Label $password $Certificate -validityDays $Days
            if ($LASTEXITCODE) { throw 'Could not generate the local QA certificate.' }
        }
        & $Tool -sign $Stage $Archive $Certificate $password
        if ($LASTEXITCODE) { throw 'Adobe ZXP signing failed.' }
        & $Tool -verify $Archive -certInfo | Tee-Object -LiteralPath $report
        if ($LASTEXITCODE) { throw 'Adobe ZXP signature verification failed.' }
    } finally {
        $env:TEMP, $env:TMP = $previousTemp, $previousTmp
        Pop-Location
        $temp.Refresh()
        if ($temp.Parent.FullName -ne $parent -or ($temp.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Unexpected signing directory: $($temp.FullName)"
        }
        Remove-Item -LiteralPath $temp.FullName -Recurse -Force
    }
}
