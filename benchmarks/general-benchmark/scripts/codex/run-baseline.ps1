<#
.SYNOPSIS
  Codex Baseline Program (runs ONCE per model + reasoning effort; skips already completed tasks).
  Saves permanently into: benchmarks/general-benchmark/baselines/codex/<model>__<effort>/
#>
param(
    [string]$Model = '',
    [string]$Effort = '',
    [string[]]$Tasks = @(),
    [int]$Concurrency = 1,
    [string]$CodexCli = '',
    [string]$CodexHome = '',
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
if (-not $CodexHome) {
    if ($env:CODEX_HOME) { $CodexHome = $env:CODEX_HOME }
    elseif (Test-Path 'E:\Codex\Data\.codex') { $CodexHome = 'E:\Codex\Data\.codex' }
    else { $CodexHome = Join-Path $HOME '.codex' }
}
$CodexScripts = Split-Path -Parent $MyInvocation.MyCommand.Path
$BenchRoot = Resolve-Path (Join-Path $CodexScripts '..\..')
$BaselinesRoot = Join-Path $BenchRoot 'baselines\codex'
New-Item -ItemType Directory -Force -Path $BaselinesRoot | Out-Null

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

$slug = ("$Model`__$Effort").ToLowerInvariant() -replace '[^a-z0-9._-]+', '_'
$RunDir = Join-Path $BaselinesRoot $slug
New-Item -ItemType Directory -Force -Path $RunDir | Out-Null

$allBaselineTasks = @('G3', 'S1', 'M1', 'M2', 'L1')
$requestedTasks = if ($Tasks.Count -gt 0) { $Tasks } else { $allBaselineTasks }

$pendingTasks = @()
foreach ($t in $requestedTasks) {
    $scoreFile = Join-Path $RunDir "$t.json"
    if (-not $Force -and (Test-Path $scoreFile)) {
        Write-Output "[SKIP] Baseline $slug already has $t.json (pass -Force to re-run)"
    } else {
        $pendingTasks += $t
    }
}

if ($pendingTasks.Count -eq 0) {
    Write-Output "[DONE] Frozen Codex baseline '$slug' is already complete at $RunDir. No re-run needed!"
    exit 0
}

$env:CODEX_HOME = $CodexHome
$env:TB_BENCHMARK_CODEX_CLI = $CodexCli
$env:TB_BENCHMARK_MODEL = $Model
$env:TB_BENCHMARK_EFFORT = $Effort
$env:PYTHONUTF8 = '1'
$env:PYTHONUNBUFFERED = '1'

$LogPath = Join-Path $RunDir 'baseline-suite.log'
$PidPath = Join-Path $RunDir 'suite.pid'
Set-Content -Path $PidPath -Value $PID -Encoding ascii

Write-Output "[$(Get-Date -Format o)] Launching Codex BASELINE ($slug) tasks=[$($pendingTasks -join ',')] serial(c=$Concurrency) in $RunDir" | Tee-Object -FilePath $LogPath -Append

$suiteArgs = @(
    '-u', (Join-Path $CodexScripts 'run-suite.py'),
    '--run-dir', $RunDir,
    '--gen', "baseline:$slug",
    '--slug', $slug,
    '--mode', 'baseline',
    '--model', $Model,
    '--effort', $Effort,
    '--concurrency', "$Concurrency"
) + $pendingTasks

& python @suiteArgs 2>&1 | Tee-Object -FilePath $LogPath -Append
$code = $LASTEXITCODE
Write-Output "[$(Get-Date -Format o)] Codex BASELINE ($slug) finished with exit code $code" | Tee-Object -FilePath $LogPath -Append
exit $code
