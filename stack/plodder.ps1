# plodder.ps1: the Plodder app, a tray icon for Plodder's model stack (plan 2026-12-19-plodder-takeover-plan, Task 7;
# replaces llm_tray.ps1 and plodder_start.ps1). Plodder.exe (stack\Plodder.cs, built by install.ps1) runs it hidden
# at logon. The icon is the mascot with a face per state (dashboard\icons\tray-<state>.png) and a status dot:
#   up = the active model and OpenCode answer; partial = one of them; busy = an action is running; down = neither.
# Right-click: activate a model (stack.json's defaultModel becomes it, then it loads), restart or stop it, start
# or stop Plodder (OpenCode + dashboard), start
# everything, the dashboard, stack.json, the README, the logs, a speed check. The menu rereads stack.json each time.
#   plodder.ps1             the tray (one per desktop session)
#   plodder.ps1 -StartAll   start every part that is down, never restart one that is up (the tray runs it hidden)
#   plodder.ps1 -SelfTest   print the menu, tooltip and balloon titles without a desktop (stack\test\plodder.test.ps1)

param([switch]$SelfTest, [switch]$StartAll)

. (Join-Path $PSScriptRoot 'Paths.ps1')
$Root       = Get-PlodderRoot
$StackFile  = if ($env:PLODDER_STACK) { $env:PLODDER_STACK } else { Join-Path $Root 'stack.json' }
$StackPs1   = Join-Path $PSScriptRoot 'stack.ps1'
$LogDir     = Join-Path (Get-PlodderData) 'logs'
$ActionLog  = Join-Path $LogDir 'tray-last-action.log'
$Icons      = Join-Path $Root 'dashboard\icons'
. (Join-Path $Root 'dashboard\stack_default.ps1')   # Set-DefaultModel (Activate, and putting the default back)
$Readme     = Join-Path $Root 'README.md'
$Bench      = Join-Path $Root 'bench\run.ps1'
$SerpPort   = 4098   # the web search server (task HarnessSerp); not in stack.json
$Dot        = [char]0x00B7
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function Read-Stack { try { return (Get-Content $StackFile -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null } }
function Get-Port($s, [string]$k, [int]$def) { if ($s -and $s.ports -and $s.ports.$k) { [int]$s.ports.$k } else { $def } }
function Test-Port([int]$port) {
    if ($port -le 0) { return $false }
    $tcp = New-Object System.Net.Sockets.TcpClient
    try { $t = $tcp.ConnectAsync('127.0.0.1', $port); if (-not $t.Wait(800)) { return $false }; return -not $t.IsFaulted } catch { return $false } finally { $tcp.Dispose() }
}

# --- start everything (the old desktop shortcut's job), hidden, output to the action log ---------------

if ($StartAll) {
    $s = Read-Stack; $ok = $true
    function Ensure([string]$name, [scriptblock]$isUp, [scriptblock]$start, [int]$waitSec) {
        if (& $isUp) { "$name : already running"; return $true }
        "$name : starting..."
        try { & $start } catch { "$name : could not start: $($_.Exception.Message)"; return $false }
        $deadline = (Get-Date).AddSeconds($waitSec)
        while (-not (& $isUp) -and (Get-Date) -lt $deadline) { Start-Sleep 2 }
        if (& $isUp) { "$name : started"; return $true }
        "$name : not up after $waitSec s"; return $false
    }
    $active = if ($s) { $s.models | Where-Object { $_.id -eq $s.defaultModel } | Select-Object -First 1 }
    # The UI first, so it is up while the model loads; stack.ps1 reloads nothing that is up.
    $r = @(
        (Ensure 'OpenCode and the dashboard' { (Test-Port (Get-Port $s 'opencode' 4096)) -and (Test-Port (Get-Port $s 'dashboard' 4097)) } { & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $StackPs1 -Direct -Action StartApp } 60)
        (Ensure 'Web search' { Test-Port $SerpPort } { Start-ScheduledTask -TaskName HarnessSerp } 30)
        (Ensure 'Model' { $active -and (Test-Port ([int]$active.port)) } { & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $StackPs1 -Direct -Action Start } 1800)
    )
    foreach ($x in $r) { if ($x -is [bool] -and -not $x) { $ok = $false } }
    exit $(if ($ok) { 0 } else { 1 })
}

# --- the app id: balloons and the taskbar say Plodder (install.ps1 gives the shortcuts the same id) -------

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Namespace Plodder -Name Shell -MemberDefinition '[DllImport("shell32.dll")] public static extern int SetCurrentProcessExplicitAppUserModelID([MarshalAs(UnmanagedType.LPWStr)] string id);'
if (-not $SelfTest) {
    [void][Plodder.Shell]::SetCurrentProcessExplicitAppUserModelID('Plodder.App')
    $mutex = New-Object System.Threading.Mutex($false, 'Local\PlodderApp')
    if (-not $mutex.WaitOne(0)) { exit 0 }   # one per desktop session
}
[System.Windows.Forms.Application]::EnableVisualStyles()

# --- state and icon -------------------------------------------------------------------

$StateColors = @{ up = @(39, 174, 96); partial = @(230, 140, 20); busy = @(52, 120, 219); down = @(120, 128, 136) }
$script:busy = $null   # @{ Process; Label }
$script:state = $null

function Get-State {
    $s = Read-Stack
    $active = if ($s) { $s.models | Where-Object { $_.id -eq $s.defaultModel } | Select-Object -First 1 }
    [pscustomobject]@{
        Stack = $s; Active = $active
        ModelUp = [bool]($active -and (Test-Port ([int]$active.port)))
        OpencodeUp = Test-Port (Get-Port $s 'opencode' 4096)
    }
}
function Get-StateKey($st) {
    if ($script:busy) { return 'busy' }
    if ($st.ModelUp -and $st.OpencodeUp) { return 'up' }
    if ($st.ModelUp -or $st.OpencodeUp) { return 'partial' }
    return 'down'
}
# The tray tooltip; Windows allows 63 characters.
function Get-Tip([string]$key, $st) {
    $t = switch ($key) {
        'up'      { "Plodder $Dot $($st.Active.name)" }
        'busy'    { "Plodder $Dot $($script:busy.Label)..." }
        'partial' { if ($st.OpencodeUp) { "Plodder $Dot model stopped" } else { "Plodder $Dot partly running" } }
        default   { "Plodder $Dot stopped" }
    }
    if ($t.Length -gt 63) { $t = $t.Substring(0, 60) + '...' }
    return $t
}
function Get-StatusText($st) {
    $m = if ($st.ModelUp) { "Model: $($st.Active.name)" } elseif ($st.Active) { "Model: stopped ($($st.Active.name) is active)" } else { 'Model: stack.json has a problem' }
    $o = if ($st.OpencodeUp) { 'OpenCode: running' } else { 'OpenCode: stopped' }
    return "$m`n$o$(if ($script:busy) { "`n$($script:busy.Label)..." })"
}
$script:iconCache = @{}
function Get-TrayIcon([string]$key) {
    if ($script:iconCache.ContainsKey($key)) { return $script:iconCache[$key] }
    $bmp = New-Object System.Drawing.Bitmap 32, 32
    $g = [System.Drawing.Graphics]::FromImage($bmp); $g.SmoothingMode = 'AntiAlias'; $g.InterpolationMode = 'HighQualityBicubic'
    $g.Clear([System.Drawing.Color]::Transparent)
    $face = Join-Path $Icons "tray-$key.png"
    if (Test-Path -LiteralPath $face) { $img = [System.Drawing.Image]::FromFile($face); $g.DrawImage($img, 0, 0, 32, 32); $img.Dispose() }
    $c = $StateColors[$key]
    # Top right: the empty corner of the mascot's tile (bottom right would cover the face).
    $g.FillEllipse((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb($c[0], $c[1], $c[2]))), 20, 1, 11, 11)
    $g.DrawEllipse((New-Object System.Drawing.Pen ([System.Drawing.Color]::White), 1.5), 20, 1, 11, 11)
    $g.Dispose()
    $script:iconCache[$key] = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
    return $script:iconCache[$key]
}

# --- actions --------------------------------------------------------------------------

$script:balloons = @()
function Show-Balloon([string]$title, [string]$text, [string]$kind = 'Info') {
    $script:balloons += $title
    if ($SelfTest) { return }
    $notify.BalloonTipTitle = $title; $notify.BalloonTipText = $text; $notify.BalloonTipIcon = $kind
    $notify.ShowBalloonTip(5000)
}
function Update-Tray {
    $script:state = Get-State
    $key = Get-StateKey $script:state
    if ($SelfTest) { return }
    $notify.Icon = Get-TrayIcon $key
    $notify.Text = Get-Tip $key $script:state
}
# Runs a PowerShell script hidden; its whole output goes to tray-last-action.log; a balloon says how it ended.
# $revert: the default model to put back if the action fails (Activate set a new one first).
function Start-Action([string]$file, [string[]]$scriptArgs, [string]$label, [string]$revert = '') {
    if ($script:busy) { Show-Balloon 'Plodder' "Still busy: $($script:busy.Label)" 'Warning'; return }
    $cmd = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" {1} > "{2}" 2>&1' -f $file, ($scriptArgs -join ' '), $ActionLog
    $p = Start-Process -FilePath 'cmd.exe' -ArgumentList ('/c "' + $cmd + '"') -WindowStyle Hidden -PassThru
    $script:busy = @{ Process = $p; Label = $label; Revert = $revert }
    Show-Balloon 'Plodder' "$label..."
    Update-Tray
}
function Complete-Action {
    if (-not $script:busy -or -not $script:busy.Process.HasExited) { return }
    $label = $script:busy.Label; $code = $script:busy.Process.ExitCode; $revert = $script:busy.Revert; $script:busy = $null
    Update-Tray
    $lines = @(Get-Content $ActionLog -ErrorAction SilentlyContinue | Where-Object { $_.Trim() })
    if ($code -eq 0) {
        $tail = if ($label -eq 'Speed check') { $lines | Select-Object -Last 1 } else { Get-StatusText $script:state }
        Show-Balloon 'Plodder' "Done: $label`n$tail"
    } else {
        $last = $lines | Where-Object { $_ -match 'ERROR|failed|Timed out|did not|not up|problem' } | Select-Object -Last 1
        $back = ''
        if ($revert) { try { [void](Set-DefaultModel $StackFile $revert); $back = " The default is $revert again." } catch { } }
        Show-Balloon 'Plodder: failed' "$label failed. $last$back`nClick here for the log." 'Error'
    }
}
function Open-Path([string]$path, [string]$app = $null) {
    if (-not (Test-Path -LiteralPath $path)) { return }
    if ($app) { Start-Process $app -ArgumentList ('"{0}"' -f $path) } else { Start-Process -FilePath $path }
}

