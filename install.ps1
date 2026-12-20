param(
  [switch]$Link,
  [switch]$Copy,
  [switch]$Uninstall,
  [string]$Workspace = ""
)

$ErrorActionPreference = "Stop"
$PluginName = "patchboard"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$TargetRoot = if ($Workspace) {
  Join-Path $Workspace ".agents\plugins"
} else {
  Join-Path $env:USERPROFILE ".gemini\config\plugins"
}
$TargetDir = Join-Path $TargetRoot $PluginName

if ($Uninstall) {
  if (Test-Path $TargetDir) {
    Remove-Item -Path $TargetDir -Recurse -Force
    Write-Host "Removed $TargetDir"
  } else {
    Write-Host "Not installed at $TargetDir"
  }
  exit 0
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "node (>=20) is required on PATH."
}
if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  throw "git is required on PATH."
}
if (-not (Test-Path (Join-Path $ScriptDir "ui\dist\index.html"))) {
  throw "ui\dist\index.html is missing. Run 'npm --prefix ui install; npm --prefix ui run build'."
}

New-Item -ItemType Directory -Path $TargetRoot -Force | Out-Null

if ($Link -and -not $Copy) {
  if (Test-Path $TargetDir) {
    Remove-Item -Path $TargetDir -Recurse -Force
  }
  New-Item -ItemType Junction -Path $TargetDir -Target $ScriptDir | Out-Null
  Write-Host "Linked Patchboard junction: $TargetDir -> $ScriptDir"
  Write-Host "Note: If your Antigravity build skips NTFS junctions, re-run without -Link to copy files directly."
} else {
  if (Test-Path $TargetDir) {
    $existing = Get-Item -Path $TargetDir -Force
    if ($existing.LinkType) {
      Remove-Item -Path $TargetDir -Force
    }
  }
  New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
  foreach ($item in @("plugin.json", "mcp_config.json", "LICENSE", "assets", "server", "skills")) {
    Copy-Item -Path (Join-Path $ScriptDir $item) -Destination $TargetDir -Recurse -Force
  }
  $uiDist = Join-Path $TargetDir "ui\dist"
  New-Item -ItemType Directory -Path $uiDist -Force | Out-Null
  Copy-Item -Path (Join-Path $ScriptDir "ui\dist\index.html") -Destination (Join-Path $uiDist "index.html") -Force
  Write-Host "Copied Patchboard to $TargetDir"
}

Write-Host "Patchboard is ready. Open the Auxiliary Pane '+' menu or sidebar in Antigravity to launch Patchboard."
