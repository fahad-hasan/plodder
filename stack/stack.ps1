# stack.ps1: starts, restarts or stops Plodder's model stack from stack.json (plan 2026-12-19-plodder-takeover-plan,
# Task 6; replaces start_llm_remote.ps1, Strata only). Idempotent:
#   1. the Strata model  - stack.json's model: a Strata preset, started as Strata set it up
#   2. OpenCode service  - on http://127.0.0.1:<ports.opencode>, its "strata" provider written from stack.json
#   3. Tailscale serve   - the tailnet -> OpenCode (stack.json tailscaleServe)
# Then prints the status of all three. Nothing restarts that is already right, unless -Action Restart.
#
# An SSH session on this PC is elevated and its children die on disconnect, so outside the desktop session this
# script never starts the stack itself: it triggers the scheduled task LocalLLMStack, which reruns it with -Worker in
# the logged-in desktop session, non-elevated, and follows its log. -Direct starts in this process (the tray and the
# queue's jobs already run in the desktop session).
#
# Usage:
#   stack.ps1                              start the default model (or keep the running one)
#   stack.ps1 -Action Start -Model <id>    start that model (swaps if another is loaded)
#   stack.ps1 -Action Restart [-Model <id>]  reload even if it is loaded (after editing stack.json); no -Model: the default
#   stack.ps1 -Action Stop                 stop the model only; OpenCode and the dashboard stay up
#   stack.ps1 -Action StartApp | StopApp   the UI: OpenCode, its tailnet address and the dashboard; never the model
#   stack.ps1 -Action Status | List        print status / the models
# A Start or Restart checks stack.json first (a problem stops it, with one line per problem) and afterwards commits
# stack.json to its own history repo, data\settings.git, if it changed ("stack.json: <changed keys>"), so git is the undo.
# Exit code: 0 when the stack ends in the requested state, 1 otherwise. Log: data\logs\llm-stack.log.

param(
    [ValidateSet('Start', 'Restart', 'Stop', 'StartApp', 'StopApp', 'Status', 'List')][string]$Action = 'Start',
    [string]$Model,
    [switch]$AutoStartAtLogon,
    [switch]$Worker,
    [switch]$Direct
)

. (Join-Path $PSScriptRoot 'Paths.ps1')
. (Join-Path $PSScriptRoot 'trim.ps1')
$env:BROWSER = 'none'   # dev servers (vite open: true) must not open tabs on the desktop (plan 2026-12-10-browser-none)
# Test browsers share the graphics card with the model: one at a time and only while there is room (gpu-share.cjs).
$gpuShare = Join-Path $PSScriptRoot 'gpu-share.cjs'
if ((Test-Path $gpuShare) -and "$env:NODE_OPTIONS" -notmatch 'gpu-share') {
    $env:NODE_OPTIONS = ("$env:NODE_OPTIONS --require ""$($gpuShare -replace '\\', '/')""").Trim()
    $env:PLODDER_CARD_LOG = Join-Path (Get-PlodderData) 'dashboard\history.jsonl'
}
$TaskName     = 'LocalLLMStack'
$DashboardTask = 'HarnessDashboard'
$LogDir       = Join-Path (Get-PlodderData) 'logs'
$LogFile      = Join-Path $LogDir 'llm-stack.log'
$RequestFile  = Join-Path $LogDir 'requested-model.txt'
$OpencodeJson = Join-Path $env:USERPROFILE '.config\opencode\opencode.json'

# --- config -----------------------------------------------------------------------

# stack.json after stack/cli.ts check passed; throws "stack.json: ..." with one line per problem otherwise.
function Read-Stack {
    try { Invoke-StackCli @('check') | Out-Null } catch { throw "stack.json has a problem; nothing was changed:`n$($_.Exception.Message)" }
    return (Get-Content (Join-Path (Get-PlodderRoot) 'stack.json') -Raw -Encoding UTF8 | ConvertFrom-Json)
}
function Get-ModelEntry([string]$id) {
    if (-not $id) { $id = $Stack.defaultModel }
    $m = $Stack.models | Where-Object { $_.id -eq $id } | Select-Object -First 1
    if (-not $m) { throw "Model '$id' is not in stack.json. Known: $(($Stack.models | ForEach-Object id) -join ', ')" }
    return $m
}
function Get-OpencodePort { if ($Stack.ports.opencode) { [int]$Stack.ports.opencode } else { 4096 } }
function Test-UseTailscale { return ($Stack.tailscaleServe -ne $false) }

# --- helpers ----------------------------------------------------------------------

