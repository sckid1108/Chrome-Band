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
  $stagedRes = Join-Path $stagedDist 'resources'
  $repoExt = Join-Path $repoRoot 'extension'

  # M06: Verify complete staged artifact inventory BEFORE touching destination dist
  $requiredArtifacts = @(
    $stagedExe,
    (Join-Path $stagedRes 'ai\transformers.min.js'),
    (Join-Path $stagedRes 'ai\models\Xenova\bge-small-en-v1.5\onnx\model_quantized.onnx'),
    (Join-Path $stagedRes 'ai\models\Xenova\flan-t5-small\onnx\decoder_model_merged_quantized.onnx'),
    (Join-Path $repoExt 'manifest.json'),
    (Join-Path $repoExt 'background.js'),
    (Join-Path $repoExt 'popup.js')
  )
  foreach ($reqPath in $requiredArtifacts) {
    if (-not (Test-Path $reqPath)) {
      throw "Staged build verification failed: missing required artifact $reqPath"
    }
  }
  if ((Get-Item $stagedExe).Length -lt 1048576) {
    throw "Staged build verification failed: chrome-band.exe is unexpectedly small ($((Get-Item $stagedExe).Length) bytes)"
  }
  if (Test-Path (Join-Path $stagedDist 'data')) {
    Remove-Item -Path (Join-Path $stagedDist 'data') -Recurse -Force
  }

  # 4. Acquire exclusive publication lock & perform transactional multi-artifact swap (never touching $targetDistDir/data)
  New-Item -ItemType Directory -Force -Path $targetDistDir | Out-Null
  $lockPath = Join-Path $targetDistDir '.build.lock'
  $lockStream = $null
  try {
    $lockStream = [System.IO.File]::Open(
      $lockPath,
      [System.IO.FileMode]::OpenOrCreate,
      [System.IO.FileAccess]::ReadWrite,
      [System.IO.FileShare]::None
    )
  } catch {
    throw "Another build is currently publishing to $targetDistDir (could not acquire $lockPath): $_"
  }

  $targetExe = Join-Path $targetDistDir 'chrome-band.exe'
  $pendingExe = Join-Path $targetDistDir "chrome-band.exe.new-$stageId"
  $oldExe = Join-Path $targetDistDir "chrome-band.exe.old-$stageId"

  $targetRes = Join-Path $targetDistDir 'resources'
  $pendingRes = Join-Path $targetDistDir "resources.new-$stageId"
  $oldRes = Join-Path $targetDistDir "resources.old-$stageId"

  $targetExt = Join-Path $targetDistDir 'extension'
  $pendingExt = Join-Path $targetDistDir "extension.new-$stageId"
  $oldExt = Join-Path $targetDistDir "extension.old-$stageId"

  $swapPlan = @(
    @{ Name = 'chrome-band.exe'; Target = $targetExe; Pending = $pendingExe; Backup = $oldExe; IsDir = $false },
    @{ Name = 'resources'; Target = $targetRes; Pending = $pendingRes; Backup = $oldRes; IsDir = $true },
    @{ Name = 'extension'; Target = $targetExt; Pending = $pendingExt; Backup = $oldExt; IsDir = $true }
  )

  try {
    # Phase A: Pre-stage all new artifacts into destination dir without modifying any live artifact
    Copy-Item -Path $stagedExe -Destination $pendingExe -Force
    Copy-Item -Path $stagedRes -Destination $pendingRes -Recurse -Force
    Copy-Item -Path $repoExt -Destination $pendingExt -Recurse -Force

    # Phase B: Transactional swap with coordinated full rollback across exe + resources + extension
    $movedToBackup = @()
    $activated = @()
    try {
      foreach ($item in $swapPlan) {
        if (Test-Path $item.Target) {
          Move-Item -Path $item.Target -Destination $item.Backup -Force
          $movedToBackup += $item
        }
      }
      foreach ($item in $swapPlan) {
        Move-Item -Path $item.Pending -Destination $item.Target -Force
        $activated += $item
      }
    } catch {
      $swapErr = $_
      # Roll back any newly activated targets first
      for ($i = $activated.Count - 1; $i -ge 0; $i--) {
        $item = $activated[$i]
        if (Test-Path $item.Target) {
          Remove-Item -Path $item.Target -Recurse:$item.IsDir -Force -ErrorAction SilentlyContinue
        }
      }
      # Restore all backed-up previous targets
      for ($i = $movedToBackup.Count - 1; $i -ge 0; $i--) {
        $item = $movedToBackup[$i]
        if ((Test-Path $item.Backup) -and (-not (Test-Path $item.Target))) {
          Move-Item -Path $item.Backup -Destination $item.Target -Force -ErrorAction SilentlyContinue
        }
      }
      throw "Atomic publish failed and rolled back cleanly (is Chrome-Band currently running in System Tray?): $swapErr"
    }

    # Phase C: Clean up old backups only after every artifact activated cleanly
    foreach ($item in $swapPlan) {
      if (Test-Path $item.Backup) {
        Remove-Item -Path $item.Backup -Recurse:$item.IsDir -Force -ErrorAction SilentlyContinue
      }
    }

    Write-Host "==> Published verified $Mode build atomically to $targetDistDir (portable data untouched)."
  } finally {
    foreach ($p in @($pendingExe, $pendingRes, $pendingExt)) {
      if (Test-Path $p) {
        Remove-Item -Path $p -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
    if ($lockStream) {
      $lockStream.Dispose()
    }
    if (Test-Path $lockPath) {
      Remove-Item -Path $lockPath -Force -ErrorAction SilentlyContinue
    }
  }
} finally {
  if (Test-Path $stageRoot) {
    Remove-Item -Path $stageRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
