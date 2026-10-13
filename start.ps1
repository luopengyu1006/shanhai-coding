# start.ps1 - one-shot launcher for shanhai-coding desktop
#
# Usage:
#   .\start.ps1                              # use ~/.shanhai/config.json (persistent key)
#   $env:OPENAI_API_KEY='sk-...'; .\start.ps1   # env key wins over config
#
# Flow:
#   1) toolchain check (pnpm / node)
#   2) pnpm install (idempotent)
#   3) rebuild better-sqlite3 to Electron ABI (idempotent; cache hit = skip)
#   4) API key sanity check (env / config / mock fallback)
#   5) start vite dev server on :5173 (background job)
#   6) wait for vite ready (poll 5173)
#   7) start electron (foreground; Ctrl+C to quit)
#   8) cleanup: kill vite + restore Node ABI for pnpm verify

$ErrorActionPreference = 'Stop'
$env:PAGER = 'more'
$env:TERM = 'dumb'
$env:FORCE_COLOR = '0'

$RootDir = $PSScriptRoot
Set-Location $RootDir

function Step($msg) { Write-Host "`n>> $msg" -ForegroundColor Cyan }
function Ok($msg) { Write-Host "   ok  $msg" -ForegroundColor Green }
function Warn($msg) { Write-Host "   !!  $msg" -ForegroundColor Yellow }
function Fail($msg) { Write-Host "   xx  $msg" -ForegroundColor Red; exit 1 }

# ---- 0. preflight: kill any leftover electron / vite from prior sessions ----
#   Avoids EBUSY when prior Electron didn't fully release .pnpm/better-sqlite3 shared .node
Step 'preflight: kill leftover electron / vite (avoid EBUSY)'
$leftover = Get-Process -Name electron,node -ErrorAction SilentlyContinue |
  Where-Object { $_.StartTime -gt (Get-Date).AddMinutes(-10) }
if ($leftover) {
  $leftover | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
  Ok "killed $($leftover.Count) leftover process(es)"
} else {
  Ok 'no leftover processes'
}

# ---- 1. toolchain ----
Step 'toolchain check (pnpm / node)'
$pnpm = (& pnpm --version 2>$null)
if ($LASTEXITCODE -ne 0) { Fail 'pnpm not found. Run: npm i -g pnpm@11.17.0' }
$node = (& node --version 2>$null)
if ($LASTEXITCODE -ne 0) { Fail 'node not found' }
Ok "pnpm $pnpm  node $node"

# ---- 1. install ----
Step 'pnpm install (idempotent)'
& pnpm install --prefer-offline 2>&1 | Select-String -Pattern 'ERR_|error ' | ForEach-Object { Warn $_.Line }
if ($LASTEXITCODE -ne 0) { Fail 'pnpm install failed' }
Ok 'deps ready'

# ---- 2. rebuild ABI ----
Step 'rebuild better-sqlite3 -> Electron ABI (idempotent; cache hits skip)'
$env:GYP_MSVS_VERSION = '2022'
& pnpm --filter @shanhai/desktop exec node ./scripts/rebuild-electron.cjs 2>&1 | ForEach-Object { $_ }
if ($LASTEXITCODE -ne 0) {
  Fail 'rebuild failed. Check VS Community 2022 + MSVC + Windows SDK installed.'
}
Ok 'ABI switched to Electron 130'

# ---- 3. API key sanity check ----
Step 'API key sanity check'
$envKey = $env:OPENAI_API_KEY
$configPath = Join-Path $env:USERPROFILE '.shanhai\config.json'
$configHasKey = $false
if (Test-Path $configPath) {
  try {
    $cfg = Get-Content $configPath -Raw | ConvertFrom-Json
    $active = $cfg.activeProfile
    $profile = $cfg.profiles.$active
    if ($profile -and $profile.apiKey -and $profile.apiKey.Length -gt 0) {
      $configHasKey = $true
    }
  } catch {}
}
if ($envKey -and $envKey.Length -gt 0) {
  Ok 'OPENAI_API_KEY set in env (overrides config)'
} elseif ($configHasKey) {
  Ok "API key persisted in $configPath"
} else {
  Warn 'No API key detected. Desktop LLM will fall back to mock.'
  Warn '  Set key (any of):'
  Warn '    A) $env:OPENAI_API_KEY = "sk-..."; .\start.ps1   (this shell only)'
  Warn '    B) pnpm exec shanhai config init                  (interactive wizard)'
  Warn '    C) pnpm exec shanhai config set provider.apiKey "sk-..."'
}

# ---- 4. choose renderer source: vite-dev (HMR) or file:// (prod build) ----
#   Why the option: vite-dev path needs preload.js to NOT crash on `node:fs`
#   (sandbox mode forbids node: builtins), and CSP must allow 'unsafe-inline'
#   for HMR. Both are dev-mode setup debt (M5-23 / M5-19 followup cards).
#   file:// path uses prebuilt apps/renderer/dist/index.html — no HMR, no dev
#   server, but renders the full UI today.
$rendererMode = $env:SHANHAI_RENDERER_MODE
if (-not $rendererMode) {
  # default: file:// (works today; vite-dev needs preload/CSP fix — see ADR-0075)
  $rendererMode = 'file'
}
$job = $null
if ($rendererMode -eq 'vite') {
  Step 'start vite dev server (:5173, background job)'
  $job = Start-Job -ScriptBlock {
    Set-Location $using:RootDir
    & pnpm --filter renderer dev 2>&1
  }
  Ok "vite job id = $($job.Id)"

  Step 'wait for vite :5173 ready'
  $ready = $false
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Seconds 1
    try {
      $client = New-Object System.Net.Sockets.TcpClient
      $iar = $client.BeginConnect('127.0.0.1', 5173, $null, $null)
      $ok = $iar.AsyncWaitHandle.WaitOne(500)
      if ($ok) {
        $client.EndConnect($iar)
        $client.Close()
        $ready = $true
        break
      }
      $client.Close()
    } catch {}
  }
  if (-not $ready) {
    Stop-Job $job -PassThru | Remove-Job -Force
    Fail 'vite did not become ready within 60s. Try: Get-Job | Receive-Job'
  }
  Ok 'vite 5173 listening'
} else {
  Step 'use prebuilt renderer (file://.../dist/index.html)'
  $indexPath = Join-Path $RootDir 'apps\renderer\dist\index.html'
  if (-not (Test-Path $indexPath)) {
    Fail "renderer dist not found at $indexPath. Run: pnpm --filter renderer build"
  }
  # Windows file:// URL needs forward slashes + triple slash
  $fileUrl = ([System.Uri]::new($indexPath)).AbsoluteUri
  $env:SHANHAI_RENDERER_URL = $fileUrl
  Ok "SHANHAI_RENDERER_URL = $env:SHANHAI_RENDERER_URL"
}

# ---- 5. start electron (foreground) ----
Step 'start Electron desktop (foreground; Ctrl+C to quit)'
try {
  & pnpm dev
} finally {
  if ($job) {
    Write-Host "`n>> cleanup: stop vite job" -ForegroundColor Cyan
    Stop-Job $job -ErrorAction SilentlyContinue | Remove-Job -Force -ErrorAction SilentlyContinue
  }
  Write-Host '>> cleanup: restore Node ABI (so pnpm verify still passes)' -ForegroundColor Cyan
  & pnpm --filter @shanhai/desktop exec node ./scripts/rebuild-electron.cjs restore-node-abi 2>&1 | Out-Null
}
