# Run on the PC (SSH is elevated): powershell -File stack\test\trim.test.ps1
# stack\trim.ps1: emptying Windows' working sets before a model start (plan 2026-12-20-ram-trim-plan).
$ErrorActionPreference = 'Stop'
$fails = 0
function Check($name, $got, $want) { if ("$got" -eq "$want") { "OK   $name" } else { "FAIL $name : got '$got' want '$want'"; $script:fails++ } }
. (Join-Path $PSScriptRoot '..\trim.ps1')

# 1. Elevated: it empties the working sets itself and says how much RAM came back.
$line = Invoke-RamTrim
Check 'elevated: emptied' ([bool]($line -match '^RAM: working sets emptied, available [\d.]+ -> [\d.]+ GB')) $true

# 2. Not elevated, no task: a plain skip, never an error (a start must not stop for it).
$line = Invoke-RamTrim -TaskName 'PlodderTrim-test-missing' -ViaTask
Check 'no task: skipped' ([bool]($line -match '^RAM: trim skipped .*PlodderTrim-test-missing.*install\.ps1')) $true

# 3. Not elevated, with the task: starts it, waits, says how much came back.
Register-TrimTask 'PlodderTrim-test'
try {
    $t = Get-ScheduledTask 'PlodderTrim-test'
    Check 'task: highest privileges' $t.Principal.RunLevel 'Highest'
    Check 'task: runs inline code, no script file' ([bool]($t.Actions[0].Arguments -match '-EncodedCommand' -and $t.Actions[0].Arguments -notmatch '\.ps1')) $true
    $line = Invoke-RamTrim -TaskName 'PlodderTrim-test' -ViaTask
    Check 'task: emptied' ([bool]($line -match '^RAM: working sets emptied, available [\d.]+ -> [\d.]+ GB')) $true
} finally { Unregister-ScheduledTask 'PlodderTrim-test' -Confirm:$false }

# 4. The task reads as done only once its result is in: Windows can show it Ready while LastTaskResult is still
#    267009 (0x41301, "currently running"), which a start logged as "trim skipped (it failed with code 267009)".
$t0 = Get-Date
Check 'done: ready with a result' (Test-TrimTaskDone 'Ready' ([pscustomobject]@{ LastRunTime = $t0; LastTaskResult = 0 }) $t0) $true
Check 'not done: ready, result still running' (Test-TrimTaskDone 'Ready' ([pscustomobject]@{ LastRunTime = $t0; LastTaskResult = 267009 }) $t0) $false
Check 'not done: running' (Test-TrimTaskDone 'Running' ([pscustomobject]@{ LastRunTime = $t0; LastTaskResult = 0 }) $t0) $false
Check 'not done: last run before this start' (Test-TrimTaskDone 'Ready' ([pscustomobject]@{ LastRunTime = $t0.AddMinutes(-5); LastTaskResult = 0 }) $t0) $false

# 5. stack.ps1 trims after the old model stops and before the new one starts.
$body = (([System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path (Join-Path $PSScriptRoot '..\stack.ps1')), [ref]$null, [ref]$null)).FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Start-Strata' }, $false) | Select-Object -First 1).Extent.Text
$iStop = $body.IndexOf('Stop-Strata'); $iTrim = $body.IndexOf('Invoke-RamTrim'); $iStart = $body.IndexOf("'runtime', 'start'")
Check 'stack: trims between stop and start' ([bool]($iTrim -gt $iStop -and $iTrim -lt $iStart -and $iStop -ge 0)) $true
if ($fails) { "$fails FAILED"; exit 1 } else { 'ALL OK'; exit 0 }
