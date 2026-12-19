# llm_tray.ps1
# Plodder tray icon for the local LLM stack (start_llm_remote.ps1 + llm-stack.json).
#   Green  = model loaded and OpenCode service up
#   Amber  = partly up (for example API up but no model, or OpenCode down)
#   Blue   = a start/stop is in progress
#   Grey   = everything stopped
# The icon is Plodder (the dashboard mascot) with a face per state, from dashboard\icons\tray-<state>.png, and the
# status colour as a dot in the corner. Engine icons still head the model menu.
# Right-click: start any model from llm-stack.json (swaps the loaded one), restart, stop, status,
# open the config or the log. The menu rereads llm-stack.json every time it opens.
# Models are grouped by engine (a model's "backend": unsloth, the default, strata or llamacpp), each group
# headed by the engine's name and icon. Optional "engines" block in llm-stack.json overrides them:
#   "engines": { "strata": { "label": "Strata", "icon": "C:\\Strata\\strata-desktop.exe" } }
# "icon" may be an .exe, .dll, .ico or image file; a model's own "icon" overrides its engine's.
# Check without a desktop: llm_tray.ps1 -SelfTest  (prints the menu, saves icon previews to logs\tray-preview)
#
# Install (runs at every logon, and starts it now; works over SSH too):
#   powershell -ExecutionPolicy Bypass -File D:\Code\_utils\llm_tray.ps1 -Install
# Remove:
#   powershell -ExecutionPolicy Bypass -File D:\Code\_utils\llm_tray.ps1 -Uninstall

param([switch]$Install, [switch]$Uninstall, [switch]$SelfTest)

$ScriptDir   = $PSScriptRoot
$StackScript = Join-Path $ScriptDir 'start_llm_remote.ps1'
$ConfigPath  = Join-Path $ScriptDir 'llm-stack.json'
$LogDir      = Join-Path $ScriptDir 'logs'
$LogFile     = Join-Path $LogDir 'llm-stack.log'
$TrayLog     = Join-Path $LogDir 'tray-last-action.log'
$TaskName    = 'LocalLLMTray'

# --- install / uninstall ------------------------------------------------------------

if ($Install -or $Uninstall) {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    }
    Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match 'llm_tray\.ps1' -and $_.CommandLine -notmatch '-(Install|Uninstall)' -and $_.ProcessId -ne $PID } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    if ($Uninstall) { Write-Host "LLM tray removed."; exit 0 }

    $user      = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    # conhost --headless: no console window. Windows Terminal (the default terminal) otherwise opens one that -WindowStyle Hidden cannot hide, and closing it kills the job.
    $action    = New-ScheduledTaskAction -Execute 'conhost.exe' -WorkingDirectory $ScriptDir `
                    -Argument ('--headless powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $PSCommandPath)
    # Interactive + Limited: runs in your desktop session, non-elevated, so the icon shows up.
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
                    -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)
    $trigger   = New-ScheduledTaskTrigger -AtLogOn -User $user
    Register-ScheduledTask -TaskName $TaskName -Action $action -Principal $principal -Settings $settings -Trigger $trigger `
        -Description "Plodder tray icon to start/stop the local LLM stack. Managed by $PSCommandPath" | Out-Null
    Start-ScheduledTask -TaskName $TaskName
    Write-Host "LLM tray installed: starts at logon, and was started now (look in the tray overflow ^ if hidden)."
    exit 0
}

# --- single instance ----------------------------------------------------------------

$mutex = New-Object System.Threading.Mutex($false, 'Local\LocalLLMStackTray')
if (-not $SelfTest -and -not $mutex.WaitOne(0)) { exit 0 }

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

# --- icons --------------------------------------------------------------------------