function Test-TcpPort([int]$port) {
    $c = New-Object Net.Sockets.TcpClient
    try { $ok = $c.ConnectAsync('127.0.0.1', $port).Wait(1000); return ($ok -and $c.Connected) } catch { return $false } finally { $c.Dispose() }
}
function Wait-Until([scriptblock]$cond, [int]$seconds, [string]$note) {
    $deadline = (Get-Date).AddSeconds($seconds); $lastNote = Get-Date
    while ((Get-Date) -lt $deadline) {
        if (& $cond) { return $true }
        if ($note -and ((Get-Date) - $lastNote).TotalSeconds -ge 15) { $lastNote = Get-Date; Write-Host "  ... $note" -ForegroundColor DarkGray }
        Start-Sleep -Seconds 3
    }
    return [bool](& $cond)
}
function Stop-ProcessTree([int]$procId) { & taskkill.exe /PID $procId /T /F 2>&1 | Out-Null }

# --- Strata -----------------------------------------------------------------------
# Each model is a Strata profile (stack.json strataBase) on its port; models share one port, one runs at a time.

function Get-StrataModels {
    $seen = @{}; $out = @()
    foreach ($m in @($Stack.models)) { if ($m -and -not $seen.ContainsKey([string]$m.strataBase)) { $seen[[string]$m.strataBase] = $true; $out += $m } }
    return ,$out
}
# Get-StrataCmd (Strata's CLI) is in Paths.ps1, shared with presets.ps1.
function Invoke-Strata([string[]]$cliArgs) {
    $env:PYTHONIOENCODING = 'utf-8'
    $out = & (Get-StrataCmd) @cliArgs 2>&1 | Out-String
    return [pscustomobject]@{ Code = $LASTEXITCODE; Out = $out.Trim() }
}
function Get-StrataState($entry) {
    # 'ready', 'stopped', ... as `strata runtime status` reports it; '' if it cannot tell.
    $r = Invoke-Strata @('runtime', 'status', '--profile', [string]$entry.strataBase, '--output', 'json')
    try { return [string](($r.Out -split "`n" | Select-Object -Last 1) | ConvertFrom-Json).state } catch { return '' }
}
# The loaded model: @{ Id; Name; Port }, or $null. Models share a port, so Strata's own state says which profile is
# up; when it cannot be read, the first model on the open port.
function Get-RunningModel {
    $sms = Get-StrataModels
    foreach ($m in $sms) {
        if (-not (Test-TcpPort ([int]$m.port))) { continue }
        $onPort = @($sms | Where-Object { [int]$_.port -eq [int]$m.port })
        $hit = $onPort | Where-Object { (Get-StrataState $_) -notin @('stopped', '') } | Select-Object -First 1
        if (-not $hit) { $hit = $m }
        return [pscustomobject]@{ Id = $hit.id; Name = $hit.name; Port = [int]$hit.port }
    }
    return $null
}
function Stop-Strata {
    foreach ($m in (Get-StrataModels)) {
        # Strata's own state decides (models share a port); the port only when the state is unreadable.
        $st = Get-StrataState $m
        if ($st -eq 'stopped' -or ($st -eq '' -and -not (Test-TcpPort ([int]$m.port)))) { continue }
        Write-Host "Strata: stopping $($m.name)..." -ForegroundColor Yellow
        $r = Invoke-Strata @('runtime', 'stop', '--profile', [string]$m.strataBase)
        if (-not (Wait-Until { -not (Test-TcpPort ([int]$m.port)) } 90 '')) { throw "Strata: $($m.name) still serving on port $($m.port) after stop:`n$($r.Out)" }
        Write-Host "Strata: stopped $($m.name)" -ForegroundColor Green
    }
}
function Start-Strata($entry, [bool]$force) {
    $running = Get-RunningModel
    if (-not $force -and $running -and $running.Id -eq $entry.id) { Write-Host "Strata: already running $($entry.name)" -ForegroundColor Green; return }
    # Check the model first, writing nothing: a model stack.json cannot start refuses the start here, while the
    # running model still runs.
    [void](Invoke-StackCli @('apply', [string]$entry.id, '--dry'))
    Stop-Strata
    # OpenCode's fragment for this model. Strata's launch files are Strata's own (its preset); nothing here edits
    # them (plan 2026-12-20-strata-standard-setup).
    Invoke-StackCli @('apply', [string]$entry.id) | ForEach-Object { Write-Host "  stack: $_" -ForegroundColor $(if ($_ -like 'note:*') { 'Yellow' } else { 'DarkGray' }) }
    # Working sets grown with uptime would shrink the RAM copy Strata sizes at start (stack\trim.ps1).
    Write-Host (Invoke-RamTrim) -ForegroundColor DarkGray
    Write-Host "Strata: starting $($entry.name) (profile $($entry.strataBase), port $($entry.port)); a cold start can take 10-15 minutes..." -ForegroundColor Yellow
    $r = Invoke-Strata @('runtime', 'start', '--profile', [string]$entry.strataBase)
    if ($r.Out) { $r.Out -split "`n" | Select-Object -Last 15 | ForEach-Object { Write-Host "  strata: $_" -ForegroundColor DarkGray } }
    if ($r.Code -ne 0) { throw "strata runtime start failed (exit $($r.Code))" }
    if (-not (Wait-Until { Test-TcpPort ([int]$entry.port) } 1500 'waiting for the Strata server')) {
        throw "Strata did not come up on port $($entry.port) (see strata runtime status --profile $($entry.strataBase))"
    }
    if (-not (Wait-Until { (Invoke-Strata @('runtime', 'verify', '--profile', [string]$entry.strataBase)).Code -eq 0 } 1500 'waiting for the Strata engine to answer')) {
        throw "Strata is listening on port $($entry.port) but did not pass strata runtime verify"
    }
    Write-Host "Strata: $($entry.name) serving on port $($entry.port)" -ForegroundColor Green
}

