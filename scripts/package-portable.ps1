param(
  [string]$DistDir = '',
  [string]$OutDir = ''
)

$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$sourceDist = if ($DistDir) { (Resolve-Path $DistDir).Path } else { Join-Path $repoRoot 'app\dist' }
$version = (Get-Content -Path (Join-Path $repoRoot 'app\tinyjs.json') -Raw | ConvertFrom-Json).version
$targetOut = if ($OutDir) { $OutDir } else { Join-Path $env:TEMP "chromeband-portable-v$version" }

foreach ($req in @('chrome-band.exe', 'launcher.exe', 'app-files\entry.js', 'resources', 'extension\manifest.json')) {
  $full = Join-Path $sourceDist $req
  if (-not (Test-Path $full)) {
    throw "Missing required portable build artifact ($req) in $sourceDist. Run 'pnpm run build:release' first."
  }
}

if (Test-Path $targetOut) {
  Remove-Item -Path $targetOut -Recurse -Force
}
$pkgDir = Join-Path $targetOut 'Chrome-Band'
New-Item -ItemType Directory -Force -Path (Join-Path $pkgDir 'data') | Out-Null
Set-Content -Path (Join-Path $pkgDir 'data\.portable') -Value 'Chrome-Band self-contained portable data marker' -Encoding ascii

Copy-Item -Path (Join-Path $sourceDist 'chrome-band.exe') -Destination $pkgDir -Force
Copy-Item -Path (Join-Path $sourceDist 'launcher.exe') -Destination $pkgDir -Force
Copy-Item -Path (Join-Path $sourceDist 'app-files') -Destination (Join-Path $pkgDir 'app-files') -Recurse -Force
Copy-Item -Path (Join-Path $sourceDist 'resources') -Destination (Join-Path $pkgDir 'resources') -Recurse -Force
Copy-Item -Path (Join-Path $sourceDist 'extension') -Destination (Join-Path $pkgDir 'extension') -Recurse -Force
Copy-Item -Path (Join-Path $repoRoot 'README.md'), (Join-Path $repoRoot 'CHANGELOG.md'), (Join-Path $repoRoot 'LICENSE') -Destination $pkgDir -Force
Copy-Item -Path (Join-Path $repoRoot 'docs\privacypolicy.html') -Destination (Join-Path $pkgDir 'privacypolicy.html') -Force

$leaks = Get-ChildItem -Path $pkgDir -Recurse -Force -Include '*.sqlite*', '*.token', '*.log'
if ($leaks) {
  throw "Refusing to package user data files: $($leaks.FullName -join ', ')"
}

$zipName = "Chrome-Band-v$version-windows-portable.zip"
$zipPath = Join-Path $targetOut $zipName
Compress-Archive -Path $pkgDir -DestinationPath $zipPath -CompressionLevel Optimal -Force
$sha = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToLower()
Set-Content -Path "$zipPath.sha256" -Value "$sha  $zipName" -NoNewline -Encoding ascii

Write-Host "==> Packaged verified TinyJS v0.86.0+ portable archive (includes app-files/, zero user data):"
Write-Host "    ZIP:    $zipPath ($((Get-Item $zipPath).Length) bytes)"
Write-Host "    SHA256: $sha"