function New-DotIcon([int]$r, [int]$g, [int]$b) {
    $bmp = New-Object System.Drawing.Bitmap 32, 32
    $gfx = [System.Drawing.Graphics]::FromImage($bmp)
    $gfx.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $gfx.Clear([System.Drawing.Color]::Transparent)
    $gfx.FillEllipse((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb($r, $g, $b))), 2, 2, 28, 28)
    $gfx.DrawEllipse((New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(220, 20, 20, 20)), 2), 2, 2, 28, 28)
    $font = New-Object System.Drawing.Font 'Segoe UI', 13, ([System.Drawing.FontStyle]::Bold), ([System.Drawing.GraphicsUnit]::Pixel)
    $fmt  = New-Object System.Drawing.StringFormat
    $fmt.Alignment = 'Center'; $fmt.LineAlignment = 'Center'
    $gfx.DrawString('AI', $font, [System.Drawing.Brushes]::White, (New-Object System.Drawing.RectangleF 0, 1, 32, 32), $fmt)
    $gfx.Dispose()
    return [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
}

$StateColors = @{
    up      = @(39, 174, 96)
    partial = @(230, 140, 20)
    busy    = @(52, 120, 219)
    down    = @(120, 128, 136)
}
$Icons = @{}
foreach ($k in $StateColors.Keys) { $c = $StateColors[$k]; $Icons[$k] = New-DotIcon $c[0] $c[1] $c[2] }

# Engines: built-in defaults, overridable by the config's "engines" block.
$DefaultEngines = [ordered]@{
    unsloth = @{ label = 'Unsloth Studio (llama.cpp)'; icon = 'C:\Unsloth\unsloth-studio.exe'; letter = 'U'; color = @(16, 120, 90) }
    strata  = @{ label = 'Strata';                     icon = 'C:\Strata\strata-desktop.exe';  letter = 'S'; color = @(110, 70, 190) }
    llamacpp = @{ label = 'llama.cpp (Vulkan)';        icon = $null;                           letter = 'L'; color = @(200, 90, 30) }
}

function Get-EngineId($model) { if ($model.backend) { ([string]$model.backend).ToLower() } else { 'unsloth' } }

function Get-EngineInfo($cfg, [string]$id) {
    $d = if ($DefaultEngines.Contains($id)) { $DefaultEngines[$id] } else { @{ label = $id; icon = $null; letter = $id.Substring(0, 1).ToUpper(); color = @(90, 90, 90) } }
    $info = @{ id = $id; label = $d.label; icon = $d.icon; letter = $d.letter; color = $d.color }
    $o = if ($cfg -and $cfg.engines) { $cfg.engines.$id } else { $null }
    if ($o) { foreach ($k in 'label', 'icon', 'letter') { if ($o.$k) { $info[$k] = [string]$o.$k } } }
    return $info
}

# A square bitmap from an icon source (.exe/.dll/.ico via the shell's icon, or an image file),
# or a coloured letter badge when there is none. Cached per source and size.
$script:imgCache = @{}
function Get-SourceImage([string]$src, [string]$letter, $color, [int]$size) {
    $key = "$src|$letter|$size"
    if ($script:imgCache.ContainsKey($key)) { return $script:imgCache[$key] }
    $raw = $null
    if ($src -and (Test-Path -LiteralPath $src)) {
        try {
            if ($src -match '\.(png|jpe?g|bmp|gif)$') { $raw = [System.Drawing.Image]::FromFile($src) }
            elseif ($src -match '\.ico$') { $raw = (New-Object System.Drawing.Icon $src, 256, 256).ToBitmap() }
            else { $raw = [System.Drawing.Icon]::ExtractAssociatedIcon($src).ToBitmap() }
        } catch { $raw = $null }
    }
    $bmp = New-Object System.Drawing.Bitmap $size, $size
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = 'AntiAlias'; $g.InterpolationMode = 'HighQualityBicubic'; $g.PixelOffsetMode = 'HighQuality'
    $g.Clear([System.Drawing.Color]::Transparent)
    if ($raw) {
        $g.DrawImage($raw, 0, 0, $size, $size)
        $raw.Dispose()
    } else {
        $brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb($color[0], $color[1], $color[2]))
        $r = [int][Math]::Max(2, $size / 5)
        $path = New-Object System.Drawing.Drawing2D.GraphicsPath
        $w = $size - 1
        $path.AddArc(0, 0, 2 * $r, 2 * $r, 180, 90); $path.AddArc($w - 2 * $r, 0, 2 * $r, 2 * $r, 270, 90)
        $path.AddArc($w - 2 * $r, $w - 2 * $r, 2 * $r, 2 * $r, 0, 90); $path.AddArc(0, $w - 2 * $r, 2 * $r, 2 * $r, 90, 90)
        $path.CloseFigure()
        $g.FillPath($brush, $path)
        $font = New-Object System.Drawing.Font 'Segoe UI', ([float]($size * 0.62)), ([System.Drawing.FontStyle]::Bold), ([System.Drawing.GraphicsUnit]::Pixel)
        $fmt = New-Object System.Drawing.StringFormat
        $fmt.Alignment = 'Center'; $fmt.LineAlignment = 'Center'
        $g.DrawString($letter, $font, [System.Drawing.Brushes]::White, (New-Object System.Drawing.RectangleF 0, 0, $size, $size), $fmt)
    }
    $g.Dispose()
    $script:imgCache[$key] = $bmp
    return $bmp
}

