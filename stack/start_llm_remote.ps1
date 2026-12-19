# start_llm_remote.ps1
# Starts or stops the local LLM stack, idempotently:
#   1. Unsloth model server  - a model from llm-stack.json on http://127.0.0.1:8888
#   2. OpenCode service      - background server on http://127.0.0.1:4096
#   3. Tailscale serve       - proxies the tailnet -> 127.0.0.1:4096
# Then prints the status of all three. Nothing is restarted if it is already running.
#
# Works the same from a local terminal, over SSH, or from the tray icon (llm_tray.ps1).
# An SSH session on this PC is elevated, its child processes are killed on disconnect,
# and elevated processes cannot follow the junctions uv made for Python (os error 448,
# which breaks `unsloth`). So this script never starts the stack itself: it triggers
# the "LocalLLMStack" scheduled task, which reruns this script with -Worker,
# non-elevated, in your logged-in desktop session. You must be logged in at the PC.
#
# Usage:
#   start_llm_remote.ps1                    start the default model (or keep the running one)
#   start_llm_remote.ps1 -Model <id>        start that model from llm-stack.json (swaps if another is loaded)
#   start_llm_remote.ps1 -Restart [-Model <id>]  reload the model even if it is already loaded (after editing its settings)
#   start_llm_remote.ps1 -Stop              stop the whole stack
#   start_llm_remote.ps1 -Status            print status only
#   start_llm_remote.ps1 -List              list the models in llm-stack.json
#   start_llm_remote.ps1 -AutoStartAtLogon  also start the stack every time you log in
#   start_llm_remote.ps1 -Worker            internal: what the scheduled task runs
#   start_llm_remote.ps1 -Direct ...        internal: start in this process (the tray uses it; it is
#                                           already non-elevated in the desktop session)
#
# Exit code: 0 when the stack ends in the requested state, 1 otherwise.
# Logs: .\logs\llm-stack.log (worker), .\logs\unsloth.out.log / unsloth.err.log

param(
    [string]$Model,
    [switch]$Restart,
    [switch]$Stop,
    [switch]$Status,
    [switch]$List,
    [switch]$AutoStartAtLogon,
    [switch]$Worker,
    [switch]$Direct,
    [string]$ConfigPath = (Join-Path $PSScriptRoot 'llm-stack.json')
)

$DefaultConfig = Join-Path $PSScriptRoot 'llm-stack.json'
$env:BROWSER = 'none'   # dev servers (vite open: true) must not open tabs on the desktop (plan 2026-12-10-browser-none)
$TaskName      = 'LocalLLMStack'
$LogDir        = Join-Path $PSScriptRoot 'logs'
$LogFile       = Join-Path $LogDir 'llm-stack.log'
$RequestFile   = Join-Path $LogDir 'requested-model.txt'
$OpencodeJson  = Join-Path $env:USERPROFILE '.config\opencode\opencode.json'
$UnslothAuth   = Join-Path $env:USERPROFILE '.unsloth\studio\auth'
$ProviderId    = 'unsloth'
$StrataProviderId = 'strata'

# --- config -----------------------------------------------------------------------

function Read-StackConfig {
    if (-not (Test-Path $ConfigPath)) { throw "Config not found: $ConfigPath" }
    $cfg = Get-Content $ConfigPath -Raw | ConvertFrom-Json
    if (-not $cfg.models) { throw "No models in $ConfigPath" }
    return $cfg
}

$Config       = Read-StackConfig
$UnslothPort  = if ($Config.unslothPort)  { [int]$Config.unslothPort }  else { 8888 }
$OpencodePort = if ($Config.opencodePort) { [int]$Config.opencodePort } else { 4096 }
$UseTailscale = ($Config.tailscaleServe -ne $false)
$ServiceUrl   = "http://127.0.0.1:$OpencodePort"

function Get-ModelEntry([string]$id) {
    if (-not $id) { $id = $Config.defaultModel }
    if (-not $id) { $id = $Config.models[0].id }
    $m = $Config.models | Where-Object { $_.id -eq $id } | Select-Object -First 1
    if (-not $m) { throw "Model '$id' is not in $ConfigPath. Known: $(($Config.models | ForEach-Object id) -join ', ')" }
    return $m
}

# --- helpers ----------------------------------------------------------------------

function Test-TcpPort([int]$port) {
    # TCP connect with a hard 3s cap: connected = up, refused/timeout = down.
    $tcp = New-Object System.Net.Sockets.TcpClient
    try {
        $task = $tcp.ConnectAsync("127.0.0.1", $port)
        if (-not $task.Wait(3000)) { return $false }
        return -not $task.IsFaulted
    } catch {
        return $false
    } finally {
        $tcp.Dispose()
    }
}

function Get-LlamaProcesses {
    # Unsloth spawns llama-server.exe with `--alias <repo>` and `-m <path to gguf>`.
    Get-CimInstance Win32_Process -Filter "Name = 'llama-server.exe'" -ErrorAction SilentlyContinue
}

function Get-Backend($m) { if ($m.backend) { ([string]$m.backend).ToLower() } else { 'unsloth' } }
# Per-role model variants (made by the harness's apply-config): "<model>-think<N>" caps thinking at N tokens,
# "<model>-effort-<level>" asks for Strata's Qwen4 effort level (low, high, xhigh) on every request.
$VariantPattern = '^(.+?)-(think\d+|effort-(?:low|high|xhigh)(?:-think\d+)?)$'
function Get-VariantOptions([string]$suffix) {
    if ($suffix -match '^think(\d+)$') { return @{ Options = [ordered]@{ thinking_budget_tokens = [int]$Matches[1] }; Label = "thinking <= $($Matches[1])" } }
    if ($suffix -match '^effort-(low|high|xhigh)-think(\d+)$') { return @{ Options = [ordered]@{ reasoning_effort = $Matches[1]; thinking_budget_tokens = [int]$Matches[2] }; Label = "effort $($Matches[1]), thinking <= $($Matches[2])" } }
    if ($suffix -match '^effort-(low|high|xhigh)$') { return @{ Options = [ordered]@{ reasoning_effort = $Matches[1] }; Label = "effort $($Matches[1])" } }
    throw "unknown model variant '$suffix'"
}

