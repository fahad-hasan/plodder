# muse_server.ps1: runs Muse Glimmer 1.5 30B UD-Q4_K_XL on the official llama.cpp Vulkan build (b13004)
# on 127.0.0.1:8890, as a scheduled task (SSH children die on disconnect). For the 2026-12-19 trial only
# (plans/2026-12-19-muse-glimmer-trial.md); the normal stack must be stopped first.
#   muse_server.ps1 -Start     start and wait until /health answers (exit 1 if it does not in 10 min)
#   muse_server.ps1 -Start -Extra "<args>"   same, with extra llama-server arguments
#   muse_server.ps1 -Stop      stop the server and remove the task
param([switch]$Start, [switch]$Stop, [switch]$Worker, [string]$Extra = '', [string]$Ple = '')

$Task = 'LocalLLMMuseTest'
$Exe  = 'D:\Code\_utils\llama-b13004\vulkan\llama-server.exe'
$Log  = 'D:\Code\_utils\logs\muse-server.log'
$Port = 8890
$Model = 'D:\LLM Models\models\Muse-Glimmer-1.5-30B-GGUF\Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf'

if ($Worker) {
    # Meta's recommended sampling (Unsloth docs 2026-12-19); effort high to match the ThinkingCap baseline.
    # Placement measured 2026-12-19: FFN of the first 7 layers on the CPU = 17.5 tok/s (fit default 10.8; 6 overflows
    # into shared memory). DFlash2 drafter (CPU or GPU) was slower in every placement: 11.9-14.8 tok/s.
    $argv = @('-m', "`"$Model`"", '--host', '127.0.0.1', '--port', $Port, '--parallel', '1', '--flash-attn', 'on',
        '--no-context-shift', '-c', '131072', '--fit', 'off', '-ngl', 'all', '--n-cpu-ffn', '7', '--cache-type-k', 'q8_0', '--cache-type-v', 'q8_0',
        '--alias', 'muse-glimmer-1.5-30b-q4', '--jinja', '--no-mmproj', '--reasoning-effort', 'high',
        '--temp', '1.0', '--top-p', '0.95', '--top-k', '64', '--min-p', '0')
    if ($Extra) { $argv += $Extra -split ' ' }
    "==== start {0:yyyy-MM-dd HH:mm:ss}: {1} {2}" -f (Get-Date), $Exe, ($argv -join " ") | Set-Content $Log
    $p = Start-Process -FilePath $Exe -ArgumentList $argv -NoNewWindow -PassThru -RedirectStandardError "$Log.err" -RedirectStandardOutput "$Log.out"
    $p.WaitForExit()
    "==== exit {0:yyyy-MM-dd HH:mm:ss}: {1}" -f (Get-Date), $p.ExitCode | Add-Content $Log
    exit 0
}

if ($Stop) {
    Stop-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue
    Get-Process llama-server -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Exe } | Stop-Process -Force
    Unregister-ScheduledTask -TaskName $Task -Confirm:$false -ErrorAction SilentlyContinue
    Start-Sleep 3
    "muse server stopped; port $Port listening: " + [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
    exit 0
}

if ($Start) {
    if (Get-Process llama-server -ErrorAction SilentlyContinue) { Write-Host 'another llama-server is running: stop the stack first'; exit 1 }
    $a = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ('--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Worker -Extra "{1}" -Ple "{2}"' -f $PSCommandPath, $Extra, $Ple)
    $s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 12)
    Register-ScheduledTask -TaskName $Task -Action $a -Settings $s -RunLevel Highest -Force | Out-Null
    Start-ScheduledTask -TaskName $Task
    for ($i = 0; $i -lt 120; $i++) {
        Start-Sleep 5
        try { if ((Invoke-WebRequest "http://127.0.0.1:$Port/health" -UseBasicParsing -TimeoutSec 3).StatusCode -eq 200) { "ready after $(5 * ($i + 1)) s"; exit 0 } } catch { }
        if (-not (Get-Process llama-server -ErrorAction SilentlyContinue)) { 'llama-server exited during load; last log lines:'; Get-Content "$Log.err" -Tail 15; exit 1 }
    }
    'not ready after 10 min'; Get-Content "$Log.err" -Tail 15; exit 1
}