# --- OpenCode, Tailscale ----------------------------------------------------------

function Test-OpencodeRunning { return (Test-TcpPort (Get-OpencodePort)) }   # `opencode service status` exits 0 when stopped
function Get-TailscaleServeStatus {
    $out = & tailscale serve status 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) { throw "tailscale serve status failed (is the Tailscale client running?):`n$out" }
    return $out
}
function Test-TailscaleServing { try { return (Get-TailscaleServeStatus) -match ":$(Get-OpencodePort)\b" } catch { return $false } }
function Set-JsonProperty($obj, [string]$name, $value) {
    if ($obj.PSObject.Properties[$name]) { $obj.$name = $value } else { $obj | Add-Member -NotePropertyName $name -NotePropertyValue $value }
}

# opencode.json from stack.json (stack/cli.ts opencode): the "strata" provider whole (the default model as "local"
# with its variants), the default and small model, and the local agents' variants. Other local providers (a
# localhost baseURL) are removed: Strata is the only local backend. An agent left on a local model stack.json no
# longer names runs on the plain default model. Returns $true when the file changed (OpenCode needs a restart).
function Sync-OpencodeConfig([string]$modelId) {
    # The started model's fragment: its port, limits and the name Strata serves it under (the default model without one).
    $frag = (Invoke-StackCli (@('opencode') + @($modelId | Where-Object { $_ }))) -join "`n" | ConvertFrom-Json
    $before = if (Test-Path $OpencodeJson) { [IO.File]::ReadAllText($OpencodeJson, [Text.Encoding]::UTF8) } else { '{ "$schema": "https://opencode.ai/config.json" }' }
    $oc = $before | ConvertFrom-Json
    if (-not $oc.PSObject.Properties['provider']) { Set-JsonProperty $oc 'provider' ([pscustomobject]@{}) }
    $local = @('strata')
    foreach ($p in @($oc.provider.PSObject.Properties)) {
        if ($p.Name -ne 'strata' -and [string]$p.Value.options.baseURL -match '^https?://(localhost|127\.0\.0\.1)[:/]') { $oc.provider.PSObject.Properties.Remove($p.Name); $local += $p.Name }
    }
    Set-JsonProperty $oc.provider 'strata' $frag.provider.strata
    $isLocal = { param($ref) $ref -and ($local -contains ([string]$ref -split '/', 2)[0]) }
    Set-JsonProperty $oc 'model' $frag.model
    # Title/summary generation (small_model) must hit the loaded model too, or it fails.
    if (-not $oc.PSObject.Properties['small_model'] -or (& $isLocal $oc.small_model)) { Set-JsonProperty $oc 'small_model' $frag.model }
    if ($oc.PSObject.Properties['agents']) {
        foreach ($a in $oc.agents.PSObject.Properties) {
            $want = $frag.agents.PSObject.Properties[$a.Name]
            if ($want) { Set-JsonProperty $a.Value 'model' ([string]$want.Value) }
            elseif ($a.Value.PSObject.Properties['model'] -and (& $isLocal $a.Value.model)) { $a.Value.PSObject.Properties.Remove('model') }
        }
    }
    $after = $oc | ConvertTo-Json -Depth 30
    if (($before | ConvertFrom-Json | ConvertTo-Json -Depth 30) -eq $after) { return $false }
    $backup = "$OpencodeJson.bak-llmstack"
    if ((Test-Path $OpencodeJson) -and -not (Test-Path $backup)) { Copy-Item $OpencodeJson $backup }
    # UTF-8 without BOM: PowerShell 5.1's -Encoding UTF8 adds a BOM, which JSON parsers can reject.
    [IO.File]::WriteAllText($OpencodeJson, $after, (New-Object Text.UTF8Encoding $false))
    [IO.File]::WriteAllText("$OpencodeJson.PLODDER.txt", "In opencode.json, provider.strata, model, small_model (when it was local) and the local agents' models are written from Plodder's stack.json each time a model starts. Change them in stack.json; edits here are replaced.`r`n", (New-Object Text.UTF8Encoding $false))
    Write-Host "OpenCode config: updated $OpencodeJson (model $($frag.model))" -ForegroundColor DarkGray
    return $true
}

