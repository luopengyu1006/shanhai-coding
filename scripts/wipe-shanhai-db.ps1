# 一键清理 shanhai desktop sqlite
# 用法：先关掉 pnpm dev 那个终端（Ctrl+C 两次），等 5 秒，
#      然后 PowerShell 跑：
#         powershell -ExecutionPolicy Bypass -File scripts/wipe-shanhai-db.ps1

$dir = Join-Path $env:APPDATA '@shanhai\desktop'
$db = Join-Path $dir 'shanhai.db'
$wal = Join-Path $dir 'shanhai.db-wal'
$shm = Join-Path $dir 'shanhai.db-shm'

Write-Host "[wipe] target dir: ${dir}"
if (-not (Test-Path $dir)) {
  Write-Host '[wipe] no app data dir, nothing to do'
  exit 0
}


# 1. 杀掉可能还活着的 electron / node 进程
$procs = Get-Process electron, node -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -match 'shanhai|electron' -or $_.MainWindowTitle -match 'shanhai|山海|烛龙' }
if ($procs) {
  Write-Host "[wipe] killing $($procs.Count) lingering shanhai processes..."
  $procs | ForEach-Object {
    try { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue } catch { }
  }
  Start-Sleep -Seconds 2
}

# 2. 删 db + wal + shm
$ok = $true
$paths = @($db, $wal, $shm)
foreach ($f in $paths) {
  if (Test-Path $f) {
    try {
      Remove-Item -Force $f -ErrorAction Stop
      Write-Host "[wipe] removed ${f}"
    } catch {
      Write-Host "[wipe] FAILED to remove ${f}: $($_.Exception.Message)"
      Write-Host '[wipe] file is still locked. Try again after killing electron or rebooting.'
      $ok = $false
    }
  } else {
    Write-Host "[wipe] ${f} not found, ok"
  }
}

if (-not $ok) { exit 1 }

Write-Host ''
Write-Host '[wipe] done. Run "pnpm dev" to restart and rebuild a clean db.'
