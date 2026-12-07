$ErrorActionPreference = "Stop"
$root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
if (-not [Environment]::Is64BitOperatingSystem) { throw "Windows 64-bit is required." }
$node = Join-Path $root "runtime\node\node.exe"
$python = Join-Path $root "runtime\python\python.exe"
$env:PYTHONHOME = Join-Path $root "runtime\python"
$env:PYTHONNOUSERSITE = "1"
Write-Host "Idea Radar portable - runtime check"
& $node --version
if ($LASTEXITCODE -ne 0) { throw "Node.js check failed" }
& $python -B -c "import sys,ssl,sqlite3,ctypes,asyncio,requests,selenium,trio,socks,PIL; print('Python',sys.version.split()[0]); print('Selenium',selenium.__version__); print('Requests',requests.__version__); print('Pillow',PIL.__version__); print('Runtime OK')"
if ($LASTEXITCODE -ne 0) { throw "Python dependencies check failed" }
$release = Get-Content -Raw -LiteralPath (Join-Path $root "PORTABLE-RELEASE.json") | ConvertFrom-Json
Write-Host "Companion: $($release.companionVersion)"
Write-Host "Candidates/runs: $($release.data.runs); Etsy shops: $($release.data.shops); Etsy listings: $($release.data.listings)"
Write-Host "Data directory: $(Join-Path $root 'data')"
Write-Host "Ready. Install Chrome + Edge if missing, load the extension, then use START IDEA RADAR.cmd."
