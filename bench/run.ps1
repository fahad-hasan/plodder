# bench/run.ps1: runs the bench on the PC against the model Strata is serving now (stack.ps1 -Action Status), which
# names the results; not necessarily stack.json's defaultModel.
# Plan 2026-12-19-plodder-takeover-plan, Task 8. The tray's Speed check runs it with -Suite speed.
#   run.ps1 -Label <name> [-Suite speed|full] [-DryRun]
# Raw results land in data\bench\runs\<label>-<time>\ as they are made (bench.py skips landed work on a rerun of the
# same folder); the summary is data\bench\<label>-<time>.json. The last line printed is "pp8k <n> tg_edit <n>"
# (tokens per second, mean of the reps). -DryRun prints the python command and runs nothing.
# Never run it while a queue job works: it competes with the job for the model.
param([Parameter(Mandatory)][string]$Label, [ValidateSet('speed', 'full')][string]$Suite = 'speed', [switch]$DryRun)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\stack\Paths.ps1')
if ($Label -notmatch '^[\w.-]+$') { throw "label '$Label': letters, digits, dot, dash and underscore only" }
$stack = Get-Content (Join-Path (Get-PlodderRoot) 'stack.json') -Raw -Encoding UTF8 | ConvertFrom-Json
# The stack.json entry whose name the status line shows as RUNNING, or $null.
function Get-ServedModel($stack, [string[]]$statusLines) {
    $line = @($statusLines | Where-Object { $_ -match '^Model\s+:\s+RUNNING\s+(.+?)\s+\(127\.0\.0\.1:\d+' }) | Select-Object -First 1
    if (-not $line) { return $null }
    $null = $line -match '^Model\s+:\s+RUNNING\s+(.+?)\s+\(127\.0\.0\.1:\d+'
    return @($stack.models | Where-Object { $_.name -eq $Matches[1] }) | Select-Object -First 1
}
$status = @(& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot '..\stack\stack.ps1') -Action Status *>&1 | ForEach-Object { "$_" })
$model = Get-ServedModel $stack $status
if (-not $model) { throw "no model is running (stack.ps1 -Action Status); start one first" }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$outDir = Join-Path (Get-PlodderData) 'bench'
$runDir = Join-Path $outDir "runs\$Label-$stamp"
$py = (Get-Command py -ErrorAction SilentlyContinue).Source
$pyArgs = @('-3', '-I', '-B')
if (-not $py) { $py = (Get-Command python -ErrorAction SilentlyContinue).Source; $pyArgs = @('-I', '-B') }
if (-not $py) { throw "Python not found (py or python on PATH)" }
$base = "http://127.0.0.1:$([int]$model.port)/v1"
$modes = if ($Suite -eq 'full') { @('speed', 'quality') } else { @('speed') }
$line = "$py $($pyArgs -join ' ') $(Join-Path $PSScriptRoot 'bench.py') <mode> --label $Label   (BENCH_BASE=$base, modes: $($modes -join ', '), results: $runDir)"
if ($DryRun) { $line; exit 0 }

New-Item -ItemType Directory -Force -Path $runDir | Out-Null
$env:BENCH_BASE = $base; $env:BENCH_RESULTS = $runDir; $env:UNSLOTH_KEY = 'none'   # Strata serves without a key, on 127.0.0.1 only
# -I keeps the user's site-packages and the current folder out; bench.py adds its own folder for tasks.py.
foreach ($m in $modes) {
    & $py @pyArgs (Join-Path $PSScriptRoot 'bench.py') $m --label $Label
    if ($LASTEXITCODE -ne 0) { throw "bench.py $m failed (exit $LASTEXITCODE); results so far in $runDir" }
}
$recs = @(Get-Content (Join-Path $runDir 'speed.jsonl') -ErrorAction SilentlyContinue | ForEach-Object { $_ | ConvertFrom-Json })
$mean = { param($t, $k) $v = @($recs | Where-Object { $_.test -eq $t -and -not $_.error -and $_.$k } | ForEach-Object { [double]$_.$k }); if ($v.Count) { [Math]::Round(($v | Measure-Object -Average).Average, 1) } else { $null } }
$sum = [ordered]@{
    label = $Label; model = $model.id; name = $model.name; suite = $Suite; finished = (Get-Date).ToString('o'); runDir = $runDir
    pp8k = & $mean 'pp8k' 'pp_tps'; pp24k = & $mean 'pp24k' 'pp_tps'; tg_code = & $mean 'tg_code' 'tg_tps'; tg_edit = & $mean 'tg_edit' 'tg_tps'
    errors = @($recs | Where-Object { $_.error }).Count
}
$file = Join-Path $outDir "$Label-$stamp.json"
[IO.File]::WriteAllText($file, ($sum | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))
"wrote $file"
"pp8k $($sum.pp8k) tg_edit $($sum.tg_edit)"