function Get-EngineImage($cfg, [string]$engineId, [int]$size = 16, [string]$override = $null) {
    $e = Get-EngineInfo $cfg $engineId
    $src = if ($override) { $override } else { $e.icon }
    return Get-SourceImage $src $e.letter $e.color $size
}

# Tray icon while a model is known to be running: the engine's icon with the status dot in the corner.
$script:trayCache = @{}
$PlodderIcons = 'D:\Code\_harness\dashboard\icons'
function Get-EngineTrayIcon($cfg, [string]$engineId, [string]$stateKey, [string]$override = $null) {
    $key = "$engineId|$stateKey|$override"
    if ($script:trayCache.ContainsKey($key)) { return $script:trayCache[$key] }
    # Plodder's face for this state; the engine's icon only if the Plodder icons are missing.
    $face = Join-Path $PlodderIcons "tray-$stateKey.png"
    $base = if (Test-Path -LiteralPath $face) { Get-SourceImage $face 'P' @(112, 88, 255) 32 } else { Get-EngineImage $cfg $engineId 32 $override }
    $bmp = New-Object System.Drawing.Bitmap 32, 32
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = 'AntiAlias'
    $g.Clear([System.Drawing.Color]::Transparent)
    $g.DrawImage($base, 0, 0, 32, 32)
    $c = $StateColors[$stateKey]
    # Top right: the empty corner of Plodder's tile (bottom right would cover the face).
    $g.FillEllipse((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb($c[0], $c[1], $c[2]))), 20, 1, 11, 11)
    $g.DrawEllipse((New-Object System.Drawing.Pen ([System.Drawing.Color]::White), 1.5), 20, 1, 11, 11)
    $g.Dispose()
    $icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
    $script:trayCache[$key] = $icon
    return $icon
}

# --- state --------------------------------------------------------------------------

function Read-Config {
    try { return (Get-Content $ConfigPath -Raw | ConvertFrom-Json) } catch { return $null }
}

function Test-Port([int]$port) {
    $tcp = New-Object System.Net.Sockets.TcpClient
    try {
        $t = $tcp.ConnectAsync('127.0.0.1', $port)
        if (-not $t.Wait(800)) { return $false }
        return -not $t.IsFaulted
    } catch { return $false } finally { $tcp.Dispose() }
}

