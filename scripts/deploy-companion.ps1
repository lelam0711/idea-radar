[CmdletBinding()]
param(
  [string]$Target = "C:\Users\kakav\Desktop\idea-radar-bodong-companion"
)

$ErrorActionPreference = "Stop"
$ProjectRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$Source = [System.IO.Path]::GetFullPath((Join-Path $ProjectRoot "extension"))
$Target = [System.IO.Path]::GetFullPath($Target)

if (-not (Test-Path -LiteralPath (Join-Path $Source "manifest.json"))) {
  throw "Không tìm thấy manifest nguồn tại $Source"
}
if (-not (Test-Path -LiteralPath $Target)) {
  New-Item -ItemType Directory -Path $Target -Force | Out-Null
}

Copy-Item -Path (Join-Path $Source "*") -Destination $Target -Recurse -Force

$sourceManifest = Get-Content -LiteralPath (Join-Path $Source "manifest.json") -Raw | ConvertFrom-Json
$targetManifest = Get-Content -LiteralPath (Join-Path $Target "manifest.json") -Raw | ConvertFrom-Json
if ($sourceManifest.version -ne $targetManifest.version) {
  throw "Deploy extension không đồng nhất: nguồn v$($sourceManifest.version), đích v$($targetManifest.version)"
}

[pscustomobject]@{
  Target = $Target
  Version = $targetManifest.version
  RequiresChromeReload = $true
}
