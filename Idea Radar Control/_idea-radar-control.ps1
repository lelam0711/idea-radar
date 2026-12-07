[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("Start", "Stop", "Restart", "Open", "Status")]
  [string]$Action,
  [switch]$NoBrowser
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$RuntimeDirectory = Join-Path $ProjectRoot ".runtime"
$PidFile = Join-Path $RuntimeDirectory "idea-radar.pid"
$HostPidFile = Join-Path $RuntimeDirectory "idea-radar-host.pid"
$StdoutLog = Join-Path $RuntimeDirectory "idea-radar.stdout.log"
$StderrLog = Join-Path $RuntimeDirectory "idea-radar.stderr.log"
$ServerScript = Join-Path $ProjectRoot "src\api\server.js"
$HostScript = Join-Path $ProjectRoot "scripts\idea-radar-host.ps1"
$ExtensionDirectory = Join-Path $ProjectRoot "extension"
$ExtensionZip = Join-Path $ProjectRoot "public\idea-radar-bodong-companion.zip"
$HostTaskName = "Idea Radar Local Host"
$ToolUrl = "http://127.0.0.1:8787/"
$HealthUrl = "${ToolUrl}health"

function Write-Info([string]$Message) {
  Write-Host "[Idea Radar] $Message" -ForegroundColor Cyan
}

function Test-Health {
  try {
    $health = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2
    return $health.status -eq "ok"
  } catch {
    return $false
  }
}

function Publish-CompanionPackage {
  if (-not (Test-Path -LiteralPath $ExtensionDirectory)) {
    throw "Không tìm thấy mã nguồn Companion tại $ExtensionDirectory"
  }
  $sourceFiles = Get-ChildItem -LiteralPath $ExtensionDirectory -File
  if (-not $sourceFiles) { throw "Thư mục Companion đang trống." }

  New-Item -ItemType Directory -Force -Path $RuntimeDirectory | Out-Null
  $temporaryZip = Join-Path $RuntimeDirectory ("idea-radar-bodong-companion-{0}.zip" -f $PID)
  Remove-Item -LiteralPath $temporaryZip -Force -ErrorAction SilentlyContinue
  Compress-Archive -Path (Join-Path $ExtensionDirectory "*") -DestinationPath $temporaryZip -CompressionLevel Optimal
  Move-Item -LiteralPath $temporaryZip -Destination $ExtensionZip -Force
  Write-Info "Đã đồng bộ gói Companion theo manifest hiện tại."
}

function Sync-KnownUnpackedCompanion {
  if ($env:IDEA_RADAR_PORTABLE -eq "1") { return }
  # Keep the user's established unpacked-extension directory aligned with the
  # build served by Idea Radar. Chrome still requires one manual Reload after
  # files change, but it can no longer reload an accidentally stale folder.
  $desktop = [Environment]::GetFolderPath("Desktop")
  $installedDirectory = Join-Path $desktop "idea-radar-bodong-companion"
  $installedManifest = Join-Path $installedDirectory "manifest.json"
  if (-not (Test-Path -LiteralPath $installedManifest)) { return }
  try {
    $manifest = Get-Content -Raw -LiteralPath $installedManifest | ConvertFrom-Json
    if ($manifest.name -notin @("Idea Radar · Bodong Companion", "Idea Radar Companion")) { return }
  } catch { return }

  $sourceManifest = Get-Content -Raw -LiteralPath (Join-Path $ExtensionDirectory "manifest.json") | ConvertFrom-Json
  $requiresSync = $manifest.version -ne $sourceManifest.version
  if (-not $requiresSync) {
    foreach ($sourceFile in Get-ChildItem -LiteralPath $ExtensionDirectory -File) {
      $installedFile = Join-Path $installedDirectory $sourceFile.Name
      if (-not (Test-Path -LiteralPath $installedFile) -or
          (Get-FileHash -LiteralPath $sourceFile.FullName -Algorithm SHA256).Hash -ne
          (Get-FileHash -LiteralPath $installedFile -Algorithm SHA256).Hash) {
        $requiresSync = $true
        break
      }
    }
  }
  if (-not $requiresSync) { return }

  Copy-Item -Path (Join-Path $ExtensionDirectory "*") -Destination $installedDirectory -Force
  Write-Info "Đã cập nhật thư mục Companion đang dùng trên Desktop lên v$($sourceManifest.version); hãy bấm Reload extension một lần."
}