# --- menu -----------------------------------------------------------------------------

$menu = New-Object System.Windows.Forms.ContextMenuStrip
function Add-Item([string]$text, [scriptblock]$onClick, [bool]$enabled = $true, $tag = $null) {
    $it = New-Object System.Windows.Forms.ToolStripMenuItem $text
    $it.Enabled = $enabled; $it.Tag = $tag
    if ($onClick) { $it.add_Click($onClick) }
    [void]$menu.Items.Add($it)
    return $it
}
# The queue job using the model now, from the dashboard (none when the dashboard does not answer).
function Get-QueueJob {
    try { $q = Invoke-RestMethod -Uri "http://127.0.0.1:$(Get-Port (Read-Stack) 'dashboard' 4097)/api/queue" -TimeoutSec 3 } catch { return $null }
    return @($q.tasks) | Where-Object { $_.state -eq 'running' } | Select-Object -First 1
}
function Show-Question([string]$text) {
    return [System.Windows.Forms.MessageBox]::Show($text, 'Plodder', 'YesNo', 'Warning') -eq [System.Windows.Forms.DialogResult]::Yes
}
# Activate, Restart model and Stop model take the model away from a running queue job, Stop Plodder takes OpenCode:
# ask first (operator 2026-12-20).
function Confirm-ModelChange([string]$action, [string]$effect = 'stops the model under it, and that step will likely fail') {
    $job = Get-QueueJob
    if (-not $job) { return $true }
    $what = [string]$job.text; if ($what.Length -gt 80) { $what = $what.Substring(0, 77) + '...' }
    return [bool](Show-Question "A queue job is using the model now:`n`n$what`n`n$action now $effect. Go ahead?")
}
function Add-Sep { [void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) }

