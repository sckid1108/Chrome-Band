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
  $stagedLauncher = Join-Path $stagedDist 'launcher.exe'
  $stagedRes = Join-Path $stagedDist 'resources'
  $repoExt = Join-Path $repoRoot 'extension'

  # M06 (Review v3): Complete declared runtime manifest for AI resources & extension files.
  # Only declared extension runtime files are copied (stray/ignored archives like Chrome-Band.zip never enter dist!).
  $requiredResourceFiles = @(
    'ai\transformers.min.js',
    'ai\ort\ort-wasm-simd-threaded.asyncify.mjs',
    'ai\ort\ort-wasm-simd-threaded.asyncify.wasm',
    'ai\models\Xenova\bge-small-en-v1.5\config.json',
    'ai\models\Xenova\bge-small-en-v1.5\special_tokens_map.json',
    'ai\models\Xenova\bge-small-en-v1.5\tokenizer_config.json',
    'ai\models\Xenova\bge-small-en-v1.5\tokenizer.json',
    'ai\models\Xenova\bge-small-en-v1.5\onnx\model_quantized.onnx',
    'ai\models\Xenova\flan-t5-small\config.json',
    'ai\models\Xenova\flan-t5-small\generation_config.json',
    'ai\models\Xenova\flan-t5-small\special_tokens_map.json',
    'ai\models\Xenova\flan-t5-small\spiece.model',
    'ai\models\Xenova\flan-t5-small\tokenizer_config.json',
    'ai\models\Xenova\flan-t5-small\tokenizer.json',
    'ai\models\Xenova\flan-t5-small\onnx\encoder_model_quantized.onnx',
    'ai\models\Xenova\flan-t5-small\onnx\decoder_model_merged_quantized.onnx'
  )

  $declaredExtensionFiles = @(
    'manifest.json',
    'background.js',
    'popup.html',
    'popup.js',
    'popup.css',
    'offscreen.html',
    'offscreen.js',
    'summarizer.js',
    'icons\icon16.png',
    'icons\icon32.png',
    'icons\icon48.png',
    'icons\icon128.png',
    'icons\logo.png'
  )

  if (-not (Test-Path $stagedExe)) {
    throw "Staged build verification failed: missing chrome-band.exe at $stagedExe"
  }
  if ((Get-Item $stagedExe).Length -lt 1048576) {
    throw "Staged build verification failed: chrome-band.exe is unexpectedly small ($((Get-Item $stagedExe).Length) bytes)"
  }
  if (-not (Test-Path $stagedLauncher) -or (Get-Item $stagedLauncher).Length -lt 262144) {
    throw "Staged build verification failed: missing or unexpectedly small launcher.exe at $stagedLauncher (required for TinyJS self-contained portable mode)"
  }
  foreach ($rel in $requiredResourceFiles) {
    $full = Join-Path $stagedRes $rel
    if (-not (Test-Path $full) -or (Get-Item $full).Length -le 0) {
      throw "Staged build verification failed: missing or empty required resource $rel"
    }
  }
  foreach ($rel in $declaredExtensionFiles) {
    $full = Join-Path $repoExt $rel
    if (-not (Test-Path $full) -or (Get-Item $full).Length -le 0) {
      throw "Staged build verification failed: missing or empty declared extension file $rel"
    }
  }
  if (Test-Path (Join-Path $stagedDist 'data')) {
    Remove-Item -Path (Join-Path $stagedDist 'data') -Recurse -Force
  }

  # 4. Acquire exclusive publication lock & perform journaled multi-artifact swap (never touching $targetDistDir/data)
  New-Item -ItemType Directory -Force -Path $targetDistDir | Out-Null
  $lockPath = Join-Path $targetDistDir '.build.lock'
  $journalPath = Join-Path $targetDistDir '.swap-journal.json'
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

  $targetLauncher = Join-Path $targetDistDir 'launcher.exe'
  $pendingLauncher = Join-Path $targetDistDir "launcher.exe.new-$stageId"
  $oldLauncher = Join-Path $targetDistDir "launcher.exe.old-$stageId"

  $targetRes = Join-Path $targetDistDir 'resources'
  $pendingRes = Join-Path $targetDistDir "resources.new-$stageId"
  $oldRes = Join-Path $targetDistDir "resources.old-$stageId"

  $targetExt = Join-Path $targetDistDir 'extension'
  $pendingExt = Join-Path $targetDistDir "extension.new-$stageId"
  $oldExt = Join-Path $targetDistDir "extension.old-$stageId"

  $priorExeHash = if (Test-Path $targetExe) { (Get-FileHash -Path $targetExe -Algorithm SHA256).Hash } else { '' }
  $priorLauncherHash = if (Test-Path $targetLauncher) { (Get-FileHash -Path $targetLauncher -Algorithm SHA256).Hash } else { '' }
  $swapPlan = @(
    @{ Name = 'chrome-band.exe'; Target = $targetExe; Pending = $pendingExe; Backup = $oldExe; IsDir = $false; PriorSha256 = $priorExeHash },
    @{ Name = 'launcher.exe'; Target = $targetLauncher; Pending = $pendingLauncher; Backup = $oldLauncher; IsDir = $false; PriorSha256 = $priorLauncherHash },
    @{ Name = 'resources'; Target = $targetRes; Pending = $pendingRes; Backup = $oldRes; IsDir = $true; PriorSha256 = '' },
    @{ Name = 'extension'; Target = $targetExt; Pending = $pendingExt; Backup = $oldExt; IsDir = $true; PriorSha256 = '' }
  )

  try {
    # Phase A: Pre-stage all new artifacts into destination dir without modifying any live artifact
    Copy-Item -Path $stagedExe -Destination $pendingExe -Force
    Copy-Item -Path $stagedLauncher -Destination $pendingLauncher -Force
    Copy-Item -Path $stagedRes -Destination $pendingRes -Recurse -Force
    # Copy ONLY declared extension runtime files (never stray archives or .input.css!)
    New-Item -ItemType Directory -Force -Path $pendingExt | Out-Null
    foreach ($rel in $declaredExtensionFiles) {
      $srcFile = Join-Path $repoExt $rel
      $dstFile = Join-Path $pendingExt $rel
      $dstDir = Split-Path -Path $dstFile -Parent
      if (-not (Test-Path $dstDir)) { New-Item -ItemType Directory -Force -Path $dstDir | Out-Null }
      Copy-Item -Path $srcFile -Destination $dstFile -Force
    }

    # M05 (Review v3): Persist swap journal BEFORE the first rename so interrupted swaps have an explicit recovery record
    @{
      stageId = $stageId
      mode = $Mode
      status = 'swapping'
      startedAt = (Get-Date).ToString('o')
      artifacts = $swapPlan
    } | ConvertTo-Json -Depth 6 | Set-Content -Path $journalPath -Encoding utf8

    # Phase B: Transactional swap with verified, error-capturing rollback across exe + resources + extension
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
      $swapErr = "$_"
      $rollbackErrors = @()

      for ($i = $activated.Count - 1; $i -ge 0; $i--) {
        $item = $activated[$i]
        try {
          if (Test-Path $item.Target) {
            Remove-Item -Path $item.Target -Recurse:$item.IsDir -Force
          }
        } catch {
          $rollbackErrors += "Failed removing partial target $($item.Target): $_"
        }
      }
      for ($i = $movedToBackup.Count - 1; $i -ge 0; $i--) {
        $item = $movedToBackup[$i]
        try {
          if (Test-Path $item.Backup) {
            if (Test-Path $item.Target) {
              $rollbackErrors += "Target still present at $($item.Target); backup preserved at $($item.Backup)"
            } else {
              Move-Item -Path $item.Backup -Destination $item.Target -Force
            }
          }
        } catch {
          $rollbackErrors += "Failed restoring $($item.Backup) -> $($item.Target): $_"
        }
      }

      # Verify restored artifacts before claiming clean rollback!
      foreach ($item in $movedToBackup) {
        if (-not (Test-Path $item.Target)) {
          $rollbackErrors += "Post-rollback verification failed: $($item.Target) is missing (backup: $($item.Backup))"
        } elseif ($item.PriorSha256 -and (-not $item.IsDir)) {
          $restoredHash = (Get-FileHash -Path $item.Target -Algorithm SHA256).Hash
          if ($restoredHash -ne $item.PriorSha256) {
            $rollbackErrors += "Post-rollback SHA-256 mismatch on $($item.Target) (expected $($item.PriorSha256), got $restoredHash)"
          }
        }
      }

      if ($rollbackErrors.Count -eq 0) {
        if (Test-Path $journalPath) { Remove-Item -Path $journalPath -Force -ErrorAction SilentlyContinue }
        throw "Atomic publish failed and rollback verified cleanly (is Chrome-Band running in System Tray?): $swapErr"
      } else {
        @{
          stageId = $stageId
          mode = $Mode
          status = 'incomplete-rollback'
          failedAt = (Get-Date).ToString('o')
          swapError = $swapErr
          rollbackErrors = $rollbackErrors
          backups = ($movedToBackup | ForEach-Object { @{ name = $_.Name; target = $_.Target; backup = $_.Backup } })
        } | ConvertTo-Json -Depth 6 | Set-Content -Path $journalPath -Encoding utf8
        throw "INCOMPLETE ROLLBACK (journal saved at $journalPath). Swap error: $swapErr | Rollback errors: $($rollbackErrors -join '; ')"
      }
    }

    # Phase C: Clean up old backups & swap journal only after every artifact activated cleanly
    foreach ($item in $swapPlan) {
      if (Test-Path $item.Backup) {
        Remove-Item -Path $item.Backup -Recurse:$item.IsDir -Force -ErrorAction SilentlyContinue
      }
    }
    if (Test-Path $journalPath) {
      Remove-Item -Path $journalPath -Force -ErrorAction SilentlyContinue
    }

    # Ensure self-contained portable data/ directory exists beside chrome-band.exe (switches on TinyJS portable mode without ever touching existing user data!)
    $targetDataDir = Join-Path $targetDistDir 'data'
    if (-not (Test-Path $targetDataDir)) {
      New-Item -ItemType Directory -Force -Path $targetDataDir | Out-Null
    }
    $portableMarker = Join-Path $targetDataDir '.portable'
    if (-not (Test-Path $portableMarker)) {
      'Chrome-Band self-contained portable data directory (keeps SQLite, WebView2, store.json, cache & logs out of AppData).' | Set-Content -Path $portableMarker -Encoding ascii
    }

    Write-Host "==> Published verified $Mode build atomically to $targetDistDir (portable data untouched)."
  } finally {
    foreach ($p in @($pendingExe, $pendingLauncher, $pendingRes, $pendingExt)) {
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