function Get-RunningModel {
    # Returns @{ Id; Name; Alias; ProcessId; Backend } for the loaded model, or $null.
    foreach ($p in Get-LlamaProcesses) {
        $cl = [string]$p.CommandLine
        $alias = if ($cl -match '--alias\s+("([^"]+)"|(\S+))') { if ($matches[2]) { $matches[2] } else { $matches[3] } } else { '' }
        # A llamacpp entry and an Unsloth entry can load the same GGUF under the same alias, so the
        # executable decides which kind of entry this process can be: a llamacpp entry's "exe", or Unsloth's own.
        $direct = [bool]($Config.models | Where-Object { (Get-Backend $_) -eq 'llamacpp' -and $_.exe -and [string]$p.ExecutablePath -eq [string]$_.exe })
        $entry = $Config.models | Where-Object {
            $b = Get-Backend $_
            ($(if ($direct) { $b -eq 'llamacpp' -and [string]$p.ExecutablePath -eq [string]$_.exe } else { $b -eq 'unsloth' })) -and (
                ($_.path -and $cl -match [regex]::Escape([string]$_.path)) -or
                ($_.repo -eq $alias -and (-not $_.variant -or $cl -match [regex]::Escape($_.variant))))
        } | Select-Object -First 1
        return [pscustomobject]@{
            Id        = if ($entry) { $entry.id } else { $null }
            Name      = if ($entry) { $entry.name } else { "unknown ($alias)" }
            Alias     = $alias
            ProcessId = $p.ProcessId
            Backend   = if ($direct) { 'llamacpp' } else { 'unsloth' }
        }
    }
    # A Strata model counts as running when its port answers. Several entries can share a port (XL and IQ4_XS both
    # use 8890), so the engine's /v1/models decides which one; if it cannot be read, the first entry on the port.
    $sms = Get-StrataModels    # already an array (return ,$out)
    foreach ($m in $sms) {
        if (Test-TcpPort ([int]$m.port)) {
            $hit = $m
            try {
                $ids = @((Invoke-RestMethod -Uri "http://127.0.0.1:$($m.port)/v1/models" -TimeoutSec 3).data | ForEach-Object { [string]$_.id })
                $ties = @($sms | Where-Object { [int]$_.port -eq [int]$m.port -and $ids -contains [string]$_.servedModel })
                # Entries can also share the served name (ThinkingCap serves as the Q5): the one whose profile is up (Strata says 'ready').
                $served = if ($ties.Count -gt 1) { $ties | Where-Object { (Get-StrataState $_) -notin @('stopped', '') } | Select-Object -First 1 }
                if (-not $served) { $served = $ties | Select-Object -First 1 }
                if ($served) { $hit = $served }
            } catch { }
            return [pscustomobject]@{ Id = $hit.id; Name = $hit.name; Alias = [string]$hit.servedModel; ProcessId = $null; Backend = 'strata'; Port = [int]$hit.port }
        }
    }
    return $null
}

# --- Strata: a second backend -------------------------------------------------------
# A model entry with "backend": "strata" is served by Strata (strata runtime start/stop
# --profile <strataProfile>) on 127.0.0.1:<port> instead of by Unsloth. Only one model
# fits in VRAM, so starting either backend stops the other.

# Strata models from this config, plus the default config's when a different one (a bench config) is
# in use, so a Strata model left running is still seen and stopped before another model loads.
function Get-StrataModels {
    $all = @($Config.models | Where-Object { $_.backend -eq 'strata' })
    if ($ConfigPath -ne $DefaultConfig -and (Test-Path $DefaultConfig)) {
        try { $all += @((Get-Content $DefaultConfig -Raw | ConvertFrom-Json).models | Where-Object { $_.backend -eq 'strata' }) } catch { }
    }
    $seen = @{}; $out = @()
    foreach ($m in $all) {
        if (-not $m -or $seen.ContainsKey([string]$m.strataProfile)) { continue }
        $seen[[string]$m.strataProfile] = $true; $out += $m
    }
    return ,$out
}

function Get-StrataCmd {
    if ($Config.strataCmd) { return [string]$Config.strataCmd }
    $root = Join-Path $env:LOCALAPPDATA 'Strata\terminal'
    $dir = Get-ChildItem $root -Directory -ErrorAction SilentlyContinue |
        Sort-Object { try { [version]$_.Name } catch { [version]'0.0' } } -Descending | Select-Object -First 1
    if (-not $dir) { throw "Strata is not installed (no $root)" }
    return (Join-Path $dir.FullName 'bin\strata.cmd')
}

function Invoke-Strata([string[]]$cliArgs) {
    $env:PYTHONIOENCODING = 'utf-8'
    $out = & (Get-StrataCmd) @cliArgs 2>&1 | Out-String
    return [pscustomobject]@{ Code = $LASTEXITCODE; Out = $out.Trim() }
}

function Get-StrataState($entry) {
    # 'running', 'stopped', ... as `strata runtime status` reports it; '' if it cannot tell.
    $r = Invoke-Strata @('runtime', 'status', '--profile', [string]$entry.strataProfile, '--output', 'json')
    try { return [string](($r.Out -split "`n" | Select-Object -Last 1) | ConvertFrom-Json).state } catch { return '' }
}

function Get-TailscaleServeStatus {
    $out = & tailscale serve status 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) {
        throw "tailscale serve status failed (is the Tailscale client running?):`n$out"
    }
    return $out
}

function Test-TailscaleServing {
    try { return (Get-TailscaleServeStatus) -match ":$OpencodePort\b" } catch { return $false }
}

function Test-OpencodeRunning {
    # `opencode service status` exits 0 even when it prints "stopped", so trust the port.
    return (Test-TcpPort $OpencodePort)
}

function Test-StackUp([string]$modelId) {
    $running = Get-RunningModel
    if (-not $running) { return $false }
    if ($running.Backend -ne 'strata' -and -not (Test-TcpPort $UnslothPort)) { return $false }
    if ($modelId -and $running.Id -ne $modelId) { return $false }
    if (-not (Test-OpencodeRunning)) { return $false }
    if ($UseTailscale -and -not (Test-TailscaleServing)) { return $false }
    return $true
}

function Test-StackDown {
    return (-not (Test-TcpPort $UnslothPort)) -and (-not (Get-RunningModel)) -and (-not (Test-OpencodeRunning))
}

