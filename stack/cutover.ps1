# cutover.ps1: moves the running stack from the old folders (D:\Code\_harness, D:\Code\_utils) to this repo clone,
# or back. Plan 2026-12-19-plodder-takeover-plan, Task 9. Run it with the queue idle and paused.
#   cutover.ps1 -To repo [-WhatIf]   copy the runtime data into data\ (newer files only), re-point the scheduled tasks
#                                    at the clone, apply OpenCode's agents from the clone, install the Plodder app,
#                                    disable the old tray, restart the services and the default model
#   cutover.ps1 -To old [-WhatIf]    the reverse, from the record saved at the first -To repo run
# Nothing is deleted: data is copied (robocopy /XO, never /MIR), the old tray task is disabled, not removed.
# -WhatIf prints every step and changes nothing.
param(
    [Parameter(Mandatory)][ValidateSet('repo', 'old')][string]$To,
    [switch]$WhatIf,
    [string]$OldHarness = 'D:\Code\_harness',
    [string]$OldUtils = 'D:\Code\_utils',
    [string]$Record
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Paths.ps1')
$Root = Get-PlodderRoot
$Data = Get-PlodderData
if (-not $Record) { $Record = Join-Path $Data 'cutover\record.json' }
$RecordDir = Split-Path $Record
$Tasks = @('HarnessDashboard', 'PlodderQueue', 'PlodderQueueJob', 'HarnessSerp', 'LocalLLMStack', 'LocalLLMDownload')
$Running = @('HarnessDashboard', 'PlodderQueue', 'HarnessSerp')   # restarted after a re-point
$OpencodeJson = Join-Path $env:USERPROFILE '.config\opencode\opencode.json'
$DesktopLink = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Plodder.lnk'
# Runtime data: old place -> data\ (a folder or one file).
$Copies = @(
    @('queue', 'queue'), @('state', 'state'), @('results', 'results'), @('servers', 'servers'), @('secrets', 'secrets'),
    @('.env', '.env'), @('dashboard\names.json', 'dashboard\names.json'), @('dashboard\cache', 'dashboard\cache'),
    @('dashboard\history.jsonl', 'dashboard\history.jsonl')
)

function Say([string]$s) { Write-Output $s }
# Each child script is a step: a non-zero exit is said at once and listed at the end, and the cutover then ends with
# exit 1 instead of saying it is done.
$script:problems = @()
function Invoke-Step([string]$what, [string]$file, [string[]]$more = @()) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $file @more
    if ($LASTEXITCODE -ne 0) { $script:problems += "$what (exit $LASTEXITCODE)"; Say "PROBLEM: $what exited $LASTEXITCODE" }
}
function Complete-Cutover([string]$done) {
    if ($script:problems) { Say "finished with problems: $($script:problems -join '; '). See the lines above; the model and services may not be as they should."; exit 1 }
    Say $done; exit 0
}
function Get-Action([string]$name) {
    $t = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if (-not $t) { return $null }
    $a = $t.Actions | Select-Object -First 1
    return [ordered]@{ execute = [string]$a.Execute; arguments = [string]$a.Arguments; workdir = [string]$a.WorkingDirectory }
}
function Show-Action($a) { if ($a) { "$($a.execute) $($a.arguments)$(if ($a.workdir) { " (in $($a.workdir))" })" } else { '(no such task)' } }
# The clone's version of an old action: the same command with the old folders swapped for the clone's.
function Convert-ToRepo([string]$s) {
    if (-not $s) { return $s }
    # One pass, so a clone that sits inside an old folder is not rewritten twice.
    $map = [ordered]@{ "$OldUtils\start_llm_remote.ps1" = "$Root\stack\stack.ps1"; "$OldUtils\download_model.ps1" = "$Root\stack\download_model.ps1"; $OldUtils = "$Root\stack"; $OldHarness = $Root }
    $re = ($map.Keys | ForEach-Object { [regex]::Escape($_) }) -join '|'
    return [regex]::Replace($s, $re, [Text.RegularExpressions.MatchEvaluator] { param($m) foreach ($k in $map.Keys) { if ($k -ieq $m.Value) { return $map[$k] } }; $m.Value }, 'IgnoreCase')
}
function Set-Action([string]$name, $a) {
    $na = if ($a.workdir) { New-ScheduledTaskAction -Execute $a.execute -Argument $a.arguments -WorkingDirectory $a.workdir } else { New-ScheduledTaskAction -Execute $a.execute -Argument $a.arguments }
    Set-ScheduledTask -TaskName $name -Action $na | Out-Null
}
function Copy-Data([string]$from, [string]$to) {
    if (-not (Test-Path -LiteralPath $from)) { return }
    if (Test-Path -LiteralPath $from -PathType Container) { & robocopy.exe $from $to /E /XO /R:1 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null }
    else { & robocopy.exe (Split-Path $from) (Split-Path $to) (Split-Path $from -Leaf) /XO /R:1 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null }
    if ($LASTEXITCODE -ge 8) { throw "robocopy $from -> $to failed ($LASTEXITCODE)" }
}
# Runs a command in the desktop session (never as an SSH child: OpenCode and the tray must outlive this shell).
function Invoke-Desktop([string]$name, [string]$command, [int]$waitSec = 120) {
    $u = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    Register-ScheduledTask -TaskName $name -Force -Action (New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless cmd.exe /c $command") `
        -Principal (New-ScheduledTaskPrincipal -UserId $u -LogonType Interactive -RunLevel Limited) | Out-Null
    Start-ScheduledTask $name
    $d = (Get-Date).AddSeconds($waitSec); do { Start-Sleep 3 } while ((Get-ScheduledTask $name).State -eq 'Running' -and (Get-Date) -lt $d)
    Unregister-ScheduledTask $name -Confirm:$false
}
# Stopping a task ends only its top process; the servers under it (bun, node) keep their ports, so a restarted task
# could not bind and the old code kept serving (cutover 2026-12-19). End every process running from the services'
# folders, old and new, then start the tasks.
function Restart-Services {
    $dirs = @("$OldHarness\dashboard", "$OldHarness\serp", "$Root\dashboard", "$Root\serp") | ForEach-Object { [regex]::Escape($_) }
    foreach ($n in $Running) { if (Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue } }
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine -match ($dirs -join '|') -and $_.CommandLine -notmatch 'queue_job\.ps1|cutover\.ps1' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }   # every match is ended, so no tree kill (a child gone with its parent made taskkill fail)
    Start-Sleep 2
    foreach ($n in $Running) { if (Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue) { Start-ScheduledTask -TaskName $n } }
}
function Stop-OldTray {
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq 'powershell.exe' -and $_.CommandLine -match 'llm_tray\.ps1' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}
$ps = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File'

