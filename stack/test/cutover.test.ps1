# Run on the PC: powershell -File stack\test\cutover.test.ps1
# Checks cutover.ps1 -WhatIf against the PC's real scheduled tasks; changes nothing. Plan 2026-12-19-plodder-takeover-plan, Task 9.
$Script = Join-Path $PSScriptRoot '..\cutover.ps1'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$fails = 0
function Check($name, $got, $want) { if ("$got" -eq "$want") { "OK   $name" } else { "FAIL $name : got '$got' want '$want'"; $script:fails++ } }
$tmp = Join-Path $env:TEMP ("cutover-test-" + [guid]::NewGuid().ToString('N').Substring(0, 8)); New-Item -ItemType Directory $tmp | Out-Null
$rec = Join-Path $tmp 'record.json'
$tasks = 'HarnessDashboard', 'PlodderQueue', 'PlodderQueueJob', 'HarnessSerp', 'LocalLLMStack', 'LocalLLMDownload'
$before = @{}; foreach ($n in $tasks) { $t = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue; $before[$n] = if ($t) { $t.Actions[0].Arguments } else { '' } }

# 1. -To repo -WhatIf: every task with its old and new action; the new ones point into the clone; no deletion.
$out = @(powershell -NoProfile -ExecutionPolicy Bypass -File $Script -To repo -WhatIf -Record $rec 2>&1 | ForEach-Object { "$_" })
foreach ($n in $tasks) {
    $l = $out | Where-Object { $_ -like "task $n :*" } | Select-Object -First 1
    Check "repo: $n listed old -> new" ([bool]($l -and $l -match '  ->  ')) $true
    if ($l -and $before[$n]) { Check "repo: $n new action in the clone, not the old folders" ([bool](($l -split '  ->  ')[1].Replace($Root, '<root>') -notmatch '_harness|_utils' -and ($l -split '  ->  ')[1] -like "*$Root*")) $true }
}
Check 'repo: the stack task runs stack.ps1' ([bool](($out | Where-Object { $_ -like 'task LocalLLMStack :*' }) -match 'stack\\stack\.ps1" -Worker')) $true
Check 'repo: the record path named' ([bool]($out | Where-Object { $_ -like "record: $rec*" })) $true
Check 'repo: no deletion' (@($out | Where-Object { $_ -match '\b(delete|remove|purge|/MIR)\b' }).Count) 0
Check 'repo: whatif wrote no record' (Test-Path $rec) $false

# 2. -To old -WhatIf: the exact saved actions.
$saved = [ordered]@{ saved = '2026-12-19T00:00:00'; tasks = [ordered]@{} }
foreach ($n in $tasks) { $saved.tasks[$n] = [ordered]@{ execute = 'conhost.exe'; arguments = "--headless powershell.exe -File `"D:\Old\$n.ps1`""; workdir = 'D:\Old' } }
[IO.File]::WriteAllText($rec, ($saved | ConvertTo-Json -Depth 5))
$out2 = @(powershell -NoProfile -ExecutionPolicy Bypass -File $Script -To old -WhatIf -Record $rec 2>&1 | ForEach-Object { "$_" })
foreach ($n in $tasks) {
    $l = $out2 | Where-Object { $_ -like "task $n :*" } | Select-Object -First 1
    Check "old: $n back to the saved action" ([bool]($l -and ($l -split '  ->  ')[1] -eq "conhost.exe --headless powershell.exe -File `"D:\Old\$n.ps1`" (in D:\Old)")) $true
}
Check 'old: no deletion' (@($out2 | Where-Object { $_ -match '\b(delete|purge|/MIR)\b' }).Count) 0

# 3. Nothing changed on the PC.
$same = $true; foreach ($n in $tasks) { $t = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue; if ($(if ($t) { $t.Actions[0].Arguments } else { "" }) -ne $before[$n]) { $same = $false } }
Check 'whatif changed no task' $same $true

Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
if ($fails) { "$fails FAILED"; exit 1 } else { 'ALL OK'; exit 0 }