function Wait-Until([scriptblock]$cond, [int]$seconds, [string]$note) {
    $deadline = (Get-Date).AddSeconds($seconds)
    $lastNote = Get-Date
    while ((Get-Date) -lt $deadline) {
        if (& $cond) { return $true }
        if ($note -and ((Get-Date) - $lastNote).TotalSeconds -ge 15) {
            $lastNote = Get-Date
            Write-Host "  ... $note" -ForegroundColor DarkGray
        }
        Start-Sleep -Seconds 3
    }
    return [bool](& $cond)
}

function Stop-ProcessTree([int]$procId) {
    & taskkill.exe /PID $procId /T /F 2>&1 | Out-Null
}

# --- opencode.json sync -----------------------------------------------------------

function Get-UnslothKeyFile {
    # `unsloth studio run` reuses one API key per --api-key-name (default "cli") and keeps it here.
    Get-ChildItem $UnslothAuth -Force -File -Filter '.cli_api_key_cli*' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
}

function Set-JsonProperty($obj, [string]$name, $value) {
    if ($obj.PSObject.Properties[$name]) { $obj.$name = $value }
    else { $obj | Add-Member -NotePropertyName $name -NotePropertyValue $value }
}

function Sync-OpencodeConfig($entry) {
    if ($ConfigPath -ne $DefaultConfig) {
        Write-Host "OpenCode config: not synced (using non-default config $ConfigPath)" -ForegroundColor DarkGray
        return $false
    }
    # Makes opencode.json list every model in llm-stack.json under the "unsloth" provider,
    # with the Unsloth API key (by file reference) and the running model as default.
    # Returns $true when the file changed, so the OpenCode service needs a restart.
    $keyFile = Get-UnslothKeyFile
    if (-not $keyFile) {
        Write-Host "OpenCode config: no Unsloth API key file in $UnslothAuth yet, skipping sync" -ForegroundColor Yellow
        return $false
    }
    $before = if (Test-Path $OpencodeJson) { Get-Content $OpencodeJson -Raw } else { '{ "$schema": "https://opencode.ai/config.json" }' }
    $oc = $before | ConvertFrom-Json

    if (-not $oc.PSObject.Properties['provider']) { Set-JsonProperty $oc 'provider' ([pscustomobject]@{}) }
    if (-not $oc.provider.PSObject.Properties[$ProviderId]) {
        Set-JsonProperty $oc.provider $ProviderId ([pscustomobject]@{ npm = '@ai-sdk/openai-compatible'; name = 'Unsloth (Local)' })
    }
    $p = $oc.provider.$ProviderId
    if (-not $p.PSObject.Properties['options']) { Set-JsonProperty $p 'options' ([pscustomobject]@{}) }
    Set-JsonProperty $p.options 'baseURL' "http://localhost:$UnslothPort/v1"
    Set-JsonProperty $p.options 'apiKey'  ('{file:' + ($keyFile.FullName -replace '\\', '/') + '}')

    $models = [ordered]@{}
    # "hidden": true models stay known to the stack but are not offered in opencode (the running one always is).
    $listed = { param($m) -not $m.hidden -or $m.id -eq $entry.id }
    foreach ($m in ($Config.models | Where-Object { $_.backend -ne 'strata' -and (& $listed $_) })) {
        if ($models.Contains($m.repo)) { continue }   # several variants of one repo share an id
        $limit = [ordered]@{ context = [int]$m.contextLength; output = $(if ($m.outputLimit) { [int]$m.outputLimit } else { 8192 }) }
        $models[$m.repo] = [ordered]@{ name = $m.name; limit = $limit }
        # No --mmproj means llama-server rejects images and the session dies (baseline, 2026-12-07); text-only makes
        # OpenCode answer an image read with a note instead.
        if ($m.mmproj) { $models[$m.repo].attachment = $true; $models[$m.repo].modalities = [ordered]@{ input = @('text', 'image'); output = @('text') } }
        else { $models[$m.repo].attachment = $false; $models[$m.repo].modalities = [ordered]@{ input = @('text'); output = @('text') } }
    }
    # Per-role variants made by the harness's apply-config ("<repo>-think<N>": a thinking cap; "<repo>-effort-<level>":
    # reasoning_effort) survive a model load: each is rebuilt from its base entry with the same API id and its options,
    # so a queue model switch does not leave those roles pointing at a model OpenCode no longer knows (v2, 2026-12-07).
    $old = $p.models
    if ($old) {
        foreach ($prop in $old.PSObject.Properties) {
            if ($prop.Name -match $VariantPattern -and $models.Contains($Matches[1])) {
                $baseKey, $v = $Matches[1], (Get-VariantOptions $Matches[2])
                $cap = [ordered]@{}; foreach ($k in $models[$baseKey].Keys) { $cap[$k] = $models[$baseKey][$k] }
                $cap.id = $baseKey; $cap.name = "$($models[$baseKey].name) ($($v.Label))"
                $cap.options = $v.Options
                $models[$prop.Name] = $cap
            }
        }
    }
    Set-JsonProperty $p 'models' ([pscustomobject]$models)

    $allStrata = Get-StrataModels
    $strata = @($allStrata | Where-Object { & $listed $_ })
    if (-not $strata.Count -and $oc.provider.PSObject.Properties[$StrataProviderId]) {
        $oc.provider.PSObject.Properties.Remove($StrataProviderId)
    }
    if ($strata.Count) {
        if (-not $oc.provider.PSObject.Properties[$StrataProviderId]) {
            Set-JsonProperty $oc.provider $StrataProviderId ([pscustomobject]@{ npm = '@ai-sdk/openai-compatible'; name = 'Strata (Local)' })
        }
        $sp = $oc.provider.$StrataProviderId
        if (-not $sp.PSObject.Properties['options']) { Set-JsonProperty $sp 'options' ([pscustomobject]@{}) }
        Set-JsonProperty $sp.options 'baseURL' "http://localhost:$([int]$strata[0].port)/v1"
        # The Strata profile's server has no key and listens on 127.0.0.1 only; "apiKey" in the entry overrides.
        Set-JsonProperty $sp.options 'apiKey' $(if ($strata[0].apiKey) { [string]$strata[0].apiKey } else { 'none' })
        $sm = [ordered]@{}
        foreach ($m in $strata) {
            $limit = [ordered]@{ context = [int]$m.contextLength; output = $(if ($m.outputLimit) { [int]$m.outputLimit } else { 8192 }) }
            # Two entries can share a served name (the live ThinkingCap Q6 serves as the Q5): the default entry's label wins.
            if ($sm.Contains([string]$m.servedModel) -and [string]$m.id -ne [string]$entry.id) { continue }
            $sm[[string]$m.servedModel] = [ordered]@{ name = $m.name; limit = $limit }
            # "vision": true = the Strata launch reads pictures; otherwise text-only, so an image read gets a note
            # instead of a 400 that ends the session (the same rule as mmproj above).
            if ($m.vision) { $sm[[string]$m.servedModel].attachment = $true; $sm[[string]$m.servedModel].modalities = [ordered]@{ input = @('text', 'image'); output = @('text') } }
            else { $sm[[string]$m.servedModel].attachment = $false; $sm[[string]$m.servedModel].modalities = [ordered]@{ input = @('text'); output = @('text') } }
        }
        # Think/effort copies survive a load here too, as for the unsloth provider above. The roles' copies are also
        # rebuilt below, but the harness's chain Coder levels (local-effort.json: "<model>-effort-low/high") have no
        # role pointing at them and were dropped on every load (2026-12-16: a Coder step got "Model unavailable").
        $oldSm = $sp.models
        if ($oldSm) {
            foreach ($prop in $oldSm.PSObject.Properties) {
                if ($prop.Name -match $VariantPattern -and $sm.Contains($Matches[1])) {
                    $baseKey, $v = $Matches[1], (Get-VariantOptions $Matches[2])
                    $cap = [ordered]@{}; foreach ($k in $sm[$baseKey].Keys) { $cap[$k] = $sm[$baseKey][$k] }
                    $cap.id = $baseKey; $cap.name = "$($sm[$baseKey].name) ($($v.Label))"
                    $cap.options = $v.Options
                    $sm[$prop.Name] = $cap
                }
            }
        }
        Set-JsonProperty $sp 'models' ([pscustomobject]$sm)
    }

    $defModel = if ($entry.backend -eq 'strata') { "$StrataProviderId/$($entry.servedModel)" } else { "$ProviderId/$($entry.repo)" }
    Set-JsonProperty $oc 'model' $defModel
    # Title/summary generation (small_model) must hit the loaded model too, or it fails.
    $small = [string]$oc.small_model
    if (-not $oc.PSObject.Properties['small_model'] -or $small.StartsWith("$ProviderId/") -or $small.StartsWith("$StrataProviderId/")) {
        Set-JsonProperty $oc 'small_model' $defModel
    }
    # Roles on a thinking-capped copy of the model (the harness's apply-config gives reviewer and judge one) follow a
    # model switch, across backends too (2026-12-08: a switch to Strata left them on the unsloth provider with nothing
    # serving it): the cap is rebuilt for the new default model and the role points at it.
    if ($oc.PSObject.Properties['agents']) {
        $dProv, $dKey = $defModel -split '/', 2
        $dModels = $oc.provider.$dProv.models
        $dBase = if ($dModels) { $dModels.$dKey } else { $null }
        foreach ($a in $oc.agents.PSObject.Properties) {
            $am = [string]$a.Value.model
            if (-not $dBase -or $am -notmatch "^($ProviderId|$StrataProviderId)/(.+)$" -or $Matches[2] -notmatch $VariantPattern) { continue }
            $suffix = $Matches[2]; $v = Get-VariantOptions $suffix; $capKey = "$dKey-$suffix"
            if (-not $dModels.PSObject.Properties[$capKey]) {
                $cap = $dBase | ConvertTo-Json -Depth 20 | ConvertFrom-Json
                Set-JsonProperty $cap 'id' $dKey
                Set-JsonProperty $cap 'name' "$($dBase.name) ($($v.Label))"
                Set-JsonProperty $cap 'options' ([pscustomobject]$v.Options)
                Set-JsonProperty $dModels $capKey $cap
            }
            Set-JsonProperty $a.Value 'model' "$dProv/$capKey"
        }
    }

    $after = $oc | ConvertTo-Json -Depth 20
    if (($before | ConvertFrom-Json | ConvertTo-Json -Depth 20) -eq $after) { return $false }
    $backup = "$OpencodeJson.bak-llmstack"
    if ((Test-Path $OpencodeJson) -and -not (Test-Path $backup)) { Copy-Item $OpencodeJson $backup }
    # UTF-8 without BOM: PowerShell 5.1's -Encoding UTF8 adds a BOM, which JSON parsers can reject.
    [IO.File]::WriteAllText($OpencodeJson, $after, (New-Object Text.UTF8Encoding $false))
    Write-Host "OpenCode config: updated $OpencodeJson (default model $defModel)" -ForegroundColor DarkGray
    return $true
}

