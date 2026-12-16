param(
  [ValidateSet('dev', 'release')]
  [string]$Mode = 'dev',
  [string]$OutDir = '',
  [switch]$SkipCss
)

$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$appDir = Join-Path $repoRoot 'app'
$targetDistDir = if ($OutDir) { $OutDir } else { Join-Path $appDir 'dist' }

function Assert-ExitZero([string]$StepName) {
  if ($LASTEXITCODE -ne 0) {
    throw "$StepName failed with exit code $LASTEXITCODE"
  }
}

# 1. Compile CSS first (fail fast before touching any binaries or staging!)
if (-not $SkipCss) {
  Write-Host "==> Building CSS bundles ($Mode)..."
  Push-Location $repoRoot
  try {
    pnpm run css:app
    Assert-ExitZero 'pnpm run css:app'
    pnpm run css:ext
    Assert-ExitZero 'pnpm run css:ext'
  } finally {
    Pop-Location
  }
}

# 2. Prepare an isolated per-run staging workspace (never touches app/tinyjs.json or app/dist/data!)
$stageId = [guid]::NewGuid().ToString('N').Substring(0, 12)
$stageRoot = Join-Path $env:TEMP "chromeband-stage-$stageId"
New-Item -ItemType Directory -Force -Path $stageRoot | Out-Null

try {
  Write-Host "==> Staging clean app sources in $stageRoot..."
  Copy-Item -Path (Join-Path $appDir 'src') -Destination (Join-Path $stageRoot 'src') -Recurse -Force
  if (Test-Path (Join-Path $appDir 'assets')) {
    Copy-Item -Path (Join-Path $appDir 'assets') -Destination (Join-Path $stageRoot 'assets') -Recurse -Force
  }
  if (Test-Path (Join-Path $appDir 'resources')) {
    Copy-Item -Path (Join-Path $appDir 'resources') -Destination (Join-Path $stageRoot 'resources') -Recurse -Force
  }
  # Ensure standalone transformers.min.js is copied from node_modules into staged resources/ai/
  $nmTransformers = Join-Path $repoRoot 'node_modules\@huggingface\transformers\dist\transformers.min.js'
  $stagedAiDir = Join-Path $stageRoot 'resources\ai'
  if (Test-Path $nmTransformers) {
    New-Item -ItemType Directory -Force -Path $stagedAiDir | Out-Null
    Copy-Item -Path $nmTransformers -Destination (Join-Path $stagedAiDir 'transformers.min.js') -Force
  }
  Copy-Item -Path (Join-Path $appDir 'tinyjs.json') -Destination (Join-Path $stageRoot 'tinyjs.json') -Force

  # Strictly verify zero user data entered staging
  $stagedData = Join-Path $stageRoot 'data'
  if (Test-Path $stagedData) {
    Remove-Item -Path $stagedData -Recurse -Force
  }

  # In release mode, disable DevTools ONLY inside the staged tinyjs.json copy
  if ($Mode -eq 'release') {
    $stagedCfgPath = Join-Path $stageRoot 'tinyjs.json'
    $cfgObj = Get-Content -Path $stagedCfgPath -Raw | ConvertFrom-Json
    $cfgObj.debug = $false
    $cfgObj | ConvertTo-Json -Depth 16 | Set-Content -Path $stagedCfgPath -Encoding utf8
  }

  # 3. Compile TinyJS executable inside isolated staging directory
  Write-Host "==> Running tinyjs build ($Mode) in isolated staging..."
  Push-Location $stageRoot
  try {
    tinyjs build
    Assert-ExitZero 'tinyjs build'
  } finally {
    Pop-Location
  }

  $stagedDist = Join-Path $stageRoot 'dist'
  $stagedExe = Join-Path $stagedDist 'chrome-band.exe'
  if (-not (Test-Path $stagedExe)) {
    throw "Expected compiled binary not found at $stagedExe"
  }
  if (Test-Path (Join-Path $stagedDist 'data')) {
    Remove-Item -Path (Join-Path $stagedDist 'data') -Recurse -Force
  }

  # 4. Publish verified artifacts without touching existing portable data directory!
  New-Item -ItemType Directory -Force -Path $targetDistDir | Out-Null

  # Copy executable via temp-then-replace in target dir so a failed copy leaves prior exe intact
  $targetExe = Join-Path $targetDistDir 'chrome-band.exe'
  $pendingExe = Join-Path $targetDistDir "chrome-band.exe.new-$stageId"
  try {
    Copy-Item -Path $stagedExe -Destination $pendingExe -Force
    Move-Item -Path $pendingExe -Destination $targetExe -Force
  } catch {
    if (Test-Path $pendingExe) { Remove-Item -Path $pendingExe -Force -ErrorAction SilentlyContinue }
    throw "Failed to publish chrome-band.exe (is Chrome-Band currently running in System Tray?): $_"
  }

  # Sync resources/ beside exe (never touching $targetDistDir/data)
  $stagedRes = Join-Path $stagedDist 'resources'
  if (Test-Path $stagedRes) {
    $targetRes = Join-Path $targetDistDir 'resources'
    $nextRes = Join-Path $targetDistDir "resources.new-$stageId"
    $oldRes = Join-Path $targetDistDir "resources.old-$stageId"
    Copy-Item -Path $stagedRes -Destination $nextRes -Recurse -Force
    if (Test-Path $targetRes) {
      Move-Item -Path $targetRes -Destination $oldRes -Force
    }
    try {
      Move-Item -Path $nextRes -Destination $targetRes -Force
      if (Test-Path $oldRes) {
        Remove-Item -Path $oldRes -Recurse -Force -ErrorAction SilentlyContinue
      }
    } catch {
      if (-not (Test-Path $targetRes) -and (Test-Path $oldRes)) {
        Move-Item -Path $oldRes -Destination $targetRes -Force -ErrorAction SilentlyContinue
      }
      if (Test-Path $nextRes) {
        Remove-Item -Path $nextRes -Recurse -Force -ErrorAction SilentlyContinue
      }
      throw
    }
  }

  # Sync portable Chrome extension/ folder beside chrome-band.exe so "Open Extension Folder" works out of the box
  $repoExt = Join-Path $repoRoot 'extension'
  if (Test-Path $repoExt) {
    $targetExt = Join-Path $targetDistDir 'extension'
    $nextExt = Join-Path $targetDistDir "extension.new-$stageId"
    $oldExt = Join-Path $targetDistDir "extension.old-$stageId"
    Copy-Item -Path $repoExt -Destination $nextExt -Recurse -Force
    if (Test-Path $targetExt) {
      Move-Item -Path $targetExt -Destination $oldExt -Force
    }
    try {
      Move-Item -Path $nextExt -Destination $targetExt -Force
      if (Test-Path $oldExt) {
        Remove-Item -Path $oldExt -Recurse -Force -ErrorAction SilentlyContinue
      }
    } catch {
      if (-not (Test-Path $targetExt) -and (Test-Path $oldExt)) {
        Move-Item -Path $oldExt -Destination $targetExt -Force -ErrorAction SilentlyContinue
      }
      if (Test-Path $nextExt) {
        Remove-Item -Path $nextExt -Recurse -Force -ErrorAction SilentlyContinue
      }
      throw
    }
  }

  Write-Host "==> Published verified $Mode build to $targetDistDir (portable data untouched)."
} finally {
  if (Test-Path $stageRoot) {
    Remove-Item -Path $stageRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
