<#
.SYNOPSIS
  Codex Plugin Benchmark Program (runs G1..L1 serially per TaskBridge release; auto-matches frozen baseline).
  Saves into: benchmarks/general-benchmark/runs/codex/<gen>/
#>
param(
    [string]$Gen = '',
    [string]$RunDir = '',
    [string]$Model = '',
    [string]$Effort = '',
    [string[]]$Tasks = @(),
    [int]$Concurrency = 1,
    [string]$CodexCli = '',
    [string]$CodexHome = '',
    [switch]$SkipPreflight,
    [string]$CandidatePackage = '',
    [switch]$Pause,
    [string]$Resume = ''
)

$ErrorActionPreference = 'Stop'
if (-not $CodexHome) {
    if ($env:CODEX_HOME) { $CodexHome = $env:CODEX_HOME }
    elseif (Test-Path 'E:\Codex\Data\.codex') { $CodexHome = 'E:\Codex\Data\.codex' }
    else { $CodexHome = Join-Path $HOME '.codex' }
}
$CodexScripts = Split-Path -Parent $MyInvocation.MyCommand.Path
$BenchRoot = Resolve-Path (Join-Path $CodexScripts '..\..')
$CodexRunsRoot = Join-Path $BenchRoot 'runs\codex'
$BaselinesRoot = Join-Path $BenchRoot 'baselines\codex'
if ($Pause) {
    if (-not $RunDir) { throw '-Pause requires -RunDir for the active run.' }
    & python -u (Join-Path $CodexScripts 'run_state.py') ([System.IO.Path]::GetFullPath($RunDir))
    exit $LASTEXITCODE
}
if ($Resume -and (-not $RunDir -or -not $CandidatePackage)) { throw '-Resume requires the original -RunDir and -CandidatePackage.' }
if ($Resume -and $Tasks.Count -eq 0) { $Tasks = @($Resume) }
if ($Resume) { $SkipPreflight = $true }
if ($Concurrency -ne 1) { throw 'Benchmark cases must run serially.' }
New-Item -ItemType Directory -Force -Path $CodexRunsRoot | Out-Null

# Auto-read active model & effort from Codex config.toml when not overridden
$configPath = Join-Path $CodexHome 'config.toml'
if (Test-Path $configPath) {
    $cfgText = Get-Content $configPath -Raw -Encoding utf8
    if (-not $Model -and $cfgText -match '(?m)^model\s*=\s*"([^"]+)"') { $Model = $Matches[1] }
    if (-not $Effort -and $cfgText -match '(?m)^model_reasoning_effort\s*=\s*"([^"]+)"') { $Effort = $Matches[1] }
}
if (-not $Model) { $Model = 'gpt-6.2-sol' }
if (-not $Effort) { $Effort = 'xhigh' }

if (-not $CodexCli) {
    $detected = Get-ChildItem "$env:LOCALAPPDATA\OpenAI\Codex\bin\*\codex.exe" -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1 -ExpandProperty FullName
    if (-not $detected) {
        $cmd = Get-Command codex -ErrorAction SilentlyContinue
        if ($cmd) { $detected = $cmd.Source }
    }
    if (-not $detected) { throw "Could not auto-detect codex CLI; install Codex or pass -CodexCli explicitly." }
    $CodexCli = $detected
}

if ($RunDir) {
    $RunDir = [System.IO.Path]::GetFullPath($RunDir)
    if (-not $Gen) { $Gen = Split-Path -Leaf $RunDir }
} else {
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $rand = -join ((48..57 + 97..102) | Get-Random -Count 6 | ForEach-Object { [char]$_ })
    $candidateTag = ''
    if ($CandidatePackage) {
        $candLeaf = Split-Path -Leaf $CandidatePackage
        if ($candLeaf -match '(\d+\.\d+\.\d+(?:-[a-zA-Z0-9._-]+)?)(?=\.tgz$|\.tar\.gz$)') {
            $candidateTag = "v$($Matches[1])"
        }
    }
    if (-not $Gen) {
        $Gen = if ($candidateTag) { "$candidateTag-codex-$stamp-$rand" } else { "codex-plugin-$stamp-$rand" }
    } elseif ($Gen -notmatch '\d{8}-\d{6}') {
        if ($candidateTag -and $candidateTag -like "$Gen-*") {
            $Gen = "$candidateTag-codex-$stamp-$rand"
        } else {
            $Gen = "$Gen-codex-$stamp-$rand"
        }
    }
    $RunDir = Join-Path $CodexRunsRoot $Gen
}
New-Item -ItemType Directory -Force -Path $RunDir | Out-Null

