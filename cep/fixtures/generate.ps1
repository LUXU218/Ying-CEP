[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$OutputDirectory,
    [string]$Ffmpeg = 'ffmpeg'
)

$ErrorActionPreference = 'Stop'
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null

function Invoke-Ffmpeg {
    & $Ffmpeg -hide_banner -loglevel error -nostdin -y @args
    if ($LASTEXITCODE -ne 0) { throw "FFmpeg 生成样片失败（$LASTEXITCODE）。" }
}

$source = Join-Path $OutputDirectory 'scene-source.mp4'
Invoke-Ffmpeg -f lavfi -i 'testsrc2=size=480x270:rate=24:duration=2' `
    -f lavfi -i 'color=c=white:size=480x270:rate=24:duration=2' `
    -f lavfi -i 'testsrc=size=480x270:rate=24:duration=2' `
    -f lavfi -i 'sine=frequency=440:sample_rate=48000:duration=6' `
    -filter_complex_threads 1 -filter_complex '[0:v]trim=end_frame=1,loop=loop=47:size=1:start=0,setpts=N/(24*TB)[still];[1:v]drawbox=x=12:y=12:w=70:h=42:color=black:t=fill[white];[2:v]format=yuv420p[moving];[still][white][moving]concat=n=3:v=1:a=0[v];[3:a]volume=0.15[a]' `
    -map '[v]' -map '[a]' '-c:v' libx264 -crf 23 -pix_fmt yuv420p '-c:a' aac -movflags +faststart $source

Invoke-Ffmpeg -i $source '-c:v' libvpx-vp9 '-b:v' 0 -crf 36 '-c:a' libopus (Join-Path $OutputDirectory 'preview.webm')
Invoke-Ffmpeg -f lavfi -i 'nullsrc=size=480x270,format=rgba,geq=r=225:g=191:b=156:a=if(between(X\,96\,383)*between(Y\,54\,215)\,255\,0)' `
    '-frames:v' 1 '-threads:v' 1 -update 1 (Join-Path $OutputDirectory 'alpha.png')

@'
1
00:00:00,500 --> 00:00:01,750
重复帧与定格

2
00:00:02,250 --> 00:00:03,750
第一个切点

3
00:00:04,250 --> 00:00:05,750
第二个切点
'@ | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $OutputDirectory 'reference.zh.srt')

[ordered]@{
    frameRate = 24
    duration = 6
    duplicateRange = @(0, 2)
    sourceCuts = @(2, 4)
    trimmedSourceRange = @(1.25, 5.25)
    trimmedCompositionRange = @(3.5, 7.5)
    expectedCompCuts = @(4.25, 6.25)
} | ConvertTo-Json | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $OutputDirectory 'reference.json')
