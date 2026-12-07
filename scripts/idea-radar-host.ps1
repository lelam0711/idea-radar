[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$ProjectRoot
)

$ErrorActionPreference = "Continue"
$ProjectRoot = [System.IO.Path]::GetFullPath($ProjectRoot)
$RuntimeDirectory = Join-Path $ProjectRoot ".runtime"
$ServerScript = Join-Path $ProjectRoot "src\api\server.js"
$StdoutLog = Join-Path $RuntimeDirectory "idea-radar.stdout.log"
$StderrLog = Join-Path $RuntimeDirectory "idea-radar.stderr.log"
$HostLog = Join-Path $RuntimeDirectory "idea-radar.host.log"
$HealthUrl = "http://127.0.0.1:8787/health"

New-Item -ItemType Directory -Force -Path $RuntimeDirectory | Out-Null

function Write-HostLog([string]$Message) {
  $line = "{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss.fff"), $Message
  Add-Content -LiteralPath $HostLog -Value $line -Encoding utf8
}

function Test-Health {
  try {
    $health = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2
    return $health.status -eq "ok"
  } catch {
    return $false
  }
}

try {
  $nodePath = (Get-Command node.exe -ErrorAction Stop).Source
} catch {
  Write-HostLog "Không tìm thấy node.exe: $($_.Exception.Message)"
  exit 1
}

Write-HostLog "Host giám sát bắt đầu."
while ($true) {
  if (Test-Health) {
    Start-Sleep -Seconds 3
    continue
  }

  Write-HostLog "Server không online; đang khởi động lại Node."
  try {
    & $nodePath $ServerScript 1>> $StdoutLog 2>> $StderrLog
    $exitCode = $LASTEXITCODE
    Write-HostLog "Node đã thoát với mã $exitCode; sẽ thử lại sau 3 giây."
  } catch {
    Write-HostLog "Không thể chạy Node: $($_.Exception.Message)"
  }
  Start-Sleep -Seconds 3
}
