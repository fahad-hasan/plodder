# vulkan_server.ps1: runs the official llama.cpp Vulkan build (b13004) with the same arguments
# Unsloth gives Qwen4 Q3_K_XL (q4e-tuned), on 127.0.0.1:8890, as a scheduled task (SSH children die
# on disconnect). For the backend comparison only; the normal stack must be stopped first.
#   vulkan_server.ps1 -Start     start and wait until /health answers (exit 1 if it does not in 10 min)
#   vulkan_server.ps1 -Start -Ple <file>   same, with a replacement engram table (--ple)
#   vulkan_server.ps1 -Stop      stop the server and remove the task
param([switch]$Start, [switch]$Stop, [switch]$Worker, [string]$Extra = '', [string]$Ple = '')

$Task = 'LocalLLMVulkanTest'
$Exe  = 'D:\Code\_utils\llama-b13004\vulkan\llama-server.exe'
$Log  = 'D:\Code\_utils\logs\vulkan-server.log'
$Port = 8890
$Model = 'D:\LLM Models\hub\models--unsloth--Qwen4-35B-A3B-GGUF\snapshots\85a51187d937d87d799be9a10fa30732ee31432c\UD-Q3_K_XL\Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf'
$Msg = 'Time to stop thinking. Give the final answer or make the tool call now.'

if ($Worker) {
    # Unsloth's q4e-tuned command, minus its own plumbing (port, key, slot-save, video), plus the sampling
    # Unsloth would add per request (temperature 1.0, top_p 0.95, top_k 20, min_p 0, presence 0).
    $argv = @('-m', "`"$Model`"", '--host', '127.0.0.1', '--port', $Port, '--parallel', '1', '--flash-attn', 'on',
        '--no-context-shift', '-c', '65536', '--ubatch-size', '2048', '--cache-ram', '2003', '--alias', 'qwen4-q3kxl-vulkan',
        '--fit', 'on', '--fit-ctx', '65536', '--fit-target', '1145', '--jinja', '--spec-type', 'draft-mtp', '--spec-draft-n-max', '2',
        '--reasoning', 'on', '--chat-template-kwargs', '"{\"preserve_thinking\": false}"', '--reasoning-budget', '16384',
        '--reasoning-budget-message', "`"$Msg`"", '--ctx-checkpoints', '25', '--no-mmproj', '--reasoning-effort', 'high',
        '--temp', '1.0', '--top-p', '0.95', '--top-k', '20', '--min-p', '0', '--presence-penalty', '0')
    if ($Extra) { $argv += $Extra -split ' ' }
    if ($Ple) { $argv += @('--ple', "`"$Ple`"") }   # own parameter: the path has spaces, -Extra splits on them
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
    "vulkan server stopped; port $Port listening: " + [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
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