# --- worker: actually starts things (runs inside the scheduled task) ---------------

function Stop-Unsloth {
    $listen = Get-NetTCPConnection -LocalPort $UnslothPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    $llama  = @(Get-LlamaProcesses)
    # Also stops a llamacpp-backend llama-server: it serves on the same port, and only one model fits.
    if (-not $listen -and $llama.Count -eq 0) {
        Write-Host "Model server: already stopped" -ForegroundColor Green
        return
    }
    # `unsloth studio run` -> unsloth.exe (uv launcher) -> python (API on the port) -> llama-server.
    if ($listen) {
        $api = Get-CimInstance Win32_Process -Filter "ProcessId = $($listen.OwningProcess)" -ErrorAction SilentlyContinue
        $launcher = if ($api) { Get-CimInstance Win32_Process -Filter "ProcessId = $($api.ParentProcessId)" -ErrorAction SilentlyContinue }
        Stop-ProcessTree $listen.OwningProcess
        if ($launcher -and $launcher.Name -eq 'unsloth.exe') { Stop-ProcessTree $launcher.ProcessId }
    }
    foreach ($p in $llama) { Stop-ProcessTree $p.ProcessId }
    if (Wait-Until { -not (Test-TcpPort $UnslothPort) -and -not (Get-LlamaProcesses) } 30 '') {
        Write-Host "Model server: stopped" -ForegroundColor Green
    } else {
        throw "Model server: still running after stop attempt"
    }
}

# --- llamacpp: llama-server run directly (no Unsloth) --------------------------------
# A model entry with "backend": "llamacpp" runs "exe" (a llama-server.exe, e.g. the Vulkan build) on
# 127.0.0.1:<unslothPort> with -m <path> --alias <repo>, the Unsloth API key (--api-key-file) and
# "llamaArgs". Same port, key and model name as Unsloth, so OpenCode and the bench see no difference.