function Get-StackState {
    $cfg   = Read-Config
    $uPort = if ($cfg -and $cfg.unslothPort)  { [int]$cfg.unslothPort }  else { 8888 }
    $oPort = if ($cfg -and $cfg.opencodePort) { [int]$cfg.opencodePort } else { 4096 }
    $runId = $null; $runName = $null; $runModel = $null
    $llama = Get-CimInstance Win32_Process -Filter "Name = 'llama-server.exe'" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($llama) {
        $cl = [string]$llama.CommandLine
        $alias = if ($cl -match '--alias\s+("([^"]+)"|(\S+))') { if ($matches[2]) { $matches[2] } else { $matches[3] } } else { '' }
        # Same rule as start_llm_remote.ps1: the executable says whether this is a llamacpp entry (its "exe") or an Unsloth one.
        $exePath = [string]$llama.ExecutablePath
        $direct = $cfg -and [bool]($cfg.models | Where-Object { (Get-EngineId $_) -eq 'llamacpp' -and $_.exe -and $exePath -eq [string]$_.exe })
        $entry = if ($cfg) { $cfg.models | Where-Object {
            $b = Get-EngineId $_
            ($(if ($direct) { $b -eq 'llamacpp' -and $exePath -eq [string]$_.exe } else { $b -eq 'unsloth' })) -and
            (($_.path -and $cl -match [regex]::Escape([string]$_.path)) -or ($_.repo -eq $alias -and (-not $_.variant -or $cl -match [regex]::Escape($_.variant))))
        } | Select-Object -First 1 }
        $runModel = $entry
        $runId   = if ($entry) { $entry.id } else { $null }
        $runName = if ($entry) { $entry.name } else { "unknown model ($alias)" }
    }
    $api = Test-Port $uPort
    $oc  = Test-Port $oPort
    # Strata models ("backend": "strata") count as running when their port answers.
    $strataUp = $false
    if (-not $llama -and $cfg) {
        foreach ($m in @($cfg.models | Where-Object { $_.backend -eq 'strata' })) {
            if (Test-Port ([int]$m.port)) { $strataUp = $true; $runId = $m.id; $runName = $m.name; $runModel = $m; break }
        }
    }
    [pscustomobject]@{
        Config      = $cfg
        ApiUp       = ($api -or $strataUp)
        ModelUp     = (($api -and [bool]$llama) -or $strataUp)
        OpencodeUp  = $oc
        RunningId   = $runId
        RunningName = $runName
        RunningModel = $runModel
    }
}

$script:busy  = $null      # @{ Process; Label }
$script:state = $null

function Get-StateKey($s) {
    if ($script:busy) { return 'busy' }
    if ($s.ModelUp -and $s.OpencodeUp) { return 'up' }
    if ($s.ApiUp -or $s.ModelUp -or $s.OpencodeUp) { return 'partial' }
    return 'down'
}

function Get-StatusText($s) {
    $model = if ($s.ModelUp) { "Model: $($s.RunningName)" } elseif ($s.ApiUp) { 'Model: API up, no model loaded' } else { 'Model: stopped' }
    $oc    = if ($s.OpencodeUp) { 'OpenCode service: running' } else { 'OpenCode service: stopped' }
    $b     = if ($script:busy) { "`n$($script:busy.Label)..." } else { '' }
    return "$model`n$oc$b"
}

function Update-Tray {
    $script:state = Get-StackState
    $key = Get-StateKey $script:state
    $rm = $script:state.RunningModel
    $eid = if ($rm) { Get-EngineId $rm } else { 'none' }
    $notify.Icon = if (Test-Path -LiteralPath (Join-Path $PlodderIcons "tray-$key.png")) { Get-EngineTrayIcon $script:state.Config $eid $key } elseif ($rm -and $key -ne 'down') { Get-EngineTrayIcon $script:state.Config $eid $key ([string]$rm.icon) } else { $Icons[$key] }
    $tip = switch ($key) {
        'up'      { "Plodder: $($script:state.RunningName)" }
        'busy'    { "Plodder: $($script:busy.Label)..." }
        'partial' { 'Plodder: partly running' }
        default   { 'Plodder: stopped' }
    }
    if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 60) + '...' }
    $notify.Text = $tip
}

# --- actions ------------------------------------------------------------------------

function Show-Balloon([string]$title, [string]$text, [string]$kind = 'Info') {
    $notify.BalloonTipTitle = $title
    $notify.BalloonTipText  = $text
    $notify.BalloonTipIcon  = $kind
    $notify.ShowBalloonTip(5000)
}

function Invoke-StackAction([string[]]$stackArgs, [string]$label) {
    if ($script:busy) { Show-Balloon 'Plodder' "Still busy: $($script:busy.Label)" 'Warning'; return }
    $argLine = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" {1}' -f $StackScript, ($stackArgs -join ' ')
    $cmd = 'powershell.exe {0} > "{1}" 2>&1' -f $argLine, $TrayLog
    # Run through cmd so the child's whole output lands in tray-last-action.log.
    $p = Start-Process -FilePath 'cmd.exe' -ArgumentList ('/c ' + $cmd) -WindowStyle Hidden -PassThru
    $script:busy = @{ Process = $p; Label = $label }
    Show-Balloon 'Plodder' "$label..."
    Update-Tray
}