if ($To -eq 'repo') {
    $saved = Test-Path $Record
    Say "record: $Record $(if ($saved) { '(kept: saved at an earlier run)' } else { '(saved now: the old task actions, opencode.json, the desktop shortcut)' })"
    $now = [ordered]@{}; foreach ($n in $Tasks) { $now[$n] = Get-Action $n }
    $old = if ($saved) { (Get-Content $Record -Raw | ConvertFrom-Json).tasks } else { $now }
    foreach ($n in $Tasks) {
        $o = if ($old.$n) { $old.$n } else { $now[$n] }
        $new = if ($o) { [ordered]@{ execute = $o.execute; arguments = (Convert-ToRepo $o.arguments); workdir = (Convert-ToRepo $o.workdir) } } else { $null }
        Say "task $n : $(Show-Action $now[$n])  ->  $(Show-Action $new)"
    }
    foreach ($c in $Copies) { Say "copy $(Join-Path $OldHarness $c[0]) -> $(Join-Path $Data $c[1]) (newer files only)" }
    Say "apply-config: $ps $Root\opencode\apply-config.ps1 ; $ps $Root\opencode\apply-cloud.ps1"
    Say "install: $ps $Root\stack\install.ps1"
    Say "disable: task LocalLLMTray (kept, not deleted); stop the old tray"
    Say "restart: $($Running -join ', '); then $ps $Root\stack\stack.ps1 -Action Restart; then OpenCode (desktop task)"
    if ($WhatIf) { exit 0 }

    if (-not $saved) {
        New-Item -ItemType Directory -Force -Path $RecordDir | Out-Null
        if (Test-Path $OpencodeJson) { Copy-Item $OpencodeJson (Join-Path $RecordDir 'opencode.json') }
        if (Test-Path $DesktopLink) { Copy-Item $DesktopLink (Join-Path $RecordDir 'desktop-Plodder.lnk') }
        [IO.File]::WriteAllText($Record, ([ordered]@{ saved = (Get-Date).ToString('o'); oldHarness = $OldHarness; oldUtils = $OldUtils; tasks = $now } | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))
        $old = (Get-Content $Record -Raw | ConvertFrom-Json).tasks
    }
    foreach ($c in $Copies) { Copy-Data (Join-Path $OldHarness $c[0]) (Join-Path $Data $c[1]) }
    foreach ($n in $Tasks) { if ($old.$n -and (Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue)) { Set-Action $n ([ordered]@{ execute = $old.$n.execute; arguments = (Convert-ToRepo $old.$n.arguments); workdir = (Convert-ToRepo $old.$n.workdir) }) } }
    Invoke-Step 'apply-config' "$Root\opencode\apply-config.ps1"
    Invoke-Step 'apply-cloud' "$Root\opencode\apply-cloud.ps1"
    if (Get-ScheduledTask -TaskName LocalLLMTray -ErrorAction SilentlyContinue) { Disable-ScheduledTask -TaskName LocalLLMTray | Out-Null }
    Stop-OldTray
    Invoke-Step 'install the tray app' "$Root\stack\install.ps1"
    Restart-Services
    Invoke-Step 'restart the model' "$Root\stack\stack.ps1" @('-Action', 'Restart')
    Invoke-Desktop 'PlodderCutoverOc' 'opencode service restart' 60
    Complete-Cutover 'cutover to the repo done'
}