function Test-LlamaHealth {
    # Raw GET /health: 503 while loading, 200 when ready. Not Invoke-WebRequest, which throws on 503
    # and fills the worker's transcript with a TerminatingError line every 3 seconds.
    $tcp = New-Object System.Net.Sockets.TcpClient
    try {
        if (-not $tcp.ConnectAsync('127.0.0.1', $UnslothPort).Wait(3000)) { return $false }
        $s = $tcp.GetStream(); $s.ReadTimeout = 3000
        $req = [Text.Encoding]::ASCII.GetBytes("GET /health HTTP/1.0`r`nHost: 127.0.0.1`r`n`r`n")
        $s.Write($req, 0, $req.Length)
        $line = (New-Object IO.StreamReader $s).ReadLine()
        return [bool]($line -match '^HTTP/\S+ 200\b')
    } catch { return $false } finally { $tcp.Dispose() }
}

function Start-LlamaCpp($entry, [bool]$force) {
    $running = Get-RunningModel
    if (-not $force -and $running -and $running.Id -eq $entry.id -and (Test-LlamaHealth)) {
        Write-Host "Model server: already running $($entry.name)" -ForegroundColor Green
        return
    }
    if ($running -and $running.Backend -eq 'strata') { Stop-Strata; $running = $null }
    if ((Test-TcpPort $UnslothPort) -or $running) {
        $what = if ($running) { $running.Name } else { 'no model loaded' }
        Write-Host "Model server: running with $what - restarting with $($entry.name)..." -ForegroundColor Yellow
        Stop-Unsloth
    }
    # OpenCode prefers a login saved with `opencode auth login` over the apiKey in opencode.json. Unsloth
    # accepted the older key saved there; this llama-server accepts only the key file it is given.
    foreach ($f in @($entry.exe, $entry.path)) {
        if (-not $f -or -not (Test-Path -LiteralPath $f)) { throw "llamacpp model $($entry.id): file not found: $f" }
    }
    $keyFile = Get-UnslothKeyFile
    if (-not $keyFile) { throw "No Unsloth API key file in $UnslothAuth (the llamacpp backend reuses it so OpenCode's key keeps working)" }
    $argList = @('-m', [string]$entry.path, '--alias', [string]$entry.repo, '--host', '127.0.0.1', '--port', [string]$UnslothPort,
                 '--api-key-file', $keyFile.FullName)
    if ($entry.contextLength) { $argList += @('-c', [string]$entry.contextLength) }
    if ($entry.parallel)      { $argList += @('--parallel', [string]$entry.parallel) }
    if ($entry.llamaArgs)     { $argList += @($entry.llamaArgs | ForEach-Object { [string]$_ }) }
    # Vision projector on the CPU: no VRAM, so no extra spill; each image is encoded on the CPU (operator 2026-12-07).
    if ($entry.mmproj)        { $argList += @('--mmproj', [string]$entry.mmproj, '--no-mmproj-offload') }
    Write-Host "Model server: starting $($entry.name) with $($entry.exe)" -ForegroundColor Yellow
    Write-Host "  llama-server $($argList -join ' ')" -ForegroundColor DarkGray
    # Windows PowerShell joins -ArgumentList with spaces without quoting: quote arguments with spaces or
    # quotes (paths under D:\LLM Models, the --chat-template-kwargs JSON) and escape inner quotes.
    $argList = @($argList | ForEach-Object { if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ } })
    $outLog = Join-Path $LogDir 'llamacpp.out.log'; $errLog = Join-Path $LogDir 'llamacpp.err.log'
    $proc = Start-Process -FilePath ([string]$entry.exe) -ArgumentList $argList -WorkingDirectory (Split-Path ([string]$entry.exe)) `
        -WindowStyle Hidden -PassThru -RedirectStandardOutput $outLog -RedirectStandardError $errLog
    if (-not (Wait-Until { (Test-LlamaHealth) -or $proc.HasExited } 900 'waiting for the model to load')) {
        throw "llama-server did not report healthy on port $UnslothPort within 15 minutes (see logs\llamacpp.err.log)"
    }
    if ($proc.HasExited) {
        Get-Content $errLog -Tail 15 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "  | $_" -ForegroundColor DarkGray }
        throw "llama-server exited during load (exit $($proc.ExitCode)), see logs\llamacpp.err.log"
    }
    if (-not (Wait-Until { $r = Get-RunningModel; $r -and $r.Id -eq $entry.id } 30 '')) {
        throw "llama-server is up but is not recognised as $($entry.id) (check exe/path in llm-stack.json)"
    }
    Write-Host "Model server: $($entry.name) loaded on port $UnslothPort (llama.cpp, PID $($proc.Id))" -ForegroundColor Green
}

function Start-Unsloth($entry, [bool]$force) {
    $running = Get-RunningModel
    if (-not $force -and (Test-TcpPort $UnslothPort) -and $running -and $running.Id -eq $entry.id) {
        Write-Host "Unsloth model server: already running $($entry.name)" -ForegroundColor Green
        return
    }
    if ($running -and $running.Backend -eq 'strata') { Stop-Strata; $running = $null }
    if ((Test-TcpPort $UnslothPort) -or $running) {
        $what = if ($running) { $running.Name } else { 'no model loaded' }
        Write-Host "Unsloth model server: running with $what - restarting with $($entry.name)..." -ForegroundColor Yellow
        Stop-Unsloth
    }

    # "path": a GGUF on disk (the first shard of a split model), for models kept in D:\LLM Models\models.
    # Otherwise repo:variant, which Unsloth resolves through its Hugging Face cache.
    $spec = if ($entry.path) {
        if (-not (Test-Path -LiteralPath $entry.path)) { throw "Model file not found: $($entry.path)" }
        [string]$entry.path
    } elseif ($entry.variant) { "$($entry.repo):$($entry.variant)" } else { $entry.repo }
    Write-Host "Unsloth model server: starting $spec (ctx $($entry.contextLength))..." -ForegroundColor Yellow
    $cmd = Get-Command unsloth -ErrorAction SilentlyContinue
    $unslothExe = if ($cmd) { $cmd.Source } else { Join-Path $env:USERPROFILE '.unsloth\studio\bin\unsloth.exe' }
    $argList = @('studio', 'run', '--model', $spec, '--api-only', '-H', '127.0.0.1', '-p', [string]$UnslothPort)
    if ($entry.contextLength) { $argList += @('--max-seq-length', [string]$entry.contextLength) }
    if ($entry.parallel)      { $argList += @('--parallel', [string]$entry.parallel) }
    if ($entry.speculativeType) { $argList += @('--speculative-type', [string]$entry.speculativeType) }
    if ($entry.extraArgs)     { $argList += @($entry.extraArgs | ForEach-Object { [string]$_ }) }
    Write-Host "  unsloth $($argList -join ' ')" -ForegroundColor DarkGray
    # Environment for Unsloth and the llama-server it spawns: the config's top-level
    # "unslothEnv", then the model's own "env" on top. Unsloth only fills in variables
    # that are unset, so an explicit value here wins (see the _notes in llm-stack.json).
    $envSets = @($Config.unslothEnv, $entry.env) | Where-Object { $_ }
    foreach ($set in $envSets) {
        foreach ($p in $set.PSObject.Properties) {
            Set-Item -Path "Env:$($p.Name)" -Value ([string]$p.Value)
            Write-Host "  env $($p.Name)=$($p.Value)" -ForegroundColor DarkGray
        }
    }
    # Windows PowerShell joins -ArgumentList with spaces and does not quote, so a path such as
    # D:\LLM Models\... would reach Unsloth as two arguments. Quote anything containing whitespace.
    $argList = @($argList | ForEach-Object { if ($_ -match '\s' -and $_ -notmatch '^".*"$') { '"' + $_ + '"' } else { $_ } })
    Start-Process -FilePath $unslothExe -ArgumentList $argList -WorkingDirectory $env:USERPROFILE -WindowStyle Hidden `
        -RedirectStandardOutput (Join-Path $LogDir 'unsloth.out.log') `
        -RedirectStandardError  (Join-Path $LogDir 'unsloth.err.log') | Out-Null

    # Wait for the API port, then for the model engine (it loads after the API binds).
    if (-not (Wait-Until { Test-TcpPort $UnslothPort } 600 'waiting for the Unsloth API port')) {
        throw "Timed out waiting for the Unsloth server on port $UnslothPort (see logs\unsloth.err.log)"
    }
    if (-not (Wait-Until { $r = Get-RunningModel; $r -and $r.Id -eq $entry.id } 900 'waiting for the model to load (a first run downloads it)')) {
        throw "The Unsloth API is up but $($entry.name) did not load (see logs\unsloth.out.log)"
    }
    # Surface Unsloth's own placement warnings, e.g. layers spilling to the CPU.
    Get-Content (Join-Path $LogDir 'unsloth.out.log') -ErrorAction SilentlyContinue |
        Select-String -Pattern 'offloaded \d+ of \d+ layers|does not fit' | ForEach-Object {
            try { Write-Host "  note: $(($_.Line | ConvertFrom-Json).event)" -ForegroundColor Yellow } catch { }
        }
    Write-Host "Unsloth model server: $($entry.name) loaded on port $UnslothPort" -ForegroundColor Green
}

function Stop-Strata {
    foreach ($m in ($sms = Get-StrataModels)) {
        # Strata's own state decides: entries can share a port (plan 2026-12-19-strata-stop-shared-port); the port only when unreadable.
        $st = Get-StrataState $m
        if ($st -eq 'stopped' -or ($st -eq '' -and -not (Test-TcpPort ([int]$m.port)))) { continue }
        Write-Host "Strata: stopping $($m.name)..." -ForegroundColor Yellow
        $r = Invoke-Strata @('runtime', 'stop', '--profile', [string]$m.strataProfile)
        if (-not (Wait-Until { -not (Test-TcpPort ([int]$m.port)) } 90 '')) {
            throw "Strata: $($m.name) still serving on port $($m.port) after stop:`n$($r.Out)"
        }
        Write-Host "Strata: stopped $($m.name)" -ForegroundColor Green
    }
}