function Complete-BusyAction {
    if (-not $script:busy -or -not $script:busy.Process.HasExited) { return }
    $label = $script:busy.Label
    $code  = $script:busy.Process.ExitCode
    $script:busy = $null
    Update-Tray
    if ($code -eq 0) {
        Show-Balloon 'Plodder' ("Done: $label`n" + (Get-StatusText $script:state))
    } else {
        $last = (Get-Content $TrayLog -ErrorAction SilentlyContinue | Where-Object { $_ -match 'ERROR|failed|Timed out|did not' } | Select-Object -Last 1)
        Show-Balloon 'Plodder: failed' ("$label failed. $last`nClick here or use Open log.") 'Error'
    }
}

function Open-File([string]$path) {
    if (Test-Path $path) { Start-Process notepad.exe -ArgumentList ('"{0}"' -f $path) }
}

# --- menu ---------------------------------------------------------------------------

$menu = New-Object System.Windows.Forms.ContextMenuStrip

function Add-Item([string]$text, [scriptblock]$onClick, [bool]$enabled = $true, $tag = $null) {
    $it = New-Object System.Windows.Forms.ToolStripMenuItem $text
    $it.Enabled = $enabled
    $it.Tag = $tag
    if ($onClick) { $it.add_Click($onClick) }
    [void]$menu.Items.Add($it)
    return $it
}

