# trim.ps1: empties Windows' working sets and flushes its modified pages just before a model starts (plan
# 2026-12-20-ram-trim-plan; research 2026-12-20-research-q6-ram). Strata sizes its RAM copy of the experts from the
# RAM Windows reports as available at start, and working sets that grew with uptime hold ~3 GB of it (Q6 pp24k
# 800-900 untrimmed, 1660 trimmed). Dot-sourced by stack.ps1 (Invoke-RamTrim) and install.ps1 (Register-TrimTask).
#
# Emptying working sets needs an admin privilege and model starts run non-elevated, so install.ps1 registers the
# task PlodderTrim (highest privileges). Its action is the code below, inline (-EncodedCommand): no script file and
# no arguments a non-elevated process could change, and it writes no files.

$TrimCode = @'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class PlodderMemTrim {
  [DllImport("ntdll.dll")] static extern int RtlAdjustPrivilege(int p, bool en, bool thread, out bool was);
  [DllImport("ntdll.dll")] static extern int NtSetSystemInformation(int cls, ref int cmd, int len);
  public static int Run() {
    bool was; int s = RtlAdjustPrivilege(13, true, false, out was);   // SeProfileSingleProcessPrivilege
    if (s != 0) return 2;
    int c = 2; if (NtSetSystemInformation(80, ref c, 4) != 0) return 3;   // MemoryEmptyWorkingSets
    c = 3; NtSetSystemInformation(80, ref c, 4);                          // MemoryFlushModifiedList
    return 0; } }
"@
exit ([PlodderMemTrim]::Run())
'@
$TrimArgs = '--headless powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ' + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($TrimCode))

function Get-AvailableGB { Add-Type -AssemblyName Microsoft.VisualBasic; [Math]::Round((New-Object Microsoft.VisualBasic.Devices.ComputerInfo).AvailablePhysicalMemory / 1GB, 1) }

function Register-TrimTask([string]$Name = 'PlodderTrim') {
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    Register-ScheduledTask -TaskName $Name -Force -Description 'Plodder: empties working sets before a model starts (stack\trim.ps1)' `
        -Action (New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $TrimArgs) `
        -Principal (New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest) `
        -Settings (New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2)) | Out-Null
}

# Returns one line. Never throws: a start goes on without the trim, slower on long prompts. -ViaTask uses the task
# even when elevated (tests).
# The trim task has finished this start's run: not running, run since $t0, and its result in. Windows can show it Ready
# while LastTaskResult still reads 267009 (0x41301 SCHED_S_TASK_RUNNING); that is not a result yet.
function Test-TrimTaskDone([string]$state, $info, [datetime]$t0) {
    $state -ne 'Running' -and $info.LastRunTime -ge $t0.AddSeconds(-2) -and $info.LastTaskResult -ne 267009
}
function Invoke-RamTrim([string]$TaskName = 'PlodderTrim', [switch]$ViaTask) {
    try {
        $before = Get-AvailableGB
        $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        if ($admin -and -not $ViaTask) {
            & powershell.exe -NoProfile -NonInteractive -EncodedCommand ([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($TrimCode))) *> $null
            $code = $LASTEXITCODE
        } else {
            if (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) { return "RAM: trim skipped (no task $TaskName; run stack\install.ps1)" }
            $t0 = Get-Date
            Start-ScheduledTask -TaskName $TaskName
            $done = $false
            for ($i = 0; $i -lt 60 -and -not $done; $i++) {
                Start-Sleep -Milliseconds 500
                $info = Get-ScheduledTaskInfo -TaskName $TaskName
                $done = Test-TrimTaskDone ([string](Get-ScheduledTask -TaskName $TaskName).State) $info $t0
            }
            if (-not $done) { return "RAM: trim skipped (task $TaskName did not finish in 30 s)" }
            $code = $info.LastTaskResult
        }
        if ($code -ne 0) { return "RAM: trim skipped (it failed with code $code)" }
        Start-Sleep -Seconds 1
        return "RAM: working sets emptied, available $before -> $(Get-AvailableGB) GB"
    } catch { return "RAM: trim skipped ($($_.Exception.Message))" }
}