function Start-Strata($entry, [bool]$force) {
    $running = Get-RunningModel
    if (-not $force -and $running -and $running.Id -eq $entry.id) {
        Write-Host "Strata: already running $($entry.name)" -ForegroundColor Green
        return
    }
    Stop-Unsloth
    Stop-Strata
    Write-Host "Strata: starting $($entry.name) (profile $($entry.strataProfile), port $($entry.port)); a cold start can take 10-15 minutes..." -ForegroundColor Yellow
    $r = Invoke-Strata @('runtime', 'start', '--profile', [string]$entry.strataProfile)
    if ($r.Out) { $r.Out -split "`n" | Select-Object -Last 15 | ForEach-Object { Write-Host "  strata: $_" -ForegroundColor DarkGray } }
    if ($r.Code -ne 0) { throw "strata runtime start failed (exit $($r.Code))" }
    if (-not (Wait-Until { Test-TcpPort ([int]$entry.port) } 1500 'waiting for the Strata server')) {
        throw "Strata did not come up on port $($entry.port) (see strata runtime status --profile $($entry.strataProfile))"
    }
    if (-not (Wait-Until { (Invoke-Strata @('runtime', 'verify', '--profile', [string]$entry.strataProfile)).Code -eq 0 } 1500 'waiting for the Strata engine to answer')) {
        throw "Strata is listening on port $($entry.port) but did not pass strata runtime verify"
    }
    Write-Host "Strata: $($entry.name) serving on port $($entry.port)" -ForegroundColor Green
}