function Build-Menu {
    $menu.Items.Clear()
    $st = Get-State; $script:state = $st
    $busy = [bool]$script:busy
    # A label, not a disabled item, so it is not greyed out; the status is its tooltip and the tray's.
    $hdr = New-Object System.Windows.Forms.ToolStripLabel 'Plodder'
    $hdr.Font = New-Object System.Drawing.Font $menu.Font, ([System.Drawing.FontStyle]::Bold)
    $hdr.ToolTipText = Get-StatusText $st
    $face = Join-Path $Icons 'tray-up.png'
    if (Test-Path -LiteralPath $face) { $hdr.Image = [System.Drawing.Image]::FromFile($face) }
    [void]$menu.Items.Add($hdr)
    Add-Sep
    if (-not $st.Stack -or -not $st.Active) {
        [void](Add-Item 'stack.json has a problem: Edit settings' $null $false)
    } else {
        foreach ($m in @($st.Stack.models)) {
            if ($m.id -eq $st.Active.id) { $it = Add-Item "$($m.name)  (active)" $null $false; $it.Checked = $st.ModelUp; continue }
            [void](Add-Item "Activate $($m.name)" {
                param($sender, $e)
                if (-not (Confirm-ModelChange "Activate $($sender.Tag.name)")) { return }
                # stack.json's defaultModel becomes this model (a byte-preserving edit), then it loads; stack.ps1 commits stack.json.
                $prev = [string](Read-Stack).defaultModel
                try { [void](Set-DefaultModel $StackFile ([string]$sender.Tag.id)) }
                catch { Show-Balloon 'Plodder: failed' "Could not set the active model: $($_.Exception.Message)" 'Error'; return }
                Start-Action $StackPs1 @('-Direct', '-Action', 'Restart', '-Model', [string]$sender.Tag.id) "Activating $($sender.Tag.name)" $prev
            } (-not $busy) $m)
        }
    }
    Add-Sep
    [void](Add-Item 'Restart model' { if (Confirm-ModelChange 'Restart model') { Start-Action $StackPs1 @('-Direct', '-Action', 'Restart') 'Restarting the model' } } (-not $busy -and [bool]$st.Active))
    [void](Add-Item 'Stop model' { if (Confirm-ModelChange 'Stop model') { Start-Action $StackPs1 @('-Action', 'Stop') 'Stopping the model' } } (-not $busy -and ($st.ModelUp -or -not $st.Active)))   # an unreadable stack.json hides the state
    Add-Sep
    # The UI: OpenCode and the dashboard together; the model is left as it is (plan 2026-12-22-model-separate-from-plodder).
    $dashUp = Test-Port (Get-Port $st.Stack 'dashboard' 4097)
    [void](Add-Item 'Start Plodder' { Start-Action $StackPs1 @('-Direct', '-Action', 'StartApp') 'Starting Plodder' } (-not $busy -and -not ($st.OpencodeUp -and $dashUp)))
    [void](Add-Item 'Stop Plodder' { if (Confirm-ModelChange 'Stop Plodder' 'stops OpenCode under it, and that step will likely fail') { Start-Action $StackPs1 @('-Action', 'StopApp') 'Stopping Plodder' } } (-not $busy -and ($st.OpencodeUp -or $dashUp)))
    [void](Add-Item 'Start everything' { Start-Action $PSCommandPath @('-StartAll') 'Starting everything' } (-not $busy))
    Add-Sep
    $dash = Get-Port $st.Stack 'dashboard' 4097
    [void](Add-Item 'Open dashboard' { Start-Process "http://127.0.0.1:$(Get-Port (Read-Stack) 'dashboard' 4097)/" } (Test-Port $dash))
    [void](Add-Item 'Edit settings (stack.json)' { Open-Path $StackFile 'notepad.exe' })
    [void](Add-Item 'Open README' { Open-Path $Readme } (Test-Path -LiteralPath $Readme))
    [void](Add-Item 'Open logs' { Start-Process explorer.exe -ArgumentList ('"{0}"' -f $LogDir) })
    [void](Add-Item 'Speed check' { if (Confirm-ModelChange 'Speed check' 'competes with it for the model: both run slower and the numbers mean little') { Start-Action $Bench @('-Suite', 'speed', '-Label', 'tray') 'Speed check' } } (-not $busy -and $st.ModelUp -and (Test-Path -LiteralPath $Bench)))
    Add-Sep
    [void](Add-Item 'Quit' { $notify.Visible = $false; [System.Windows.Forms.Application]::Exit() })
}
$menu.add_Opening({ param($sender, $e); Build-Menu; $e.Cancel = $false })   # an empty strip cancels Opening by default

