# One Plodder queue job: runs orchestrator\src\cli.ts with the arguments in queue\jobs\<job>.args.json (a JSON
# array), runs a harness script when it holds { "script": "judge_fix", ... }, or loads a model when the file holds { "model": "<config path>" } ("" = the live coder), logs to
# queue\jobs\<job>.log and writes queue\jobs\<job>.result.json ({ exit, finished }) when it ends. Started by the
# dashboard as the scheduled task PlodderQueueJob (desktop session, outlives the dashboard), headless.
param([Parameter(Mandatory)][string]$Job)
$env:BROWSER = 'none'   # dev servers (vite open: true) must not open tabs on the desktop (plan 2026-12-10-browser-none)
$Harness = 'D:\Code\_harness'
$Jobs = Join-Path $Harness 'queue\jobs'
$Bun = 'C:\Users\USER\.local\bin\bun.cmd'
$log = Join-Path $Jobs "$Job.log"
$exit = 1
Set-Content (Join-Path $Jobs "$Job.pid") $PID
try {
    $spec = Get-Content (Join-Path $Jobs "$Job.args.json") -Raw | ConvertFrom-Json
    if ($spec -isnot [array] -and $null -ne $spec.model) {
        # Model load: the same script the tray and the operator use; it waits until the server reports healthy.
        # The live coder is llm-stack.json's defaultModel (operator 2026-12-08: Strata 192k is the default); a bench
        # config names the llama.cpp coder, whose id it shares.
        $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'D:\Code\_utils\start_llm_remote.ps1', '-Restart')
        if ($spec.model) { $a += @('-Model', 'qwen4-35b-a3b', '-ConfigPath', $spec.model) }
        Add-Content $log ("==== {0:yyyy-MM-dd HH:mm:ss} load model: {1}" -f (Get-Date), $(if ($spec.model) { $spec.model } else { 'live coder' }))
        & powershell.exe @a *>> $log
        $exit = $LASTEXITCODE
        Add-Content $log ("==== {0:yyyy-MM-dd HH:mm:ss} exit {1}" -f (Get-Date), $exit)
        @{ exit = $exit; finished = (Get-Date).ToString('o') } | ConvertTo-Json | Set-Content (Join-Path $Jobs "$Job.result.json") -Encoding UTF8
        return
    }
    if ($spec -isnot [array] -and $null -ne $spec.script) {
        # A harness script job (plan 2026-12-12-judge-fix-button): only the scripts named here; the script reads its
        # own arguments from <job>.args.json. Its output is appended as UTF-8 so the log reads cleanly in Plodder.
        if (@('judge_fix', 'chain') -notcontains $spec.script) { throw "unknown script '$($spec.script)'" }
        Add-Content $log ("==== {0:yyyy-MM-dd HH:mm:ss} {1}" -f (Get-Date), $spec.script)
        if ($spec.script -eq 'chain') {
            # A chain (plan 2026-12-12-agent-chains): chain.ts runs <project>\.harness\chains\<id>\chain.json; the queue reads the outcome from the chain's state.json.
            Set-Location $Harness
            cmd /c "`"$Bun`" run orchestrator\src\chain.ts `"$($spec.file)`" >> `"$log`" 2>&1"
        } else {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Harness "dashboard\$($spec.script).ps1") -Job $Job 2>&1 | ForEach-Object { "$_" } | Add-Content $log -Encoding UTF8
        }
        $exit = $LASTEXITCODE
        Add-Content $log ("==== {0:yyyy-MM-dd HH:mm:ss} exit {1}" -f (Get-Date), $exit)
        @{ exit = $exit; finished = (Get-Date).ToString('o') } | ConvertTo-Json | Set-Content (Join-Path $Jobs "$Job.result.json") -Encoding UTF8
        return
    }
    $argv = $spec
    $quoted = ($argv | ForEach-Object { '"' + ($_ -replace '"', '') + '"' }) -join ' '
    Set-Location $Harness
    Add-Content $log ("==== {0:yyyy-MM-dd HH:mm:ss} cli.ts {1}" -f (Get-Date), $quoted)
    cmd /c "`"$Bun`" run orchestrator\src\cli.ts $quoted >> `"$log`" 2>&1"
    $exit = $LASTEXITCODE
} catch {
    Add-Content $log "queue_job error: $($_.Exception.Message)"
}
Add-Content $log ("==== {0:yyyy-MM-dd HH:mm:ss} exit {1}" -f (Get-Date), $exit)
@{ exit = $exit; finished = (Get-Date).ToString('o') } | ConvertTo-Json | Set-Content (Join-Path $Jobs "$Job.result.json") -Encoding UTF8
