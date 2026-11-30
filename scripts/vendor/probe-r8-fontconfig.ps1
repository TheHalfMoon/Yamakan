# R8/Q3: assert the vendored FFmpeg uses fontconfig, not DirectWrite.
$ErrorActionPreference = "Stop"
$root = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$ff = Join-Path $root "vendor\ffmpeg-win64-r8\ffmpeg.exe"
if (-not (Test-Path $ff)) { throw "missing $ff" }
$tmp = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ("r8-probe-" + [guid]::NewGuid().ToString("N")))
Push-Location $tmp
try {
  @"
[Script Info]
ScriptType: v4.00+
PlayResX: 64
PlayResY: 64
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,12,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,2,0,0,0,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,x
"@ | Set-Content -Encoding ascii t.ass
  $log = & $ff -hide_banner -loglevel info -f lavfi -i color=c=black:s=64x64:d=0.04 -vf ass=t.ass -frames:v 1 -f null - 2>&1 | Out-String
  if ($log -notmatch "Using font provider fontconfig") {
    throw "expected fontconfig provider`n$log"
  }
  if ($log -match "font provider directwrite") {
    throw "DirectWrite must be disabled`n$log"
  }
  Write-Host "R8 font provider probe OK (fontconfig)"
  # The libass linked into this ffmpeg.exe, as libass itself reports it: 0.17.3 (BUILD.json), not
  # the 0.17.5 that MSYS2 had installed beside the build.
  $verbose = & $ff -hide_banner -loglevel verbose -f lavfi -i color=c=black:s=64x64:d=0.04 -vf ass=t.ass -frames:v 1 -f null - 2>&1 | Out-String
  $libass = ($verbose -split "`r?`n") | Where-Object { $_ -match "libass (API version|source)" }
  if (-not $libass) { throw "libass did not report its version`n$verbose" }
  $said = $libass -join "`n"
  # The API version line itself is 0.17.3's, and so is the source line's version where it says one.
  $api = $libass | Where-Object { $_ -match "libass API version:" }
  if (-not $api -or ($api | Where-Object { $_ -notmatch "libass API version: 0x0?1703000\b" })) {
    throw "expected libass API version 0x1703000`n$said"
  }
  if ($libass | Where-Object { $_ -match "libass source:.*\(>= (\d+\.\d+\.\d+)\)" -and $Matches[1] -ne "0.17.3" }) {
    throw "libass source names another version`n$said"
  }
  if ($said -match "0\.17\.5|0x1705000|0x01705000") { throw "libass 0.17.5 is linked`n$said" }
  Write-Host "R8 libass probe OK:`n$said"
}
finally {
  Pop-Location
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
