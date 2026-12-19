# Planner effort comparison (operator 2026-12-06): the same sample requests planned at the loaded model's effort.
# Wraps bench-planner\planbench.ps1 (lands each plan as it is made, skips finished ones). Output: D:\Code\_planbench\<Iter>
#   planeffort.ps1 -Iter eff-high     (run as task PlanBench so it survives SSH)
param([Parameter(Mandatory)][string]$Iter, [switch]$Worker)
if ($Worker) {
  $pb = 'D:\Code\_harness\bench-planner\planbench.ps1'
  & $pb -Iter $Iter -Reps 2 -Only @('racer-simple')                         # the run 4 request, twice (sampling noise)
  & $pb -Iter $Iter -Reps 1 -Only @('chores-app', 'rooms-api', 'racer-bugfix')
  exit 0
}
$u = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$a = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Iter $Iter -Worker"
$p = New-ScheduledTaskPrincipal -UserId $u -LogonType Interactive -RunLevel Limited
$s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 4) -AllowStartIfOnBatteries
Register-ScheduledTask -TaskName PlanBench -Action $a -Principal $p -Settings $s -Force | Out-Null
Start-ScheduledTask PlanBench
"PlanBench $Iter started"