# -To old: the saved actions back, the old tray back, the old opencode.json back.
if (-not (Test-Path $Record)) { throw "No record at ${Record}: -To repo has not run, so there is nothing to go back to" }
$rec = Get-Content $Record -Raw | ConvertFrom-Json
Say "record: $Record (saved $($rec.saved))"
foreach ($n in $Tasks) { Say "task $n : $(Show-Action (Get-Action $n))  ->  $(Show-Action $rec.tasks.$n)" }
foreach ($c in $Copies) { Say "copy $(Join-Path $Data $c[1]) -> $(Join-Path $OldHarness $c[0]) (newer files only)" }
Say "opencode.json: $(Join-Path $RecordDir 'opencode.json') -> $OpencodeJson (the current one kept beside it)"
Say "uninstall: $ps $Root\stack\install.ps1 -Uninstall; desktop shortcut back from $(Join-Path $RecordDir 'desktop-Plodder.lnk')"
Say "enable: task LocalLLMTray, started"
Say "restart: $($Running -join ', '); then the old switch script with -Restart; then OpenCode (desktop task)"
if ($WhatIf) { exit 0 }

foreach ($c in $Copies) { Copy-Data (Join-Path $Data $c[1]) (Join-Path $OldHarness $c[0]) }
foreach ($n in $Tasks) { if ($rec.tasks.$n -and (Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue)) { Set-Action $n $rec.tasks.$n } }
$keptOc = Join-Path $RecordDir 'opencode.json'
if (Test-Path $keptOc) { Copy-Item $OpencodeJson ("$OpencodeJson.repo-{0:yyyyMMdd-HHmmss}" -f (Get-Date)); Copy-Item $keptOc $OpencodeJson -Force }
Invoke-Step 'uninstall the tray app' "$Root\stack\install.ps1" @('-Uninstall')
$keptLink = Join-Path $RecordDir 'desktop-Plodder.lnk'
if (Test-Path $keptLink) { Copy-Item $keptLink $DesktopLink -Force }
if (Get-ScheduledTask -TaskName LocalLLMTray -ErrorAction SilentlyContinue) { Enable-ScheduledTask -TaskName LocalLLMTray | Out-Null; Start-ScheduledTask -TaskName LocalLLMTray }
Restart-Services
Invoke-Step 'restart the model with the old switch script' "$OldUtils\start_llm_remote.ps1" @('-Restart')
Invoke-Desktop 'PlodderCutoverOc' 'opencode service restart' 60
Complete-Cutover 'back on the old folders'