function Test-IdeaRadarProcess($Process) {
  if ($null -eq $Process -or $Process.Name -ne "node.exe") { return $false }
  $commandLine = ([string]$Process.CommandLine).Replace('\', '/')
  $expectedScript = $ServerScript.Replace('\', '/')
  return $commandLine.Contains($expectedScript) -or $commandLine.Contains("src/api/server.js")
}

function Get-SavedProcess {
  if (-not (Test-Path -LiteralPath $PidFile)) {
    return $null
  }

  $savedPid = [int](Get-Content -Raw -LiteralPath $PidFile)
  $process = Get-CimInstance Win32_Process -Filter "ProcessId = $savedPid" -ErrorAction SilentlyContinue
  if (-not (Test-IdeaRadarProcess $process)) {
    Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
    return $null
  }
  return $process
}

function Get-ListeningServerProcess {
  $connection = Get-NetTCPConnection -LocalAddress "127.0.0.1" -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if ($null -eq $connection) {
    return $null
  }

  $process = Get-CimInstance Win32_Process -Filter "ProcessId = $($connection.OwningProcess)" -ErrorAction SilentlyContinue
  if (Test-IdeaRadarProcess $process) {
    return $process
  }
  return $null
}

function Open-Tool {
  Start-Process $ToolUrl
  Write-Info "Đã mở $ToolUrl"
}

function Start-DetachedServer {
  $nodePath = (Get-Command node.exe -ErrorAction Stop).Source
  $commandLine = '"{0}" "{1}"' -f $nodePath, $ServerScript
  try {
    # Win32_Process creates the server outside the lifetime of the launcher shell.
    # This prevents Idea Radar from being killed when a hidden/temporary shell exits.
    $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
      CommandLine = $commandLine
      CurrentDirectory = $ProjectRoot
    }
    if ($created.ReturnValue -ne 0 -or -not $created.ProcessId) {
      throw "Win32_Process.Create returned $($created.ReturnValue)"
    }
    return Get-CimInstance Win32_Process -Filter "ProcessId = $($created.ProcessId)"
  } catch {
    Write-Info "Không thể tách tiến trình bằng Windows Process Manager; đang dùng phương án dự phòng."
    return Start-Process `
      -FilePath $nodePath `
      -ArgumentList $ServerScript `
      -WorkingDirectory $ProjectRoot `
      -WindowStyle Hidden `
      -RedirectStandardOutput $StdoutLog `
      -RedirectStandardError $StderrLog `
      -PassThru
  }
}

function Get-SavedHostProcess {
  if (-not (Test-Path -LiteralPath $HostPidFile)) { return $null }
  $savedPid = [int](Get-Content -Raw -LiteralPath $HostPidFile)
  $process = Get-CimInstance Win32_Process -Filter "ProcessId = $savedPid" -ErrorAction SilentlyContinue
  $commandLine = ([string]$process.CommandLine).Replace('\', '/')
  if ($null -eq $process -or $process.Name -ne "powershell.exe" -or -not $commandLine.Contains("scripts/idea-radar-host.ps1")) {
    Remove-Item -LiteralPath $HostPidFile -Force -ErrorAction SilentlyContinue
    return $null
  }
  return $process
}

function Start-HostSupervisor {
  $existing = Get-SavedHostProcess
  if ($existing) { return $existing }
  if (-not (Test-Path -LiteralPath $HostScript)) {
    throw "Không tìm thấy host giám sát tại $HostScript"
  }
  $arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -ProjectRoot "{1}"' -f $HostScript, $ProjectRoot
  $startParameters = @{
    FilePath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
    ArgumentList = $arguments
    WorkingDirectory = $ProjectRoot
    WindowStyle = "Hidden"
    PassThru = $true
  }
  $process = Start-Process @startParameters
  Set-Content -LiteralPath $HostPidFile -Value $process.Id -Encoding ascii
  return Get-CimInstance Win32_Process -Filter "ProcessId = $($process.Id)"
}

function Get-HostTask {
  return Get-ScheduledTask -TaskName $HostTaskName -ErrorAction SilentlyContinue
}

function Install-HostTask {
  if (Get-HostTask) { return }
  if (-not (Test-Path -LiteralPath $HostScript)) {
    throw "Không tìm thấy host giám sát tại $HostScript"
  }
  $arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -ProjectRoot "{1}"' -f $HostScript, $ProjectRoot
  $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arguments -WorkingDirectory $ProjectRoot
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew
  $principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $HostTaskName -Action $action -Settings $settings -Principal $principal | Out-Null
  Write-Info "Đã cài host giám sát cục bộ; server sẽ tự mở lại nếu bị ngắt."
}

function Start-Tool {
  # Always publish from the same source used by the server handshake before
  # reporting the tool as ready. This prevents a current UI from serving an
  # older unpacked extension ZIP.
  Publish-CompanionPackage
  Sync-KnownUnpackedCompanion
  if (Test-Health) {
    $process = Get-SavedProcess
    if ($null -eq $process) {
      $process = Get-ListeningServerProcess
      if ($null -ne $process) {
        Set-Content -LiteralPath $PidFile -Value $process.ProcessId -Encoding ascii
      }
    }
    Write-Info "Tool đang chạy sẵn$(if ($process) { " (PID $($process.ProcessId))" })."
    if (-not $NoBrowser) { Open-Tool }
    return
  }

  if (-not (Test-Path -LiteralPath $ServerScript)) {
    throw "Không tìm thấy server tại $ServerScript"
  }
  if ($null -eq (Get-Command node.exe -ErrorAction SilentlyContinue)) {
    throw "Chưa cài Node.js hoặc node.exe chưa có trong PATH."
  }

  New-Item -ItemType Directory -Force -Path $RuntimeDirectory | Out-Null
  $legacyTask = Get-HostTask
  if ($legacyTask) {
    if ($legacyTask.State -ne "Ready") {
      Stop-ScheduledTask -TaskName $HostTaskName -ErrorAction SilentlyContinue
    }
    Unregister-ScheduledTask -TaskName $HostTaskName -Confirm:$false -ErrorAction SilentlyContinue
  }
  $hostProcess = Start-HostSupervisor
  $hostProcessId = $hostProcess.ProcessId
  Write-Info "Host giám sát đã chạy độc lập (PID $hostProcessId); đang đợi server sẵn sàng…"

  $ready = $false
  for ($attempt = 0; $attempt -lt 30; $attempt++) {
    if (Test-Health) {
      $ready = $true
      break
    }
    if ($null -eq (Get-CimInstance Win32_Process -Filter "ProcessId = $hostProcessId" -ErrorAction SilentlyContinue)) {
      break
    }
    Start-Sleep -Milliseconds 500
  }

  if (-not $ready) {
    $errorTail = if (Test-Path -LiteralPath $StderrLog) {
      (Get-Content -LiteralPath $StderrLog -Tail 12) -join [Environment]::NewLine
    } else {
      "Không có log lỗi."
    }
    Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
    throw "Server chưa sẵn sàng sau tối đa 75 giây. Host giám sát vẫn sẽ tiếp tục thử lại.`n$errorTail"
  }

  $serverProcess = Get-ListeningServerProcess
  if ($serverProcess) {
    Set-Content -LiteralPath $PidFile -Value $serverProcess.ProcessId -Encoding ascii
    $processId = $serverProcess.ProcessId
  }
  Write-Info "Đã khởi động thành công (PID $processId) · có tự khôi phục."
  Write-Info "Log: $RuntimeDirectory"
  if (-not $NoBrowser) { Open-Tool }
}

function Stop-Tool {
  $hostTask = Get-HostTask
  if ($hostTask -and $hostTask.State -ne "Ready") {
    Stop-ScheduledTask -TaskName $HostTaskName -ErrorAction SilentlyContinue
  }
  if ($hostTask) {
    Unregister-ScheduledTask -TaskName $HostTaskName -Confirm:$false -ErrorAction SilentlyContinue
  }
  $hostProcess = Get-SavedHostProcess
  if ($hostProcess) {
    Stop-Process -Id $hostProcess.ProcessId -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $HostPidFile -Force -ErrorAction SilentlyContinue
  $process = Get-SavedProcess
  if ($null -eq $process) {
    $process = Get-ListeningServerProcess
  }

  if ($null -eq $process) {
    Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
    Write-Info "Tool hiện không chạy."
    return
  }

  Stop-Process -Id $process.ProcessId -Force
  Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue

  for ($attempt = 0; $attempt -lt 20; $attempt++) {
    if (-not (Test-Health)) { break }
    Start-Sleep -Milliseconds 200
  }
  Write-Info "Đã đóng tool (PID $($process.ProcessId))."
}

function Show-Status {
  $healthy = Test-Health
  $process = Get-SavedProcess
  if ($null -eq $process -and $healthy) {
    $process = Get-ListeningServerProcess
  }

  if ($healthy) {
    Write-Host ""
    Write-Host "TRẠNG THÁI: ĐANG CHẠY" -ForegroundColor Green
    Write-Host "Địa chỉ:    $ToolUrl"
    if ($process) { Write-Host "PID:        $($process.ProcessId)" }
    Write-Host "Log:        $RuntimeDirectory"
  } else {
    Write-Host ""
    Write-Host "TRẠNG THÁI: ĐÃ ĐÓNG" -ForegroundColor Yellow
    Write-Host "Bấm Start Idea Radar.cmd để khởi động."
  }
}

switch ($Action) {
  "Start" { Start-Tool }
  "Stop" { Stop-Tool }
  "Restart" {
    Stop-Tool
    Start-Tool
  }
  "Open" {
    if (-not (Test-Health)) {
      Start-Tool
    } else {
      Open-Tool
    }
  }
  "Status" { Show-Status }
}
