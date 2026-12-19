# One Plodder queue job: runs orchestrator\src\cli.ts with the arguments in queue\jobs\<job>.args.json (a JSON
# array), runs a chain when it holds { "script": "chain", "file": ... }, loads a model when the file holds { "model": "<stack.json model id>" } ("" = the live coder),
# or runs a model control from Plodder when it holds { "stack": "start" | "restart" | "stop", "model"?: id }; logs to
# queue\jobs\<job>.log and writes queue\jobs\<job>.result.json ({ exit, finished }) when it ends. Started by the
# dashboard as the scheduled task PlodderQueueJob (desktop session, outlives the dashboard), headless.
param([Parameter(Mandatory)][string]$Job)
$env:BROWSER = 'none'   # dev servers (vite open: true) must not open tabs on the desktop (plan 2026-12-10-browser-none)
. (Join-Path $PSScriptRoot '..\stack\Paths.ps1')
$Harness = Get-PlodderRoot
$Jobs = Join-Path (Get-PlodderData) 'queue\jobs'
$Bun = Join-Path $env:USERPROFILE '.local\bin\bun.cmd'
$StackScript = Join-Path $Harness 'stack\stack.ps1'
$log = Join-Path $Jobs "$Job.log"
$exit = 1
Set-Content (Join-Path $Jobs "$Job.pid") $PID
try {
    $spec = Get-Content (Join-Path $Jobs "$Job.args.json") -Raw | ConvertFrom-Json
    if ($spec -isnot [array] -and $spec.stack) {
        # Model controls from Plodder (plan 2026-12-19-plodder-model-controls): the tray's actions through the same
        # script (stack.ps1). "start" makes the model stack.json's defaultModel (the live coder, operator's choice) first.
        $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $StackScript)
        Add-Content $log ("==== {0:yyyy-MM-dd HH:mm:ss} stack {1} {2}" -f (Get-Date), $spec.stack, $spec.model)
        switch ([string]$spec.stack) {
            'start' {
                # The model becomes the default; a start that fails puts the old default back.
                . (Join-Path $PSScriptRoot 'stack_default.ps1')
                $a += @('-Action', 'Restart', '-Model', [string]$spec.model)
                $exit = Invoke-AsDefault (Join-Path $Harness 'stack.json') ([string]$spec.model) { & powershell.exe @a *>> $log; $LASTEXITCODE }
                Add-Content $log ("==== {0:yyyy-MM-dd HH:mm:ss} exit {1}; defaultModel now {2}" -f (Get-Date), $exit, (Get-Content (Join-Path $Harness 'stack.json') -Raw | ConvertFrom-Json).defaultModel)
                @{ exit = $exit; finished = (Get-Date).ToString('o') } | ConvertTo-Json | Set-Content (Join-Path $Jobs "$Job.result.json") -Encoding UTF8
                return
            }
            'restart' { $a += @('-Action', 'Restart') }
            'stop' { $a += @('-Action', 'Stop') }
            default { throw "unknown stack action '$($spec.stack)'" }
        }
        & powershell.exe @a *>> $log
        $exit = $LASTEXITCODE
        Add-Content $log ("==== {0:yyyy-MM-dd HH:mm:ss} exit {1}" -f (Get-Date), $exit)
        @{ exit = $exit; finished = (Get-Date).ToString('o') } | ConvertTo-Json | Set-Content (Join-Path $Jobs "$Job.result.json") -Encoding UTF8
        return
    }
    if ($spec -isnot [array] -and $null -ne $spec.model) {
        # Model load: the same script the tray and the operator use; it waits until the server reports healthy.
        # "" = the live coder (stack.json's defaultModel); otherwise a stack.json model id. Bench configs (a second
        # llm-stack.json) are gone with Strata only (plan 2026-12-19-plodder-takeover-plan, Task 6).
        if ([string]$spec.model -like '*.json') { throw "model '$($spec.model)' is a config file: bench configs are gone (Strata only); name a stack.json model id" }
        $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $StackScript, '-Action', 'Restart')
        if ($spec.model) { $a += @('-Model', [string]$spec.model) }
        Add-Content $log ("==== {0:yyyy-MM-dd HH:mm:ss} load model: {1}" -f (Get-Date), $(if ($spec.model) { $spec.model } else { 'live coder' }))
        & powershell.exe @a *>> $log
        $exit = $LASTEXITCODE
        Add-Content $log ("==== {0:yyyy-MM-dd HH:mm:ss} exit {1}" -f (Get-Date), $exit)
        @{ exit = $exit; finished = (Get-Date).ToString('o') } | ConvertTo-Json | Set-Content (Join-Path $Jobs "$Job.result.json") -Encoding UTF8
        return
    }
    if ($spec -isnot [array] -and $null -ne $spec.script) {
        # A harness script job: only the scripts named here (judge_fix left with the old task kinds, plan Task 8).
        if (@('chain') -notcontains $spec.script) { throw "unknown script '$($spec.script)'" }
        Add-Content $log ("==== {0:yyyy-MM-dd HH:mm:ss} {1}" -f (Get-Date), $spec.script)
        # A chain (plan 2026-12-12-agent-chains): chain.ts runs <project>\.harness\chains\<id>\chain.json; the queue reads the outcome from the chain's state.json.
        Set-Location $Harness
        cmd /c "`"$Bun`" run orchestrator\src\chain.ts `"$($spec.file)`" >> `"$log`" 2>&1"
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