function Build-Menu {
    $menu.Items.Clear()
    $s = Get-StackState
    $script:state = $s
    $busy = [bool]$script:busy

    $head = Add-Item ((Get-StatusText $s) -replace "`n", '  |  ') $null $false
    $head.Font = New-Object System.Drawing.Font $head.Font, ([System.Drawing.FontStyle]::Bold)
    [void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

    if (-not $s.Config) {
        [void](Add-Item "Cannot read llm-stack.json" $null $false)
    } else {
        # One group per engine, in the order engines first appear in the config.
        # "hidden": true keeps a model in the stack (so it is still detected and stopped) but off the menu,
        # unless it is the one running.
        $shown = @($s.Config.models | Where-Object { -not $_.hidden -or ($s.ModelUp -and $s.RunningId -eq $_.id) })
        $engineIds = @($shown | ForEach-Object { Get-EngineId $_ } | Select-Object -Unique)
        $first = $true
        foreach ($eid in $engineIds) {
            if (-not $first) { [void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) }
            $first = $false
            $einfo = Get-EngineInfo $s.Config $eid
            # A label, not a disabled item, so the engine icon is not greyed out.
            $hdr = New-Object System.Windows.Forms.ToolStripLabel $einfo.label
            $hdr.Image = Get-EngineImage $s.Config $eid 16
            $hdr.ForeColor = [System.Drawing.Color]::FromArgb(90, 90, 90)
            $hdr.Font = New-Object System.Drawing.Font $menu.Font, ([System.Drawing.FontStyle]::Bold)
            [void]$menu.Items.Add($hdr)
            foreach ($m in @($shown | Where-Object { (Get-EngineId $_) -eq $eid })) {
                $isRunning = $s.ModelUp -and $s.RunningId -eq $m.id
                $text = if ($isRunning) { "$($m.name)  (running)" } else { "Start $($m.name)" }
                $it = Add-Item $text {
                    param($sender, $e)
                    Invoke-StackAction @('-Direct', '-Model', $sender.Tag.id) ("Starting $($sender.Tag.name)")
                } (-not $busy -and -not $isRunning) $m
                $it.Image = Get-EngineImage $s.Config $eid 16 ([string]$m.icon)
                $it.Checked = $isRunning
            }
        }
    }
    [void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

    if ($s.ModelUp -and $s.RunningId) {
        $rid = $s.RunningId
        [void](Add-Item 'Restart current model' {
            param($sender, $e)
            Invoke-StackAction @('-Direct', '-Restart', '-Model', $sender.Tag) 'Restarting the model'
        } (-not $busy) $rid)
    }
    [void](Add-Item 'Stop stack' { Invoke-StackAction @('-Stop') 'Stopping the stack' } (-not $busy -and ($s.ApiUp -or $s.ModelUp -or $s.OpencodeUp)))
    [void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

    # Harness dashboard (task HarnessDashboard). Local address: no tailnet hop on the PC itself.
    $dashUp = Test-Port 4097
    [void](Add-Item ($(if ($dashUp) { 'Open Plodder' } else { 'Open Plodder (not running)' })) { Start-Process 'http://127.0.0.1:4097/' } $dashUp)
    [void](Add-Item 'Status' { Update-Tray; Show-Balloon 'Plodder' (Get-StatusText $script:state) })
    [void](Add-Item 'Edit models (llm-stack.json)' { Open-File $ConfigPath })
    [void](Add-Item 'Open log' { Open-File $LogFile })
    [void](Add-Item 'Open logs folder' { Start-Process explorer.exe -ArgumentList ('"{0}"' -f $LogDir) })
    [void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
    [void](Add-Item 'Exit tray (stack keeps running)' {
        $notify.Visible = $false
        [System.Windows.Forms.Application]::Exit()
    })
}

$menu.add_Opening({
    param($sender, $e)
    Build-Menu
    $e.Cancel = $false   # an empty strip cancels Opening by default
})

# --- self-test (no desktop needed) ---------------------------------------------------

if ($SelfTest) {
    $out = Join-Path $LogDir 'tray-preview'
    New-Item -ItemType Directory -Force -Path $out | Out-Null
    Build-Menu
    foreach ($it in $menu.Items) {
        $kind = $it.GetType().Name -replace '^ToolStrip', ''
        $img = if ($it.Image) { "img $($it.Image.Width)x$($it.Image.Height)" } else { '' }
        "{0,-10} {1,-6} {2,-10} {3}" -f $kind, ($(if ($it.Enabled) { 'on' } else { 'off' })), $img, $it.Text
    }
    $cfg = Read-Config
    $n = 0
    foreach ($eid in @($cfg.models | ForEach-Object { Get-EngineId $_ } | Select-Object -Unique)) {
        (Get-EngineImage $cfg $eid 16).Save((Join-Path $out "menu-$eid.png"))
        foreach ($k in 'up', 'busy', 'partial', 'down') { (Get-EngineTrayIcon $cfg $eid $k).ToBitmap().Save((Join-Path $out "tray-$eid-$k.png")); $n++ }
    }
    foreach ($k in $Icons.Keys) { $Icons[$k].ToBitmap().Save((Join-Path $out "tray-plain-$k.png")); $n++ }
    # A mock of the open menu, drawn off-screen.
    $menu.Show(-4000, -4000); $menu.Refresh()
    $bmp = New-Object System.Drawing.Bitmap $menu.Width, $menu.Height
    $menu.DrawToBitmap($bmp, (New-Object System.Drawing.Rectangle 0, 0, $menu.Width, $menu.Height))
    $bmp.Save((Join-Path $out 'menu.png')); $menu.Close()
    "saved $n tray icons, menu icons and menu.png to $out"
    exit 0
}

# --- tray icon ----------------------------------------------------------------------

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.ContextMenuStrip = $menu
$notify.Icon = $Icons.down
$notify.Text = 'Plodder'
$notify.Visible = $true
$notify.add_DoubleClick({ Update-Tray; Show-Balloon 'Plodder' (Get-StatusText $script:state) })
$notify.add_BalloonTipClicked({ if ($notify.BalloonTipIcon -eq 'Error') { Open-File $TrayLog } })

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 3000
$script:tick = 0
$timer.add_Tick({
    Complete-BusyAction
    $script:tick++
    # Poll every 3 s while busy, every 15 s otherwise.
    if ($script:busy -or ($script:tick % 5 -eq 0)) { Update-Tray }
})
$timer.Start()

Update-Tray
[System.Windows.Forms.Application]::Run()
$timer.Stop()
$notify.Dispose()
$mutex.ReleaseMutex()