# Inform user upfront whether a matching frozen baseline exists
$expectedSlug = ("$Model`__$Effort").ToLowerInvariant() -replace '[^a-z0-9._-]+', '_'
$baselineMetaPath = Join-Path $BaselinesRoot "$expectedSlug\baseline.json"
if (Test-Path $baselineMetaPath) {
    $bm = Get-Content $baselineMetaPath -Raw | ConvertFrom-Json
    Write-Output "[BASELINE] Matched frozen baseline '$expectedSlug' ($($bm.completedTasks.Count)/5 tasks)"
} else {
    Write-Output "[BASELINE] Notice: No frozen baseline found yet for '$expectedSlug'. Plugin run will still complete; run run-baseline.ps1 once for this model to enable savings comparison."
}

$env:CODEX_HOME = $CodexHome
$env:TB_BENCHMARK_CODEX_CLI = $CodexCli
$env:TB_BENCHMARK_MODEL = $Model
$env:TB_BENCHMARK_EFFORT = $Effort
$env:PYTHONUTF8 = '1'
$env:PYTHONUNBUFFERED = '1'

$LogPath = Join-Path $RunDir 'suite.log'
$PidPath = Join-Path $RunDir 'suite.pid'
Set-Content -Path $PidPath -Value $PID -Encoding ascii

Write-Output "[$(Get-Date -Format o)] Launching Codex PLUGIN benchmark ($Gen) model=$Model effort=$Effort serial(c=$Concurrency) in $RunDir" | Tee-Object -FilePath $LogPath -Append

if (-not $SkipPreflight) {
    $probeArgs = @('-u', (Join-Path $CodexScripts 'preflight-live.py'), '--run-dir', $RunDir, '--model', $Model, '--effort', $Effort)
    if ($CandidatePackage) { $probeArgs += @('--candidate', (Resolve-Path -LiteralPath $CandidatePackage).Path) }
    & python @probeArgs 2>&1 | Tee-Object -FilePath $LogPath -Append
    if ($LASTEXITCODE -ne 0) {
        Set-Content -Path (Join-Path $RunDir 'suite.exit.txt') -Value "$LASTEXITCODE" -Encoding ascii
        exit $LASTEXITCODE
    }
}

$suiteArgs = @(
    '-u', (Join-Path $CodexScripts 'run-suite.py'),
    '--run-dir', $RunDir,
    '--gen', $Gen,
    '--mode', 'plugin',
    '--model', $Model,
    '--effort', $Effort,
    '--concurrency', "$Concurrency"
)
if ($Tasks.Count -gt 0) {
    $suiteArgs += $Tasks
}
if ($CandidatePackage) {
    $suiteArgs += @('--candidate', (Resolve-Path -LiteralPath $CandidatePackage).Path)
}
if ($Resume) {
    $suiteArgs += @('--resume', $Resume)
}

$completed = $false
try {
    & python @suiteArgs 2>&1 | Tee-Object -FilePath $LogPath -Append
    $code = $LASTEXITCODE
    $completed = $true
} finally {
    if (-not $completed -and (Test-Path -LiteralPath (Join-Path $RunDir 'run.json'))) {
        & python -u (Join-Path $CodexScripts 'run_state.py') $RunDir
    }
}
Set-Content -Path (Join-Path $RunDir 'suite.exit.txt') -Value "$code" -Encoding ascii
Write-Output "[$(Get-Date -Format o)] Codex PLUGIN benchmark ($Gen) exited with code $code (RunDir=$RunDir)" | Tee-Object -FilePath $LogPath -Append
exit $code
