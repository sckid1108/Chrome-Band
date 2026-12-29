param(
  [ValidateSet('dev', 'release')]
  [string]$Mode = 'dev',
  [string]$OutDir = '',
  [switch]$SkipCss,
  [switch]$SkipTests,
  [switch]$SkipExtension,
  [string]$StageDistDir = ''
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

function Assert-PathWithinRoot([string]$CandidatePath, [string]$RootDir) {
  $fullRoot = [System.IO.Path]::GetFullPath($RootDir).TrimEnd('\', '/')
  $fullCand = [System.IO.Path]::GetFullPath($CandidatePath).TrimEnd('\', '/')
  if ($fullCand -ieq $fullRoot) { return }
  if (-not $fullCand.StartsWith("$fullRoot\", [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing unsafe path outside publication root ($fullRoot): $fullCand"
  }
}

# 0. Verify version consistency across package.json, app/tinyjs.json, and extension/manifest.json (L04)
if (-not $StageDistDir) {
  $pkgVer = (Get-Content -Path (Join-Path $repoRoot 'package.json') -Raw | ConvertFrom-Json).version
  $appVer = (Get-Content -Path (Join-Path $appDir 'tinyjs.json') -Raw | ConvertFrom-Json).version
  $extVer = (Get-Content -Path (Join-Path $repoRoot 'extension\manifest.json') -Raw | ConvertFrom-Json).version
  if ($pkgVer -ne $appVer) {
    throw "Version mismatch across desktop manifests: package.json=$pkgVer, app/tinyjs.json=$appVer"
  }
  if ([version]$pkgVer -lt [version]$extVer) {
    throw "Extension manifest version ($extVer) cannot exceed desktop version ($pkgVer)"
  }
  if ($Mode -eq 'release' -and (-not $SkipTests) -and $env:CHROME_BAND_SKIP_TESTS -ne '1') {
    Write-Host "==> Running regression test suite before release build (M13)..."
    Push-Location $repoRoot
    try {
      node scripts/test-review-fixes.mjs
      Assert-ExitZero 'node scripts/test-review-fixes.mjs'
    } finally {
      Pop-Location
    }
  }
}

# 1. Compile CSS first (fail fast before touching any binaries or staging!)
if (-not $SkipCss -and -not $StageDistDir) {
  Write-Host "==> Building CSS bundles ($Mode)..."
  Push-Location $repoRoot
  try {
    pnpm run css:app
    Assert-ExitZero 'pnpm run css:app'
    if (-not $SkipExtension) {
      pnpm run css:ext
      Assert-ExitZero 'pnpm run css:ext'
    }
  } finally {
    Pop-Location
  }
}

# 2. Prepare an isolated per-run staging workspace (never touches app/tinyjs.json or app/dist/data!)
$stageId = [guid]::NewGuid().ToString('N').Substring(0, 12)
$stageRoot = Join-Path $env:TEMP "chromeband-stage-$stageId"
New-Item -ItemType Directory -Force -Path $stageRoot | Out-Null

try {
  if ($StageDistDir) {
    $stagedDist = (Resolve-Path $StageDistDir).Path
  } else {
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
  }
  $stagedExe = Join-Path $stagedDist 'chrome-band.exe'
  $stagedLauncher = Join-Path $stagedDist 'launcher.exe'
  $stagedAppFiles = Join-Path $stagedDist 'app-files'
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
  $stagedEntryJs = Join-Path $stagedAppFiles 'entry.js'
  if (-not (Test-Path $stagedAppFiles -PathType Container) -or -not (Test-Path $stagedEntryJs -PathType Leaf) -or (Get-Item $stagedEntryJs).Length -le 0) {
    throw "Staged build verification failed: missing or incomplete app-files/entry.js at $stagedAppFiles (required by TinyJS v0.86.0+)"
  }
  foreach ($rel in $requiredResourceFiles) {
    $full = Join-Path $stagedRes $rel
    if (-not (Test-Path $full) -or (Get-Item $full).Length -le 0) {
      throw "Staged build verification failed: missing or empty required resource $rel"
    }
  }
  if (-not $SkipExtension) {
    foreach ($rel in $declaredExtensionFiles) {
      $full = Join-Path $repoExt $rel
      if (-not (Test-Path $full) -or (Get-Item $full).Length -le 0) {
        throw "Staged build verification failed: missing or empty declared extension file $rel"
      }
    }
  }
  if (Test-Path (Join-Path $stagedDist 'data')) {
    Remove-Item -Path (Join-Path $stagedDist 'data') -Recurse -Force
  }

  # 4. Acquire exclusive publication lock & perform journaled multi-artifact swap (never touching $targetDistDir/data)
  New-Item -ItemType Directory -Force -Path $targetDistDir | Out-Null
  $resolvedTargetRoot = [System.IO.Path]::GetFullPath($targetDistDir)
  $lockPath = Join-Path $resolvedTargetRoot '.build.lock'
  $journalPath = Join-Path $resolvedTargetRoot '.swap-journal.json'
  $lockStream = $null
  try {
    $lockStream = [System.IO.File]::Open(
      $lockPath,
      [System.IO.FileMode]::OpenOrCreate,
      [System.IO.FileAccess]::ReadWrite,
      [System.IO.FileShare]::None
    )
  } catch {
    throw "Another build is currently publishing to $resolvedTargetRoot (could not acquire $lockPath): $_"
  }

  $targetExe = Join-Path $resolvedTargetRoot 'chrome-band.exe'
  $pendingExe = Join-Path $resolvedTargetRoot "chrome-band.exe.new-$stageId"
  $oldExe = Join-Path $resolvedTargetRoot "chrome-band.exe.old-$stageId"

  $targetLauncher = Join-Path $resolvedTargetRoot 'launcher.exe'
  $pendingLauncher = Join-Path $resolvedTargetRoot "launcher.exe.new-$stageId"
  $oldLauncher = Join-Path $resolvedTargetRoot "launcher.exe.old-$stageId"

  $targetAppFiles = Join-Path $resolvedTargetRoot 'app-files'
  $pendingAppFiles = Join-Path $resolvedTargetRoot "app-files.new-$stageId"
  $oldAppFiles = Join-Path $resolvedTargetRoot "app-files.old-$stageId"

  $targetRes = Join-Path $resolvedTargetRoot 'resources'
  $pendingRes = Join-Path $resolvedTargetRoot "resources.new-$stageId"
  $oldRes = Join-Path $resolvedTargetRoot "resources.old-$stageId"

  $targetExt = Join-Path $resolvedTargetRoot 'extension'
  $pendingExt = Join-Path $resolvedTargetRoot "extension.new-$stageId"
  $oldExt = Join-Path $resolvedTargetRoot "extension.old-$stageId"

  $priorExeHash = if (Test-Path $targetExe) { (Get-FileHash -Path $targetExe -Algorithm SHA256).Hash } else { '' }
  $priorLauncherHash = if (Test-Path $targetLauncher) { (Get-FileHash -Path $targetLauncher -Algorithm SHA256).Hash } else { '' }
  $swapPlan = @(
    @{ Name = 'chrome-band.exe'; Target = $targetExe; Pending = $pendingExe; Backup = $oldExe; IsDir = $false; PriorSha256 = $priorExeHash },
    @{ Name = 'launcher.exe'; Target = $targetLauncher; Pending = $pendingLauncher; Backup = $oldLauncher; IsDir = $false; PriorSha256 = $priorLauncherHash },
    @{ Name = 'app-files'; Target = $targetAppFiles; Pending = $pendingAppFiles; Backup = $oldAppFiles; IsDir = $true; PriorSha256 = '' },
    @{ Name = 'resources'; Target = $targetRes; Pending = $pendingRes; Backup = $oldRes; IsDir = $true; PriorSha256 = '' }
  )
  if (-not $SkipExtension) {
    $swapPlan += @{ Name = 'extension'; Target = $targetExt; Pending = $pendingExt; Backup = $oldExt; IsDir = $true; PriorSha256 = '' }
  }

  try {
    # M02 (Review v4): Under the destination lock, refuse publication if an unresolved swap journal already exists!
    # Never silently overwrite an earlier recovery map.
    if (Test-Path $journalPath) {
      throw "Refusing publication: unresolved swap journal already exists at $journalPath. Inspect and resolve the prior recovery journal before publishing a new build."
    }

    # Validate every swap path stays strictly inside $resolvedTargetRoot before touching anything
    foreach ($item in $swapPlan) {
      Assert-PathWithinRoot -CandidatePath $item.Target -RootDir $resolvedTargetRoot
      Assert-PathWithinRoot -CandidatePath $item.Pending -RootDir $resolvedTargetRoot
      Assert-PathWithinRoot -CandidatePath $item.Backup -RootDir $resolvedTargetRoot
    }

    # M02 (Review v4): Prepare portable data/ directory & .portable marker BEFORE Phase B activation
    # (preserves any pre-existing user data; fails cleanly before swapping if marker creation is denied!)
    $targetDataDir = Join-Path $resolvedTargetRoot 'data'
    $portableMarker = Join-Path $targetDataDir '.portable'
    Assert-PathWithinRoot -CandidatePath $targetDataDir -RootDir $resolvedTargetRoot
    Assert-PathWithinRoot -CandidatePath $portableMarker -RootDir $resolvedTargetRoot
    if (-not (Test-Path $targetDataDir)) {
      New-Item -ItemType Directory -Force -Path $targetDataDir | Out-Null
    }
    if (-not (Test-Path $portableMarker -PathType Leaf)) {
      if (Test-Path $portableMarker -PathType Container) {
        throw "Portable marker path $portableMarker is a directory; refusing to activate build without valid .portable marker file."
      }
      'Chrome-Band self-contained portable data directory (keeps SQLite, WebView2, store.json, cache & logs out of AppData).' | Set-Content -Path $portableMarker -Encoding ascii
    }
    if (-not (Test-Path $portableMarker -PathType Leaf) -or (Get-Item $portableMarker).Length -le 0) {
      throw "Portable marker verification failed before activation: missing or empty $portableMarker"
    }

    # Phase A: Pre-stage all new artifacts into destination dir without modifying any live artifact
    Copy-Item -Path $stagedExe -Destination $pendingExe -Force
    Copy-Item -Path $stagedLauncher -Destination $pendingLauncher -Force
    Copy-Item -Path $stagedAppFiles -Destination $pendingAppFiles -Recurse -Force
    Copy-Item -Path $stagedRes -Destination $pendingRes -Recurse -Force
    if (-not $SkipExtension) {
      # Copy ONLY declared extension runtime files (never stray archives or .input.css!)
      New-Item -ItemType Directory -Force -Path $pendingExt | Out-Null
      foreach ($rel in $declaredExtensionFiles) {
        $srcFile = Join-Path $repoExt $rel
        $dstFile = Join-Path $pendingExt $rel
        $dstDir = Split-Path -Path $dstFile -Parent
        if (-not (Test-Path $dstDir)) { New-Item -ItemType Directory -Force -Path $dstDir | Out-Null }
        Copy-Item -Path $srcFile -Destination $dstFile -Force
      }
    }

    # M05 (Review v3) + M02 (Review v4): Persist swap journal BEFORE the first rename
    @{
      stageId = $stageId
      mode = $Mode
      destinationRoot = $resolvedTargetRoot
      status = 'swapping'
      startedAt = (Get-Date).ToString('o')
      artifacts = $swapPlan
    } | ConvertTo-Json -Depth 6 | Set-Content -Path $journalPath -Encoding utf8

    # Phase B: Transactional swap with verified postconditions & error-capturing rollback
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

      # M02 (Review v4): Verify ALL required postconditions (including .portable marker) BEFORE retiring backups or journal!
      foreach ($item in $swapPlan) {
        if (-not (Test-Path $item.Target)) {
          throw "Post-activation verification failed: missing $($item.Target)"
        }
      }
      if (-not (Test-Path $portableMarker -PathType Leaf) -or (Get-Item $portableMarker).Length -le 0) {
        throw "Post-activation verification failed: missing or empty portable marker $portableMarker"
      }
    } catch {
      $swapErr = "$_"
      $rollbackErrors = @()

      for ($i = $activated.Count - 1; $i -ge 0; $i--) {
        $item = $activated[$i]
        try {
          Assert-PathWithinRoot -CandidatePath $item.Target -RootDir $resolvedTargetRoot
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
          Assert-PathWithinRoot -CandidatePath $item.Backup -RootDir $resolvedTargetRoot
          Assert-PathWithinRoot -CandidatePath $item.Target -RootDir $resolvedTargetRoot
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
          destinationRoot = $resolvedTargetRoot
          status = 'incomplete-rollback'
          failedAt = (Get-Date).ToString('o')
          swapError = $swapErr
          rollbackErrors = $rollbackErrors
          backups = ($movedToBackup | ForEach-Object { @{ name = $_.Name; target = $_.Target; backup = $_.Backup } })
        } | ConvertTo-Json -Depth 6 | Set-Content -Path $journalPath -Encoding utf8
        throw "INCOMPLETE ROLLBACK (journal saved at $journalPath). Swap error: $swapErr | Rollback errors: $($rollbackErrors -join '; ')"
      }
    }

    # Phase C: Retire old backups & swap journal ONLY after every artifact and .portable postcondition verified cleanly
    foreach ($item in $swapPlan) {
      if (Test-Path $item.Backup) {
        Remove-Item -Path $item.Backup -Recurse:$item.IsDir -Force -ErrorAction SilentlyContinue
      }
    }
    if (Test-Path $journalPath) {
      Remove-Item -Path $journalPath -Force -ErrorAction SilentlyContinue
    }

    Write-Host "==> Published verified $Mode build atomically to $resolvedTargetRoot (portable data untouched)."
  } finally {
    foreach ($p in @($pendingExe, $pendingLauncher, $pendingAppFiles, $pendingRes, $pendingExt)) {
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
