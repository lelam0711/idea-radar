[CmdletBinding()]
param(
  [ValidateSet("Start", "Stop", "Restart", "Open", "Status")]
  [string]$Action = "Start",
  [switch]$NoBrowser
)
$ErrorActionPreference = "Stop"
$root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$node = Join-Path $root "runtime\node\node.exe"
$python = Join-Path $root "runtime\python\python.exe"
if (-not (Test-Path -LiteralPath (Join-Path $root "PORTABLE-RELEASE.json"))) { throw "Đây không phải thư mục Idea Radar portable đã đóng gói." }
if (-not (Test-Path -LiteralPath $node) -or -not (Test-Path -LiteralPath $python)) { throw "Thiếu runtime; hãy giải nén toàn bộ ZIP trước khi chạy." }
$env:IDEA_RADAR_DATA_DIR = Join-Path $root "data"
$env:PYTHONHOME = Join-Path $root "runtime\python"
$env:PYTHONNOUSERSITE = "1"
$env:PATH = "$(Join-Path $root 'runtime\node');$(Join-Path $root 'runtime\python');$env:PATH"
Set-Location -LiteralPath $root
$env:IDEA_RADAR_PORTABLE = "1"
# Never stop or silently reuse another Idea Radar checkout on the same port.
$listener = Get-NetTCPConnection -LocalAddress "127.0.0.1" -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($listener) {
  $process = Get-CimInstance Win32_Process -Filter "ProcessId = $($listener.OwningProcess)" -ErrorAction SilentlyContinue
  $expected = (Join-Path $root "src\api\server.js").Replace('\','/')
  if (-not ([string]$process.CommandLine).Replace('\','/').Contains($expected)) {
    throw "Cổng 8787 đang thuộc một bản Idea Radar khác. Hãy đóng bản đó trước; bản portable chưa được khởi động."
  }
}
& (Join-Path $root "Idea Radar Control\_idea-radar-control.ps1") -Action $Action -NoBrowser:$NoBrowser