# --- self-test (no desktop needed) -------------------------------------------------------

if ($SelfTest) {
    Build-Menu
    foreach ($it in $menu.Items) { if ($it -isnot [System.Windows.Forms.ToolStripSeparator]) { "item: $($it.Text)" } }
    "tooltip: " + (Get-Tip 'up' $script:state)
    "state: " + (Get-StateKey $script:state)
    Show-Balloon 'Plodder' 'x'; Show-Balloon 'Plodder: failed' 'x'
    foreach ($b in $script:balloons) { "balloon: $b" }
    exit 0
}

# --- tray -----------------------------------------------------------------------------------

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.ContextMenuStrip = $menu
$notify.Icon = Get-TrayIcon 'down'
$notify.Text = 'Plodder'
$notify.Visible = $true
$notify.add_DoubleClick({ Start-Process "http://127.0.0.1:$(Get-Port (Read-Stack) 'dashboard' 4097)/" })
$notify.add_BalloonTipClicked({ if ($notify.BalloonTipIcon -eq 'Error') { Open-Path $ActionLog 'notepad.exe' } })

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 3000
$script:tick = 0
$timer.add_Tick({
    Complete-Action
    $script:tick++
    if ($script:busy -or ($script:tick % 5 -eq 0)) { Update-Tray }   # every 3 s while busy, every 15 s otherwise
})
$timer.Start()
Update-Tray
[System.Windows.Forms.Application]::Run()
$timer.Stop()
$notify.Dispose()
$mutex.ReleaseMutex()