# OpenCode reads opencode.json only when it starts, so a config written since (opencode\apply-config.ps1: agents,
# tools) needs a restart as well; a start time that cannot be read changes nothing.
function Get-OpencodeStartTime {
    try {
        $owner = (Get-NetTCPConnection -LocalPort (Get-OpencodePort) -State Listen -ErrorAction Stop | Select-Object -First 1).OwningProcess
        return (Get-Process -Id $owner -ErrorAction Stop).StartTime
    } catch { return $null }
}
function Test-OpencodeConfigNewer($started) {
    return [bool]($started -and (Test-Path $OpencodeJson) -and ((Get-Item $OpencodeJson).LastWriteTime -gt $started))
}

# The UI (OpenCode, its tailnet address, the dashboard) and the engine (the model) start and stop on their own
# (plan 2026-12-22-model-separate-from-plodder). OpenCode first: it is up even when the model fails to start.
function Start-Stack($entry, [bool]$force) {
    Start-Opencode
    Start-Strata $entry $force
    $configChanged = Sync-OpencodeConfig ([string]$entry.id)
    if ($configChanged -or (Test-OpencodeConfigNewer (Get-OpencodeStartTime))) {
        # This runs in the desktop session (the LocalLLMStack task or -Direct), never as an SSH child.
        Write-Host "OpenCode service: restarting to pick up the new config..." -ForegroundColor Yellow
        & opencode service restart 2>&1 | Out-Null
        if (-not (Wait-Until { Test-OpencodeRunning } 30 '')) { throw "OpenCode service did not come back at http://127.0.0.1:$(Get-OpencodePort)" }
        Write-Host "OpenCode service: restarted" -ForegroundColor Green
    }
    Save-StackCommit
}

function Start-Opencode {
    $url = "http://127.0.0.1:$(Get-OpencodePort)"
    if (Test-OpencodeRunning) { Write-Host "OpenCode service: already running at $url" -ForegroundColor Green }
    else {
        Write-Host "OpenCode service: not running - starting..." -ForegroundColor Yellow
        $startOut = & opencode service start 2>&1 | Out-String
        if ($LASTEXITCODE -ne 0) { throw "opencode service start failed (exit code $LASTEXITCODE):`n$startOut" }
        if (-not (Wait-Until { Test-OpencodeRunning } 30 '')) { throw "Timed out waiting for OpenCode service at $url" }
        Write-Host "OpenCode service: started at $url" -ForegroundColor Green
    }
    if (Test-UseTailscale) {
        $port = Get-OpencodePort
        if (Test-TailscaleServing) { Write-Host "Tailscale serve: already serving port $port on the tailnet" -ForegroundColor Green }
        else {
            Write-Host "Tailscale serve: not serving port $port - starting..." -ForegroundColor Yellow
            # --bg persists the config and returns; without it `tailscale serve` blocks forever.
            $serveOut = & tailscale serve --bg $port 2>&1 | Out-String
            # Said, not thrown: a logged-out Tailscale must not keep the model or the dashboard from starting.
            if ($LASTEXITCODE -ne 0) { Write-Host "ERROR: tailscale serve $port failed (exit code $LASTEXITCODE): $("$serveOut".Trim())" -ForegroundColor Red }
            else { Write-Host "Tailscale serve: now serving port $port on the tailnet" -ForegroundColor Green }
        }
    }
}
function Stop-Opencode {
    $port = Get-OpencodePort
    if (Test-OpencodeRunning) {
        & opencode service stop 2>&1 | Out-Null
        if (-not (Wait-Until { -not (Test-OpencodeRunning) } 20 '')) {
            $l = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1   # the process that owns the port
            if ($l) { Stop-ProcessTree $l.OwningProcess }
        }
        if (Test-OpencodeRunning) { throw "OpenCode service: still running after stop attempt" }
        Write-Host "OpenCode service: stopped" -ForegroundColor Green
    } else { Write-Host "OpenCode service: already stopped" -ForegroundColor Green }
    if ((Test-UseTailscale) -and (Test-TailscaleServing)) {
        # --set-path=/: only OpenCode's route. Without it `off` removes every route on 443 (and asks first when there are more).
        & tailscale serve --https=443 --set-path=/ off 2>&1 | Out-Null
        if (Test-TailscaleServing) { Write-Host "Tailscale serve: still serving port $port" -ForegroundColor Red } else { Write-Host "Tailscale serve: stopped" -ForegroundColor Green }
    }
}