function Start-Stack($entry, [bool]$force) {
    switch (Get-Backend $entry) {
        'strata'   { Start-Strata $entry $force }
        'llamacpp' { Start-LlamaCpp $entry $force }
        default    { Start-Unsloth $entry $force }
    }
    $configChanged = Sync-OpencodeConfig $entry

    if (Test-OpencodeRunning) {
        if ($configChanged) {
            Write-Host "OpenCode service: restarting to pick up the new config..." -ForegroundColor Yellow
            & opencode service restart 2>&1 | Out-Null
            if (-not (Wait-Until { Test-OpencodeRunning } 30 '')) { throw "OpenCode service did not come back at $ServiceUrl" }
            Write-Host "OpenCode service: restarted at $ServiceUrl" -ForegroundColor Green
        } else {
            Write-Host "OpenCode service: already running at $ServiceUrl" -ForegroundColor Green
        }
    } else {
        Write-Host "OpenCode service: not running - starting..." -ForegroundColor Yellow
        $startOut = & opencode service start 2>&1 | Out-String
        if ($LASTEXITCODE -ne 0) { throw "opencode service start failed (exit code $LASTEXITCODE):`n$startOut" }
        if (-not (Wait-Until { Test-OpencodeRunning } 30 '')) { throw "Timed out waiting for OpenCode service at $ServiceUrl" }
        Write-Host "OpenCode service: started at $ServiceUrl" -ForegroundColor Green
    }

    if (-not $UseTailscale) { return }
    if (Test-TailscaleServing) {
        Write-Host "Tailscale serve: already serving port $OpencodePort on the tailnet" -ForegroundColor Green
    } else {
        Write-Host "Tailscale serve: not serving port $OpencodePort - starting..." -ForegroundColor Yellow
        # --bg persists the config and returns; without it `tailscale serve` blocks forever.
        $serveOut = & tailscale serve --bg $OpencodePort 2>&1 | Out-String
        if ($LASTEXITCODE -ne 0) { throw "tailscale serve $OpencodePort failed (exit code $LASTEXITCODE):`n$serveOut" }
        Write-Host "Tailscale serve: now serving port $OpencodePort on the tailnet" -ForegroundColor Green
    }
}

# --- stop (safe to run from anywhere, including elevated SSH) ----------------------

function Stop-Stack {
    Stop-Unsloth
    Stop-Strata

    if (Test-OpencodeRunning) {
        & opencode service stop 2>&1 | Out-Null
        if (-not (Wait-Until { -not (Test-OpencodeRunning) } 20 '')) {
            # Fall back to the process that owns the port.
            $l = Get-NetTCPConnection -LocalPort $OpencodePort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($l) { Stop-ProcessTree $l.OwningProcess }
        }
        if (Test-OpencodeRunning) { throw "OpenCode service: still running after stop attempt" }
        Write-Host "OpenCode service: stopped" -ForegroundColor Green
    } else {
        Write-Host "OpenCode service: already stopped" -ForegroundColor Green
    }

    if ($UseTailscale -and (Test-TailscaleServing)) {
        & tailscale serve --https=443 off 2>&1 | Out-Null
        if (Test-TailscaleServing) { Write-Host "Tailscale serve: still serving port $OpencodePort" -ForegroundColor Red }
        else { Write-Host "Tailscale serve: stopped" -ForegroundColor Green }
    }
}

# --- launcher: makes sure the task exists, triggers it, follows its log ------------

function Get-CurrentUserId {
    # $env:USERDOMAIN says WORKGROUP over SSH; the token name is the real account.
    return [Security.Principal.WindowsIdentity]::GetCurrent().Name
}

