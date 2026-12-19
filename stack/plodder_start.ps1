# Plodder start: starts every part of the local stack that is not running, then shows what it found.
# Safe to run any time, also during a build: it never restarts or reloads anything that is already up.
# Desktop shortcut "Plodder" runs this (made by plodder_shortcut.ps1). -NoWait skips the closing pause.
param([switch]$NoWait)
$Host.UI.RawUI.WindowTitle = 'Plodder start'
$Utils = 'D:\Code\_utils'

function Test-Port([int]$p) { [bool](Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue) }
function Test-Tray { [bool](Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -match 'llm_tray\.ps1' }) }
function Show([string]$name, [string]$state, [string]$color) { Write-Host ('  {0,-13} {1}' -f $name, $state) -ForegroundColor $color }

function Ensure([string]$name, [scriptblock]$isUp, [scriptblock]$start, [int]$waitSec) {
    if (& $isUp) { Show $name 'already running' Green; return $true }
    Show $name 'starting...' Yellow
    try { & $start } catch { Show $name "could not start: $($_.Exception.Message)" Red; return $false }
    $deadline = (Get-Date).AddSeconds($waitSec)
    while (-not (& $isUp) -and (Get-Date) -lt $deadline) { Start-Sleep 2 }
    if (& $isUp) { Show $name 'started' Green; return $true }
    Show $name "not up after $waitSec s" Red; return $false
}

Write-Host ''
Write-Host '  Plodder: starting the local stack' -ForegroundColor Cyan
Write-Host ''
$ok = @(
    # The model: start_llm_remote.ps1 with no arguments loads the default model (and OpenCode) only if it is down.
    (Ensure 'Model server' { Test-Port 8888 } { & "$Utils\start_llm_remote.ps1" *> $null } 900)
    (Ensure 'OpenCode'     { Test-Port 4096 } { Start-Process conhost.exe '--headless cmd.exe /c opencode service start' -WindowStyle Hidden } 60)
    (Ensure 'Web search'   { Test-Port 4098 } { Start-ScheduledTask -TaskName HarnessSerp } 30)
    (Ensure 'Dashboard'    { Test-Port 4097 } { Start-ScheduledTask -TaskName HarnessDashboard } 45)
    (Ensure 'Tray icon'    { Test-Tray }      { Start-ScheduledTask -TaskName LocalLLMTray } 20)
)
Write-Host ''
if ($ok -contains $false) {
    Write-Host '  Something did not start. Logs: D:\Code\_utils\logs' -ForegroundColor Red
    if (-not $NoWait) { Write-Host '  Press any key to close.'; [void][Console]::ReadKey($true) }
    exit 1
}
Write-Host '  All running. Dashboard: http://127.0.0.1:4097' -ForegroundColor Green
if (-not $NoWait) {
    Write-Host '  Press D to open the dashboard. This window closes in 10 seconds.'
    $end = (Get-Date).AddSeconds(10)
    while ((Get-Date) -lt $end) {
        if ([Console]::KeyAvailable) { if ([Console]::ReadKey($true).Key -eq 'D') { Start-Process 'http://127.0.0.1:4097' }; break }
        Start-Sleep -Milliseconds 200
    }
}
exit 0