# The dashboard is its own scheduled task (Setup.ps1). Only its server process is stopped: the games it started run on.
function Get-DashboardPort { if ($Stack.ports.dashboard) { [int]$Stack.ports.dashboard } else { 4097 } }
function Test-DashboardRunning { return (Test-TcpPort (Get-DashboardPort)) }
function Start-Dashboard {
    if (Test-DashboardRunning) { Write-Host "Dashboard: already running" -ForegroundColor Green; return }
    Start-ScheduledTask -TaskName $DashboardTask
    if (-not (Wait-Until { Test-DashboardRunning } 45 '')) { throw "Dashboard: not up after 45 s, see data\logs\dashboard.log" }
    Write-Host "Dashboard: started" -ForegroundColor Green
}
function Stop-Dashboard {
    Stop-ScheduledTask -TaskName $DashboardTask -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "Name = 'opencode.exe' OR Name = 'bun.exe'" | Where-Object { $_.CommandLine -match 'dashboard\\server\.ts' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    if (-not (Wait-Until { -not (Test-DashboardRunning) } 15 '')) { throw "Dashboard: still running after stop attempt" }
    Write-Host "Dashboard: stopped" -ForegroundColor Green
}
function Start-App { Start-Opencode; Start-Dashboard }
function Stop-App { try { Stop-Dashboard } finally { Stop-Opencode } }
function Test-AppUp { return (Test-OpencodeRunning) -and (Test-DashboardRunning) -and (-not (Test-UseTailscale) -or (Test-TailscaleServing)) }
function Test-AppDown { return -not (Test-OpencodeRunning) -and -not (Test-DashboardRunning) }
function Test-StackUp([string]$modelId) {
    $running = Get-RunningModel
    if (-not $running -or ($modelId -and $running.Id -ne $modelId)) { return $false }
    if (-not (Test-OpencodeRunning)) { return $false }
    if ((Test-UseTailscale) -and -not (Test-TailscaleServing)) { return $false }
    return $true
}

# --- stack.json in git --------------------------------------------------------------

# The key paths that differ between two stack.json texts: "defaultModel", "models.<id>.name", "models.<id>" for a
# model added or removed, "agents" for any agent change. Sorted.
function Get-StackChange([string]$Old, [string]$New) {
    $a = $Old.TrimStart([char]0xFEFF) | ConvertFrom-Json; $b = $New.TrimStart([char]0xFEFF) | ConvertFrom-Json; $out = @()
    $flat = { param($v) if ($null -eq $v) { '' } else { $v | ConvertTo-Json -Depth 20 -Compress } }
    $keys = @(@($a.PSObject.Properties.Name) + @($b.PSObject.Properties.Name) | Sort-Object -Unique)
    foreach ($k in $keys) {
        if ($k -eq 'models') {
            $ma = @{}; foreach ($m in @($a.models)) { $ma[[string]$m.id] = $m }
            $mb = @{}; foreach ($m in @($b.models)) { $mb[[string]$m.id] = $m }
            foreach ($id in @(@($ma.Keys) + @($mb.Keys) | Sort-Object -Unique)) {
                if (-not $ma.ContainsKey($id) -or -not $mb.ContainsKey($id)) { $out += "models.$id"; continue }
                $fk = @(@($ma[$id].PSObject.Properties.Name) + @($mb[$id].PSObject.Properties.Name) | Sort-Object -Unique)
                foreach ($f in $fk) { if ((& $flat $ma[$id].$f) -ne (& $flat $mb[$id].$f)) { $out += "models.$id.$f" } }
            }
        } elseif ((& $flat $a.$k) -ne (& $flat $b.$k)) { $out += $k }
    }
    return @($out | Sort-Object)
}
function Get-GitExe {
    $g = Get-Command git -ErrorAction SilentlyContinue
    if ($g) { return $g.Source }
    foreach ($p in "$env:ProgramFiles\Git\cmd\git.exe", "${env:ProgramFiles(x86)}\Git\cmd\git.exe") { if (Test-Path $p) { return $p } }
    return $null
}
# stack.json's history: its own small git repo, data\settings.git (stack.json is the user's file, not in Plodder's
# repo since plan 2026-12-21-plodder-public-plan). Each Start/Restart that finds the file changed commits it there:
# "stack.json: <changed keys>". A fixed local identity, so no git setup is needed; the repo is never pushed.
# Returns git's leading arguments for that repo ($null without git); creates the repo on first use.
function Get-SettingsGit {
    $git = Get-GitExe; if (-not $git) { return $null }
    $sg = Join-Path (Get-PlodderData) 'settings.git'
    if (-not (Test-Path -LiteralPath (Join-Path $sg 'HEAD'))) {
        New-Item -ItemType Directory $sg -Force | Out-Null
        & $git --git-dir $sg init -q 2>&1 | Out-Null
        & $git --git-dir $sg config user.name 'Plodder'; & $git --git-dir $sg config user.email 'plodder@localhost'
    }
    # -C: stack.json is named from the Plodder folder whatever the current folder (the tray runs from stack\).
    # safe.directory: the SSH session is elevated and the tray is not, so either may own data\settings.git.
    $root = Get-PlodderRoot
    return @('-c', ('safe.directory=' + ($sg -replace '\\', '/')), '-c', ('safe.directory=' + ($root -replace '\\', '/')),
             '-C', $root, '--git-dir', $sg, '--work-tree', $root)
}
# stack.json as last recorded ($null without git or a record).
function Get-CommittedStack {
    $git = Get-GitExe; $sg = Get-SettingsGit; if (-not $sg) { return $null }
    if (-not (& $git @sg rev-parse -q --verify HEAD)) { return $null }   # no record yet (asked quietly: PS 5.1 stops on stderr)
    $text = (& $git @sg show HEAD:stack.json 2>$null) -join "`n"
    if ($LASTEXITCODE -ne 0 -or -not $text) { return $null }
    try { return $text | ConvertFrom-Json } catch { return $null }
}
function Save-StackCommit {
    $root = Get-PlodderRoot; $git = Get-GitExe; $sg = Get-SettingsGit
    if (-not $sg) { Write-Host "stack.json: not recorded (git not found)" -ForegroundColor Yellow; return }
    $old = if (& $git @sg rev-parse -q --verify HEAD) { (& $git @sg show HEAD:stack.json 2>$null) -join "`n" } else { '' }
    $had = [bool]$old
    $now = Get-Content (Join-Path $root 'stack.json') -Raw -Encoding UTF8
    # git decides whether anything changed: $old came through the console code page, so a non-ASCII note never
    # compares equal to the file in PowerShell 5.1.
    & $git @sg add -f -- stack.json 2>&1 | Out-Null
    if ($had) { & $git @sg diff --cached --quiet -- stack.json 2>&1 | Out-Null; if ($LASTEXITCODE -eq 0) { return } }
    $paths = if ($had) { Get-StackChange -Old $old -New $now } else { @('first record') }
    $msg = "stack.json: " + $(if ($paths.Count) { $paths -join ', ' } else { 'notes' })
    # The message goes through a file: PowerShell 5.1 passes a double quote inside an argument to git badly.
    $msgFile = Join-Path ([IO.Path]::GetTempPath()) ("plodder-commit-{0}.txt" -f [guid]::NewGuid().ToString('N'))
    [IO.File]::WriteAllText($msgFile, $msg, (New-Object Text.UTF8Encoding $false))
    try { & $git @sg commit -q -F $msgFile 2>&1 | Out-Null } finally { Remove-Item $msgFile -ErrorAction SilentlyContinue }
    if ($LASTEXITCODE -eq 0) { Write-Host "Recorded in data\settings.git: $msg" -ForegroundColor DarkGray } else { Write-Host "stack.json: git commit failed" -ForegroundColor Yellow }
}

# --- launcher: the LocalLLMStack task runs the worker in the desktop session -----------

function Register-StackTask {
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name   # $env:USERDOMAIN says WORKGROUP over SSH
    # conhost --headless: no console window (Windows Terminal would open one that -WindowStyle Hidden cannot hide).
    $expected = '--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Worker' -f $PSCommandPath
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    $hasLogonTrigger = $false
    if ($existing) {
        $hasLogonTrigger = [bool]($existing.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' })
        if (($existing.Actions | Select-Object -First 1).Arguments -eq $expected -and ($hasLogonTrigger -or -not $AutoStartAtLogon)) { return }
    }
    $action    = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $expected -WorkingDirectory $PSScriptRoot
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited   # desktop session, not elevated
    $settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
    $params = @{ TaskName = $TaskName; Action = $action; Principal = $principal; Settings = $settings; Force = $true
                 Description = "Starts Plodder's model (Strata) and its UI (OpenCode service, Tailscale serve, dashboard). Managed by $PSCommandPath" }
    if ($AutoStartAtLogon -or $hasLogonTrigger) { $params.Trigger = New-ScheduledTaskTrigger -AtLogOn -User $user }
    Register-ScheduledTask @params | Out-Null
    Write-Host "Scheduled task '$TaskName': registered" -ForegroundColor DarkGray
}
function Test-DesktopSession {
    foreach ($p in Get-CimInstance Win32_Process -Filter "Name = 'explorer.exe'" -ErrorAction SilentlyContinue) {
        $owner = Invoke-CimMethod -InputObject $p -MethodName GetOwner -ErrorAction SilentlyContinue
        if ($owner -and $owner.User -eq $env:USERNAME) { return $true }
    }
    return $false
}
function Invoke-StackTask($entry, [bool]$force) {
    Register-StackTask
    if (-not (Test-DesktopSession)) { throw "Nobody is logged in to the desktop as $env:USERNAME, so the '$TaskName' task cannot run. Log in at the PC and rerun." }
    if ((Get-ScheduledTask -TaskName $TaskName).State -eq 'Running') { throw "The '$TaskName' task is already running (another start in progress). Wait for it, or see $LogFile." }
    # Line 1: model id. Line 2: "restart" to reload even if that model is already loaded.
    Set-Content -Path $RequestFile -Value @($entry.id, $(if ($force) { 'restart' } else { '' })) -Encoding ASCII
    $logLines = if (Test-Path $LogFile) { @(Get-Content $LogFile).Count } else { 0 }
    $before = (Get-ScheduledTaskInfo -TaskName $TaskName).LastRunTime
    Start-ScheduledTask -TaskName $TaskName
    Write-Host "Scheduled task '$TaskName': triggered for $($entry.id), following $LogFile" -ForegroundColor DarkGray
    $started = Wait-Until { (Get-ScheduledTask -TaskName $TaskName).State -eq 'Running' -or (Get-ScheduledTaskInfo -TaskName $TaskName).LastRunTime -ne $before } 30 ''
    if (-not $started) { throw "The '$TaskName' task did not start. Check Task Scheduler on the PC." }
    $deadline = (Get-Date).AddMinutes(28)
    do {
        Start-Sleep -Seconds 3
        if (Test-Path $LogFile) {
            $all = @(Get-Content $LogFile)
            if ($all.Count -gt $logLines) {
                $all[$logLines..($all.Count - 1)] | Where-Object { $_ -notmatch '^\*{5,}|^(Windows PowerShell transcript|Start time|End time|Username|RunAs User|Configuration Name|Machine|Host Application|Process ID|PSVersion|PSEdition|PSCompatibleVersions|BuildVersion|CLRVersion|WSManStackVersion|PSRemotingProtocolVersion|SerializationVersion|Transcript started)' } |
                    ForEach-Object { Write-Host "  | $_" }
            }
            $logLines = $all.Count
        }
    } while ((Get-ScheduledTask -TaskName $TaskName).State -eq 'Running' -and (Get-Date) -lt $deadline)
    $result = (Get-ScheduledTaskInfo -TaskName $TaskName).LastTaskResult
    if ($result -ne 0 -and $result -ne 267009) { Write-Host ("Scheduled task '{0}': worker exited with code {1}, see {2}" -f $TaskName, $result, $LogFile) -ForegroundColor Red }   # 267009 = still running
}
function Invoke-StackDirect($entry, [bool]$force) {
    Add-Content -Path $LogFile -Value ("==== direct start {0:yyyy-MM-dd HH:mm:ss} ({1}) ====" -f (Get-Date), $entry.id)
    Start-Transcript -Path $LogFile -Append | Out-Null
    try { Start-Stack $entry $force } finally { Stop-Transcript | Out-Null }
    if ($AutoStartAtLogon) { Register-StackTask }
}

# --- status -----------------------------------------------------------------------

function Show-Status {
    Write-Host ""
    Write-Host "=== Status ===" -ForegroundColor Cyan
    $running = Get-RunningModel
    if ($running) { Write-Host ("Model            : RUNNING  {0}  (127.0.0.1:{1}, Strata)" -f $running.Name, $running.Port) -ForegroundColor Green }
    else { Write-Host "Model            : NOT RUNNING" -ForegroundColor Red }
    $port = Get-OpencodePort
    if (Test-OpencodeRunning) {
        $listen = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        Write-Host ("OpenCode service : RUNNING  (http://127.0.0.1:{0})  [{1}]" -f $port, $(if ($listen) { "PID $($listen.OwningProcess)" } else { '' })) -ForegroundColor Green
    } else { Write-Host "OpenCode service : NOT RUNNING" -ForegroundColor Red }
    if (Test-DashboardRunning) { Write-Host "Dashboard        : RUNNING  (http://127.0.0.1:$(Get-DashboardPort))" -ForegroundColor Green } else { Write-Host "Dashboard        : NOT RUNNING" -ForegroundColor Red }
    if (-not (Test-UseTailscale)) { return }
    try {
        $serveStatus = Get-TailscaleServeStatus
        if ($serveStatus -match ":$port\b") { Write-Host ("Tailscale serve  : ACTIVE   (tailnet -> 127.0.0.1:{0}, tailnet only)" -f $port) -ForegroundColor Green }
        else { Write-Host "Tailscale serve  : INACTIVE (port $port not served)" -ForegroundColor Red }
    } catch { Write-Host "Tailscale serve  : UNKNOWN  ($($_.Exception.Message.Split("`n")[0]))" -ForegroundColor Red }
}

# --- main -------------------------------------------------------------------------

# One action from the command line; returns the exit code. stack.json is checked first, so a bad file changes nothing.
function Invoke-Action([string]$Action, [string]$Model) {
    # One ERROR: line per problem, so the tray's balloon (the last ERROR line) names a problem, not just the header.
    # Stop, StartApp, StopApp and Status still work on a refused file: they warn, then use the file as it parses, else the last
    # committed one, so a typo never keeps the model from stopping.
    try { $script:Stack = Read-Stack } catch {
        $problems = @($_.Exception.Message -split "`r?`n" | Where-Object { $_.Trim() })
        if ($Action -notin @('Stop', 'StartApp', 'StopApp', 'Status')) { foreach ($l in $problems) { Write-Host "ERROR: $l" -ForegroundColor Red }; return 1 }
        foreach ($l in $problems) { Write-Host "WARNING: $l" -ForegroundColor Yellow }
        $raw = Get-PlodderStackRaw
        $script:Stack = if (@($raw.models).Count) { $raw } else { Get-CommittedStack }
        if (-not $script:Stack -or -not @($script:Stack.models).Count) { Write-Host "WARNING: no readable model list, so no model is stopped" -ForegroundColor Yellow; $script:Stack = [pscustomobject]@{ models = @() } }
    }
    if ($Action -eq 'List') {
        $running = Get-RunningModel
        foreach ($m in $Stack.models) {
            $mark = if ($running -and $running.Id -eq $m.id) { '*' } elseif ($m.id -eq $Stack.defaultModel) { 'd' } else { ' ' }
            Write-Host ("{0} {1,-40} {2}" -f $mark, $m.id, $m.name)
        }
        Write-Host "(* running, d default)" -ForegroundColor DarkGray
        return 0
    }
    $ok = $true
    try {
        if ($Action -eq 'Stop') { Stop-Strata; $ok = -not (Get-RunningModel) }
        elseif ($Action -eq 'StopApp') { Stop-App; $ok = Test-AppDown }
        elseif ($Action -eq 'StartApp') {
            if (Test-AppUp) { Write-Host "OpenCode and the dashboard are already running." -ForegroundColor Green }
            elseif ($Direct) { Start-App } else { Invoke-StackTask ([pscustomobject]@{ id = '@app' }) $false }
            $ok = Test-AppUp
        }
        elseif ($Action -ne 'Status') {
            # No -Model: Restart loads stack.json's defaultModel (it applies the file); Start keeps whatever model is
            # loaded, else starts the default.
            $running = Get-RunningModel
            $entry = if ($Model) { Get-ModelEntry $Model } elseif ($Action -eq 'Start' -and $running -and $running.Id) { Get-ModelEntry $running.Id } else { Get-ModelEntry '' }
            $force = $Action -eq 'Restart'
            # A config newer than the running OpenCode (apply-config) still goes through the task, which restarts it.
            if (-not $force -and (Test-StackUp $entry.id) -and -not (Test-OpencodeConfigNewer (Get-OpencodeStartTime))) {
                Write-Host "Everything is already running with $($entry.name)." -ForegroundColor Green
                Save-StackCommit
                if ($AutoStartAtLogon) { Register-StackTask }
            } elseif ($Direct) { Invoke-StackDirect $entry $force }
            else { Invoke-StackTask $entry $force }
            $ok = Test-StackUp $entry.id
        }
    } catch { Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red; $ok = $false }
    Show-Status
    return $(if ($ok) { 0 } else { 1 })
}

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
if ($Worker) {
    if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 5MB) { Remove-Item $LogFile -Force }
    Add-Content -Path $LogFile -Value ("==== worker start {0:yyyy-MM-dd HH:mm:ss} ====" -f (Get-Date))
    Start-Transcript -Path $LogFile -Append | Out-Null
    $code = 0
    try {
        $req = if (Test-Path $RequestFile) { @(Get-Content $RequestFile) } else { @() }
        Remove-Item $RequestFile -ErrorAction SilentlyContinue
        if ($req.Count -and $req[0].Trim() -eq '@app') { $script:Stack = Get-PlodderStackRaw; Start-App }   # StartApp: only the ports are needed
        else {
            $script:Stack = Read-Stack
            Start-Stack (Get-ModelEntry $(if ($req.Count) { $req[0].Trim() } else { '' })) ($req.Count -gt 1 -and $req[1].Trim() -eq 'restart')
        }
    } catch { Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red; $code = 1 }
    Stop-Transcript | Out-Null
    exit $code
}
exit (Invoke-Action -Action $Action -Model $Model)
