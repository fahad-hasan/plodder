# switch_test.ps1: measures model switches through the normal stack (the same task path the tray uses).
# For each step: wall time, exit code, engine processes left, VRAM and free RAM 15 s after it settles.
# A clean switch leaves only the target engine's processes; a stop returns VRAM to the desktop baseline.
#   powershell -ExecutionPolicy Bypass -File switch_test.ps1 [-Steps stop,qwen4-35b-a3b,...] [-Config path]
# Results are appended to D:\Code\_utils\logs\switch-test.jsonl, one line per step.

param(
    [string[]]$Steps = @('stop', 'qwen4-35b-a3b', 'qwen3.8-flash-iq1m', 'qwen3.8-27b', 'qwen4-35b-a3b', 'qwen4-35b-a3b', 'qwen3.8-flash-iq1m', 'stop'),
    [string]$Config = 'D:\Code\_utils\llm-stack.json',
    [string]$Out = 'D:\Code\_utils\logs\switch-test.jsonl'
)

$stack = 'D:\Code\_utils\start_llm_remote.ps1'
$run = Get-Date -Format 'yyyyMMdd-HHmmss'

function Get-Snapshot {
    $vram = (Get-Counter '\GPU Adapter Memory(*)\Dedicated Usage' -ErrorAction SilentlyContinue).CounterSamples |
        Measure-Object CookedValue -Maximum
    $os = Get-CimInstance Win32_OperatingSystem
    $procs = Get-CimInstance Win32_Process | Where-Object {
        $_.Name -in @('llama-server.exe', 'strata.exe', 'strata-device.exe', 'unsloth.exe') -or
        ($_.Name -eq 'python.exe' -and $_.CommandLine -match 'unsloth')
    }
    [ordered]@{
        vram_gb     = [math]::Round($vram.Maximum / 1GB, 2)
        ram_free_gb = [math]::Round($os.FreePhysicalMemory / 1MB, 1)
        procs       = @($procs | ForEach-Object { $_.Name }) | Group-Object | ForEach-Object { "$($_.Name)x$($_.Count)" }
        ports       = @(8888, 8080 | Where-Object {
            $t = New-Object Net.Sockets.TcpClient
            try { $t.ConnectAsync('127.0.0.1', $_).Wait(500) -and $t.Connected } catch { $false } finally { $t.Dispose() }
        })
    }
}

"baseline: " + ((Get-Snapshot) | ConvertTo-Json -Compress)
$i = 0
foreach ($step in $Steps) {
    $i++
    $t0 = Get-Date
    if ($step -eq 'stop') { & $stack -ConfigPath $Config -Stop *> $null }
    else                  { & $stack -ConfigPath $Config -Model $step *> $null }
    $code = $LASTEXITCODE
    $secs = [math]::Round(((Get-Date) - $t0).TotalSeconds, 1)
    Start-Sleep 15
    $snap = Get-Snapshot
    $rec = [ordered]@{ run = $run; n = $i; step = $step; exit = $code; seconds = $secs }
    foreach ($k in $snap.Keys) { $rec[$k] = $snap[$k] }
    $line = $rec | ConvertTo-Json -Compress
    Add-Content -Path $Out -Value $line
    $line
}
