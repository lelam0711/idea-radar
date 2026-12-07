param(
  [Parameter(Mandatory = $true)][string]$SourceRoot,
  [Parameter(Mandatory = $true)][string]$Destination
)
$ErrorActionPreference = "Stop"
$SourceRoot = [System.IO.Path]::GetFullPath($SourceRoot)
$Destination = [System.IO.Path]::GetFullPath($Destination)
if (-not (Test-Path -LiteralPath (Join-Path $SourceRoot "PORTABLE-RELEASE.json"))) { throw "Not a validated portable release" }
if (Test-Path -LiteralPath $Destination) { throw "Destination ZIP already exists" }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($SourceRoot, $Destination, [System.IO.Compression.CompressionLevel]::Optimal, $true)