function Register-StackTask {
    $user     = Get-CurrentUserId
    # conhost --headless: no console window. Windows Terminal (the default terminal) otherwise opens one that -WindowStyle Hidden cannot hide, and closing it kills the job.
    $expected = '--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Worker' -f $PSCommandPath
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue

    $hasLogonTrigger = $false
    if ($existing) {
        $hasLogonTrigger = [bool]($existing.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' })
        $sameAction = ($existing.Actions | Select-Object -First 1).Arguments -eq $expected
        if ($sameAction -and ($hasLogonTrigger -or -not $AutoStartAtLogon)) { return }
    }

    $action    = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $expected -WorkingDirectory $PSScriptRoot
    # Interactive + Limited = runs in your desktop session with a normal (non-elevated) token.
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
                    -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
    $params = @{ TaskName = $TaskName; Action = $action; Principal = $principal; Settings = $settings; Force = $true
                 Description = "Starts the local LLM stack (Unsloth, OpenCode service, Tailscale serve). Managed by $PSCommandPath" }
    if ($AutoStartAtLogon -or $hasLogonTrigger) {
        $params.Trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    }
    Register-ScheduledTask @params | Out-Null
    Write-Host "Scheduled task '$TaskName': registered" -ForegroundColor DarkGray
}

function Test-DesktopSession {
    # Interactive tasks only run while you are logged in at the PC.
    $me = $env:USERNAME
    foreach ($p in Get-CimInstance Win32_Process -Filter "Name = 'explorer.exe'" -ErrorAction SilentlyContinue) {
        $owner = Invoke-CimMethod -InputObject $p -MethodName GetOwner -ErrorAction SilentlyContinue
        if ($owner -and $owner.User -eq $me) { return $true }
    }
    return $false
}

function Invoke-StackTask($entry, [bool]$force) {
    Register-StackTask
    if (-not (Test-DesktopSession)) {
        throw "Nobody is logged in to the desktop as $env:USERNAME, so the '$TaskName' task cannot run. Log in at the PC (or enable auto-login) and rerun."
    }
    if ((Get-ScheduledTask -TaskName $TaskName).State -eq 'Running') {
        throw "The '$TaskName' task is already running (another start in progress). Wait for it, or check logs\llm-stack.log."
    }
    # Line 1: model id. Line 2: "restart" to reload even if that model is already loaded.
    Set-Content -Path $RequestFile -Value @($entry.id, $(if ($force) { 'restart' } else { '' }), $ConfigPath) -Encoding ASCII

    $logLines = if (Test-Path $LogFile) { @(Get-Content $LogFile).Count } else { 0 }
    $before   = (Get-ScheduledTaskInfo -TaskName $TaskName).LastRunTime
    Start-ScheduledTask -TaskName $TaskName
    Write-Host "Scheduled task '$TaskName': triggered for $($entry.id), following logs\llm-stack.log" -ForegroundColor DarkGray

    $started = Wait-Until {
        (Get-ScheduledTask -TaskName $TaskName).State -eq 'Running' -or
        (Get-ScheduledTaskInfo -TaskName $TaskName).LastRunTime -ne $before
    } 30 ''
    if (-not $started) { throw "The '$TaskName' task did not start. Check Task Scheduler on the PC." }

    # Stream the worker's log until the task finishes (the worker waits up to ~25 min for a first download).
    $deadline = (Get-Date).AddMinutes(28)
    do {
        Start-Sleep -Seconds 3
        if (Test-Path $LogFile) {
            $all = @(Get-Content $LogFile)
            if ($all.Count -gt $logLines) {
                $all[$logLines..($all.Count - 1)] | Where-Object { $_ -notmatch '^\*{5,}|^(Windows PowerShell transcript|Start time|End time|Username|RunAs User|Configuration Name|Machine|Host Application|Process ID|PS\w*Version|PSEdition|BuildVersion|CLRVersion|WSManStackVersion|PSRemotingProtocolVersion|SerializationVersion)' } |
                    ForEach-Object { Write-Host "  | $_" }
            }
            $logLines = $all.Count
        }
    } while ((Get-ScheduledTask -TaskName $TaskName).State -eq 'Running' -and (Get-Date) -lt $deadline)

    $result = (Get-ScheduledTaskInfo -TaskName $TaskName).LastTaskResult
    if ($result -ne 0 -and $result -ne 267009) {   # 267009 = still running
        Write-Host ("Scheduled task '{0}': worker exited with code {1}, see {2}" -f $TaskName, $result, $LogFile) -ForegroundColor Red
    }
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
    if ($running -and $running.Backend -eq 'strata') {
        Write-Host ("Model            : RUNNING  {0}  (127.0.0.1:{1}, Strata)" -f $running.Name, $running.Port) -ForegroundColor Green
    } elseif ((Test-TcpPort $UnslothPort) -and $running) {
        $via = if ($running.Backend -eq 'llamacpp') { 'llama.cpp direct' } else { 'Unsloth' }
        Write-Host ("Model            : RUNNING  {0}  (127.0.0.1:{1}, {2}, llama-server PID {3})" -f $running.Name, $UnslothPort, $via, $running.ProcessId) -ForegroundColor Green
    } elseif (Test-TcpPort $UnslothPort) {
        Write-Host ("Model            : API UP   (port {0}) but no model loaded" -f $UnslothPort) -ForegroundColor Yellow
    } else {
        Write-Host "Model            : NOT RUNNING" -ForegroundColor Red
    }

    if (Test-OpencodeRunning) {
        $listen = Get-NetTCPConnection -LocalPort $OpencodePort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        $pidText = if ($listen) { "PID $($listen.OwningProcess)" } else { "" }
        Write-Host ("OpenCode service : RUNNING  ({0})  [{1}]" -f $ServiceUrl, $pidText) -ForegroundColor Green
    } else {
        Write-Host "OpenCode service : NOT RUNNING" -ForegroundColor Red
    }

    if (-not $UseTailscale) { return }
    try {
        $serveStatus = Get-TailscaleServeStatus
        # First line is the tailnet URL, e.g. "https://host.tail...ts.net (tailnet only)" - drop the annotation.
        $tailnetUrl = ($serveStatus -split "`n" | Where-Object { $_.Trim() } | Select-Object -First 1).Trim() -replace '\s+\(.*\)$', ''
        if ($serveStatus -match ":$OpencodePort\b") {
            Write-Host ("Tailscale serve  : ACTIVE   ({0} -> 127.0.0.1:{1}, tailnet only)" -f $tailnetUrl, $OpencodePort) -ForegroundColor Green
        } else {
            Write-Host "Tailscale serve  : INACTIVE (port $OpencodePort not served)" -ForegroundColor Red
        }
    } catch {
        Write-Host "Tailscale serve  : UNKNOWN  ($($_.Exception.Message.Split("`n")[0]))" -ForegroundColor Red
    }
}

# --- main -------------------------------------------------------------------------

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

if ($Worker) {
    if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 5MB) { Remove-Item $LogFile -Force }
    Add-Content -Path $LogFile -Value ("==== worker start {0:yyyy-MM-dd HH:mm:ss} ====" -f (Get-Date))
    Start-Transcript -Path $LogFile -Append | Out-Null
    $code = 0
    try {
        $req = if (Test-Path $RequestFile) { @(Get-Content $RequestFile) } else { @() }
        $requested = if ($req.Count -gt 0) { $req[0].Trim() } else { '' }
        $force     = ($req.Count -gt 1 -and $req[1].Trim() -eq 'restart')
        if ($req.Count -gt 2 -and $req[2].Trim() -and $req[2].Trim() -ne $ConfigPath) {
            # A non-default config (benchmarks): reload it and its ports.
            $script:ConfigPath   = $req[2].Trim()
            $script:Config       = Read-StackConfig
            $script:UnslothPort  = if ($Config.unslothPort)  { [int]$Config.unslothPort }  else { 8888 }
            $script:OpencodePort = if ($Config.opencodePort) { [int]$Config.opencodePort } else { 4096 }
            $script:UseTailscale = ($Config.tailscaleServe -ne $false)
        }
        Remove-Item $RequestFile -ErrorAction SilentlyContinue
        Start-Stack (Get-ModelEntry $requested) $force
    } catch {
        Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
        $code = 1
    }
    Stop-Transcript | Out-Null
    exit $code
}

if ($List) {
    $running = Get-RunningModel
    foreach ($m in $Config.models) {
        $mark = if ($running -and $running.Id -eq $m.id) { '*' } elseif ($m.id -eq $Config.defaultModel) { 'd' } else { ' ' }
        Write-Host ("{0} {1,-20} {2}" -f $mark, $m.id, $m.name)
    }
    Write-Host "(* running, d default)" -ForegroundColor DarkGray
    exit 0
}

$ok = $true
try {
    if ($Stop) {
        Stop-Stack
        $ok = Test-StackDown
    } elseif (-not $Status) {
        # No -Model: keep whatever configured model is loaded, else start the default.
        $running = Get-RunningModel
        $entry = if ($Model) { Get-ModelEntry $Model } elseif ($running -and $running.Id -and ($Config.models | Where-Object { $_.id -eq $running.Id })) { Get-ModelEntry $running.Id } else { Get-ModelEntry '' }
        if (-not $Restart -and (Test-StackUp $entry.id)) {
            Write-Host "Everything is already running with $($entry.name)." -ForegroundColor Green
            if ($AutoStartAtLogon) { Register-StackTask }
        } else {
            if ($Direct) { Invoke-StackDirect $entry $Restart.IsPresent }
            else         { Invoke-StackTask   $entry $Restart.IsPresent }
        }
        $ok = Test-StackUp $entry.id
    }
} catch {
    Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
    $ok = $false
}
Show-Status
if (-not $ok) { exit 1 }
exit 0
