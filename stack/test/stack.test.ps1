# Run on the PC: powershell -File stack\test\stack.test.ps1 [-Script <path to stack.ps1>]
# Loads stack.ps1's functions only (its main part never runs) and fakes Strata, the stack CLI and the scheduled task:
# touches no live service, no live config. Plan 2026-12-19-plodder-takeover-plan, Task 6 (ports the checks of
# start_llm_remote.test.ps1, plan 2026-12-19-strata-stop-shared-port).
param([string]$Script = (Join-Path $PSScriptRoot '..\stack.ps1'))
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\Paths.ps1')
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $Script), [ref]$null, [ref]$null)
foreach ($f in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
    . ([scriptblock]::Create($f.Extent.Text))
}
$fails = 0
function Check($name, $got, $want) { if ("$got" -eq "$want") { "OK   $name" } else { "FAIL $name : got '$got' want '$want'"; $script:fails++ } }
$tmp = Join-Path $env:TEMP ("stacktest-" + [guid]::NewGuid().ToString('N').Substring(0, 8)); New-Item -ItemType Directory $tmp | Out-Null

# Two models on one port, both served as "local" (stack.json since 2026-12-19). A serving profile reports 'ready'.
$Q6 = [pscustomobject]@{ id = 'q6'; name = 'Q6'; strataBase = 'launch-q6'; port = 8890 }
$IQ = [pscustomobject]@{ id = 'iq3'; name = 'IQ3'; strataBase = 'launch-iq3'; port = 8890 }
$Stack = [pscustomobject]@{ defaultModel = 'iq3'; models = @($IQ, $Q6); ports = [pscustomobject]@{ opencode = 4096; dashboard = 4097 }; tailscaleServe = $false }
# Fakes, defined after the script's functions so they win.
# These would reach the live services (a red run on 2026-12-22 stopped the PC's OpenCode): refused, never run.
foreach ($c in 'opencode', 'tailscale', 'Start-ScheduledTask', 'Stop-ScheduledTask', 'Stop-Process', 'Stop-ProcessTree') { Set-Item "function:$c" ([scriptblock]::Create("throw 'the test reached the live command $c'")) }
function Write-Host { $script:said += ($args | Where-Object { $_ -is [string] }) -join ' ' }
function Wait-Until([scriptblock]$cond, [int]$seconds, [string]$note) { return [bool](& $cond) }
function Test-TcpPort([int]$port) { return [bool]$script:portOpen }
function Get-StrataState($entry) { return [string]$script:state[[string]$entry.strataBase] }
function Invoke-Strata([string[]]$cliArgs) {
    $script:calls += ($cliArgs -join ' ')
    if ($cliArgs[0] -eq 'runtime' -and $cliArgs[1] -eq 'stop' -and $script:state[$cliArgs[3]] -eq 'ready') { $script:state[$cliArgs[3]] = 'stopped'; $script:portOpen = $false }
    return [pscustomobject]@{ Code = 0; Out = '' }
}

# 1. Stop with Q6 running: stops its profile only, no throw.
$script:state = @{ 'launch-iq3' = 'stopped'; 'launch-q6' = 'ready' }; $script:portOpen = $true; $script:calls = @()
try { Stop-Strata; $err = '' } catch { $err = "$_" }
Check 'stop: no error' $err ''
Check 'stop: only the running profile was stopped' ($script:calls -join ' | ') 'runtime stop --profile launch-q6'
Check 'stop: port closed' $script:portOpen $false

# 2. The running model is the one whose profile runs (both serve as "local").
$script:state = @{ 'launch-iq3' = 'stopped'; 'launch-q6' = 'ready' }; $script:portOpen = $true
Check 'running: Q6, not the first entry' (Get-RunningModel).Id 'q6'
$script:state = @{ 'launch-iq3' = 'ready'; 'launch-q6' = 'stopped' }
Check 'running: IQ3 when IQ3 runs' (Get-RunningModel).Id 'iq3'
$script:state = @{ 'launch-iq3' = ''; 'launch-q6' = '' }
Check 'running: state unreadable, port open: the first entry on the port' (Get-RunningModel).Id 'iq3'
$script:portOpen = $false
Check 'running: port closed: none' ([string](Get-RunningModel)) ''

# 3. A bad stack.json: Start says the check's lines and touches nothing (no stop, no start).
function Invoke-StackCli([string[]]$Arguments) {
    $script:cli += ($Arguments -join ' ')
    if ($Arguments[0] -eq 'check') { throw "models[0] (q6): unknown key `"effrot`"`ndefaultModel `"nope`" is not a model id" }
    return @()
}
$script:state = @{ 'launch-iq3' = 'ready'; 'launch-q6' = 'stopped' }; $script:portOpen = $true; $script:calls = @(); $script:cli = @(); $script:said = @()
$code = Invoke-Action -Action 'Start' -Model ''
Check 'bad file: exit 1' $code 1
Check 'bad file: the check was the only CLI call' ($script:cli -join ' | ') 'check'
Check 'bad file: Strata untouched' $script:calls.Count 0
Check 'bad file: each problem said' ([bool](($script:said -join "`n") -match 'unknown key "effrot"' -and ($script:said -join "`n") -match 'defaultModel "nope"')) $true

# 4. Get-StackChange: the key paths that changed, models by id.
$old = '{ "defaultModel": "iq3", "models": [ { "id": "iq3", "name": "IQ3" }, { "id": "qwen4-35b-a3b-strata-thinkingcap-q6", "name": "Qwen4 TC Q6_K", "effort": "xhigh" } ] }'
$new = '{ "defaultModel": "iq3", "models": [ { "id": "iq3", "name": "IQ3" }, { "id": "qwen4-35b-a3b-strata-thinkingcap-q6", "name": "Q6 renamed", "effort": "xhigh" } ] }'
Check 'change: a renamed model' ((Get-StackChange -Old $old -New $new) -join ',') 'models.qwen4-35b-a3b-strata-thinkingcap-q6.name'
$new2 = '{ "defaultModel": "q9", "models": [ { "id": "iq3", "name": "IQ3" }, { "id": "q9", "name": "Q9" } ], "agents": { "x": { "effort": "low" } } }'
Check 'change: default, a model gone, one added, an agent' ((Get-StackChange -Old $old -New $new2) -join ',') 'agents,defaultModel,models.q9,models.qwen4-35b-a3b-strata-thinkingcap-q6'
Check 'change: none' ((Get-StackChange -Old $old -New $old) -join ',') ''

# 5. Save-StackCommit (plan 2026-12-21-plodder-public-plan): stack.json's history is its own repo, data\settings.git,
#    made on first use with a fixed identity; only stack.json goes in; Get-CommittedStack reads the last record.
$git = Get-GitExe
$repo = Join-Path $tmp 'repo'; New-Item -ItemType Directory $repo | Out-Null
function Get-PlodderRoot { return $script:repo }
$keepData = $env:PLODDER_DATA; $env:PLODDER_DATA = Join-Path $tmp 'data'
$sgDir = Join-Path $env:PLODDER_DATA 'settings.git'
$keep = @($env:GIT_CONFIG_GLOBAL, $env:GIT_CONFIG_NOSYSTEM); $env:GIT_CONFIG_GLOBAL = (Join-Path $tmp 'empty.gitconfig'); $env:GIT_CONFIG_NOSYSTEM = '1'
Set-Content $env:GIT_CONFIG_GLOBAL ''
try {
    [IO.File]::WriteAllText((Join-Path $repo "stack.json"), $old); Set-Content (Join-Path $repo 'other.txt') 'a'
    Save-StackCommit
    Check 'settings: first record, no git identity needed' (& $git --git-dir $sgDir log -1 --format=%s) 'stack.json: first record'
    [IO.File]::WriteAllText((Join-Path $repo "stack.json"), $new)
    Save-StackCommit
    Check 'settings: message names the change' (& $git --git-dir $sgDir log -1 --format=%s) 'stack.json: models.qwen4-35b-a3b-strata-thinkingcap-q6.name'
    Check 'settings: only stack.json is recorded' ((& $git --git-dir $sgDir ls-tree --name-only HEAD) -join ',') 'stack.json'
    Save-StackCommit
    Check 'settings: nothing to record, no new commit' (& $git --git-dir $sgDir rev-list --count HEAD) 2
    Check 'settings: the last record reads back' (Get-CommittedStack).defaultModel (($new | ConvertFrom-Json).defaultModel)
    # Final review: from a subfolder (the tray runs from stack\), and a non-ASCII note (git show decodes it with the
    # console code page on PS 5.1): recorded once, then nothing to record.
    $accent = $new -replace '"defaultModel"', ('"_notes_x": "caf' + [char]0xE9 + '", "defaultModel"')
    [IO.File]::WriteAllText((Join-Path $repo "stack.json"), $accent, (New-Object Text.UTF8Encoding $false))
    New-Item -ItemType Directory (Join-Path $repo 'stack') -Force | Out-Null
    Push-Location (Join-Path $repo 'stack')
    try { Save-StackCommit; Save-StackCommit } finally { Pop-Location }
    Check 'settings: recorded from a subfolder, once' (& $git --git-dir $sgDir rev-list --count HEAD) 3
} finally { $env:GIT_CONFIG_GLOBAL, $env:GIT_CONFIG_NOSYSTEM = $keep; $env:PLODDER_DATA = $keepData }

# 6. A start while the stack task is already running is refused (one switch at a time; the queue refuses model jobs
#    while work runs, queue.ts).
function Register-StackTask { }
function Test-DesktopSession { return $true }
function Get-ScheduledTask { return [pscustomobject]@{ State = 'Running' } }
try { Invoke-StackTask $Q6 $true; $err = '' } catch { $err = "$_" }
Check 'task running: refused' ([bool]($err -match 'already running')) $true

# 7. OpenCode's config from stack.json: the unsloth provider and the old copies go, agents move to variants.
$frag = '{ "provider": { "strata": { "npm": "@ai-sdk/openai-compatible", "name": "Strata (Local)", "options": { "baseURL": "http://localhost:8890/v1", "apiKey": "none" }, "models": { "local": { "name": "IQ3", "variants": { "high-think6144": { "reasoning_effort": "high", "thinking_budget_tokens": 6144 } } } } } }, "model": "strata/local", "agents": { "harness-worker": "strata/local#high-think6144" }, "effort": { "low": "strata/local#low" } }'
function Invoke-StackCli([string[]]$Arguments) { if ($Arguments[0] -eq 'opencode') { return @($frag) }; return @() }
$OpencodeJson = Join-Path $tmp 'opencode.json'
Set-Content $OpencodeJson '{ "model": "unsloth/x", "small_model": "unsloth/x", "provider": { "unsloth": { "name": "U", "options": { "baseURL": "http://localhost:8888/v1" } }, "strata": { "models": { "local": {}, "local-effort-high-think6144": {} } }, "openrouter": { "name": "OR" } }, "agents": { "harness-worker": { "model": "strata/local-effort-high-think6144" }, "judge-old": { "model": "strata/local-effort-xhigh" }, "planner-opus": { "model": "anthropic/claude-opus-5-5" }, "coder-local": {} } }' -Encoding UTF8
Check 'sync: changed' (Sync-OpencodeConfig) $true
$oc = Get-Content $OpencodeJson -Raw | ConvertFrom-Json
Check 'sync: unsloth gone, others kept' (@($oc.provider.PSObject.Properties.Name) -join ',') 'strata,openrouter'
Check 'sync: one local model' (@($oc.provider.strata.models.PSObject.Properties.Name) -join ',') 'local'
Check 'sync: default and small model' "$($oc.model) $($oc.small_model)" 'strata/local strata/local'
Check 'sync: a listed agent on its variant' $oc.agents.'harness-worker'.model 'strata/local#high-think6144'
Check 'sync: an unlisted agent on an old copy goes to the plain model' ([bool]$oc.agents.'judge-old'.PSObject.Properties['model']) $false
Check 'sync: a cloud agent kept' $oc.agents.'planner-opus'.model 'anthropic/claude-opus-5-5'
Check 'sync: second run, no change' (Sync-OpencodeConfig) $false

# 9. Final review I1: a model apply refuses (not in stack.json, a bad stack.json) refuses the start before anything
#    is stopped, so the running model keeps running.
$script:state = @{ 'launch-q6' = 'ready'; 'launch-iq3' = 'stopped' }; $script:portOpen = $true; $script:calls = @(); $script:cli = @()
function Get-RunningModel { return [pscustomobject]@{ Id = 'q6' } }
function Invoke-StackCli([string[]]$Arguments) { $script:cli += ($Arguments -join ' '); if ($Arguments[0] -eq 'apply') { throw 'no model "iq3" in stack.json' }; return @() }
try { Start-Strata $IQ $true; $err = '' } catch { $err = "$_" }
Check 'apply fails: the start is refused' ([bool]($err -match 'no model')) $true
Check 'apply fails: the dry run came first' ($script:cli -join ' | ') 'apply iq3 --dry'
Check 'apply fails: nothing stopped' ($script:calls -join ' | ') ''
Check 'apply fails: Q6 still serving' $script:state['launch-q6'] 'ready'

# 10. Final review I2: Restart with no -Model loads stack.json's defaultModel, even while another model runs; a plain
#     Start keeps the loaded one.
function Read-Stack { return $script:Stack }
function Invoke-StackTask($entry, [bool]$force) { $script:started = "$($entry.id) $force" }
function Test-StackUp([string]$id) { return $true }
function Show-Status { }
function Save-StackCommit { }
$script:started = ''; [void](Invoke-Action -Action 'Restart' -Model '')
Check 'restart, no model: the default (iq3) while q6 runs' $script:started 'iq3 True'
$script:started = ''; function Test-StackUp([string]$id) { return $false }; [void](Invoke-Action -Action 'Start' -Model '')
Check 'start, no model: the loaded one (q6)' $script:started 'q6 False'

# 11. Final review I3: every problem line of a refused file starts with ERROR:, so the tray's balloon (the last line
#     matching ERROR) shows a problem, not just the header.
function Read-Stack { throw "stack.json has a problem; nothing was changed:`nmodels[0] (q6): unknown key ""effrot""`nagents.harness-workr: not an agent" }
$script:said = @(); [void](Invoke-Action -Action 'Restart' -Model '')
$errLines = @($script:said | ForEach-Object { $_ -split "`n" } | Where-Object { $_ -match '^ERROR' } | ForEach-Object { $_ -replace ' -ForegroundColor.*$', '' })   # the fake Write-Host keeps the switch words
Check 'refused file: each line marked ERROR' $errLines.Count 3
Check 'refused file: the last ERROR line is a problem' ($errLines[-1]) 'ERROR: agents.harness-workr: not an agent'

# 12. Final review M1: non-ASCII text survives. (a) the CLI's output reaches PowerShell as UTF-8: a model name with a
#     middle dot and an umlaut, through the real stack/cli.ts in a scratch copy of the repo.
$nb = "Qwen4 $([char]0x00B7) $([char]0x00DC)ber"
$croot = Join-Path $tmp 'cliroot'; New-Item -ItemType Directory (Join-Path $croot 'stack'), (Join-Path $croot 'opencode') | Out-Null
$srcRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Copy-Item (Join-Path $srcRoot 'stack\*.ts') (Join-Path $croot 'stack'); Copy-Item (Join-Path $srcRoot 'opencode\agents.json') (Join-Path $croot 'opencode')
$sj = [IO.File]::ReadAllText((Join-Path $srcRoot 'stack.example.json')) | ConvertFrom-Json
($sj.models | Where-Object { $_.id -eq $sj.defaultModel }).name = $nb
[IO.File]::WriteAllText((Join-Path $croot 'stack.json'), ($sj | ConvertTo-Json -Depth 20), (New-Object Text.UTF8Encoding $false))
. (Join-Path $PSScriptRoot '..\Paths.ps1')   # the real Invoke-StackCli again
function Get-PlodderRoot { return $script:croot }
$fragOut = try { ((Invoke-StackCli @('opencode')) -join "`n" | ConvertFrom-Json).provider.strata.models.local.name } catch { "threw: $_" }
Check 'utf8: a non-ASCII model name comes through the CLI' ($fragOut -ceq $nb) $true
# (b) opencode.json (UTF-8, no BOM) keeps its non-ASCII text, and a second sync sees no change.
$frag = '{ "provider": { "strata": { "name": "Strata (Local)", "models": { "local": { "name": "' + $nb + '" } } } }, "model": "strata/local", "agents": {} }'
function Invoke-StackCli([string[]]$Arguments) { return @($script:frag) }
[IO.File]::WriteAllText($OpencodeJson, ('{ "model": "strata/local", "agents": { "x": { "description": "caf' + [char]0x00E9 + '" } } }'), (New-Object Text.UTF8Encoding $false))
[void](Sync-OpencodeConfig)
$back = [IO.File]::ReadAllText($OpencodeJson, [Text.Encoding]::UTF8) | ConvertFrom-Json
Check 'utf8: opencode.json keeps its own non-ASCII text' ($back.agents.x.description -ceq ('caf' + [char]0x00E9)) $true
Check 'utf8: the model name written as is' ($back.provider.strata.models.local.name -ceq $nb) $true
Check 'utf8: a second sync changes nothing' (Sync-OpencodeConfig) $false
# Final review M14: a note beside opencode.json says which parts come from stack.json (OpenCode drops unknown keys
# inside the file, so the mark lives beside it, as the launch files' GENERATED.txt does).
$note = "$OpencodeJson.PLODDER.txt"
Check 'sync: a note beside opencode.json' ([bool]((Test-Path $note) -and ((Get-Content $note -Raw) -match 'stack\.json'))) $true

# 13. Final review M10: a stack.json that does not parse still gives its dataDir and secretsDir.
$broken = "{`n  `"dataDir`": `"E:\\PlodderData`",`n  `"secretsDir`": `"keys`",`n  `"models`": [ { `"id`": `"x`", }`n"
$r = ConvertFrom-StackText $broken
Check 'broken file: dataDir still read' $r.dataDir 'E:\PlodderData'
Check 'broken file: secretsDir still read' $r.secretsDir 'keys'
Check 'not json at all: nothing' (@((ConvertFrom-StackText 'nope').PSObject.Properties).Count) 0

# 14. Final review M2: Stop and Status work with a stack.json the check refuses: a warning, then the file as it
#     parses (or, when it does not parse, the last committed one).
function Read-Stack { throw "stack.json has a problem; nothing was changed:`nagents.x: not an agent" }
function Get-PlodderStackRaw { return [pscustomobject]@{ defaultModel = 'iq3'; models = @($IQ, $Q6) } }
function Stop-Strata { $script:stopped = $true }
function Get-RunningModel { return $null }
function Show-Status { $script:shown = $true }
$script:stopped = $false; $script:said = @()
$code = Invoke-Action -Action 'Stop' -Model ''
Check 'refused file: Stop still stops' "$code $script:stopped" '0 True'
Check 'refused file: Stop warns about the file' ([bool](($script:said -join "`n") -match 'WARNING: agents.x: not an agent')) $true
$script:shown = $false; Check 'refused file: Status still shows' "$(Invoke-Action -Action 'Status' -Model '') $script:shown" '0 True'
function Get-PlodderStackRaw { return [pscustomobject]@{ dataDir = 'x' } }
function Get-CommittedStack { return [pscustomobject]@{ defaultModel = 'q6'; models = @($Q6) } }
$script:stopped = $false; [void](Invoke-Action -Action 'Stop' -Model '')
Check 'unparsable file: Stop uses the committed models' "$script:stopped $(@($script:Stack.models).Count)" 'True 1'
$script:said = @(); Check 'refused file: Restart still refused' (Invoke-Action -Action 'Restart' -Model '') 1

# 15. Final review M14: a missing opencode.exe is said plainly, not read from a stale exit code.
. (Join-Path $PSScriptRoot '..\Paths.ps1')
function Get-PlodderRoot { return $script:croot }
$keepProfile = $env:USERPROFILE; $env:USERPROFILE = $tmp; $global:LASTEXITCODE = 0; $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
try { $o = Invoke-StackCli @('check'); $err = "returned: $o" } catch { $err = "$_" } finally { $env:USERPROFILE = $keepProfile; $ErrorActionPreference = $eap }
Check 'no opencode.exe: a plain error' ([bool]($err -match 'opencode\.exe not found')) $true

# 16. Final review M14: a changed key with a double quote in it is committed with that name (into data\settings.git).
function Get-PlodderRoot { return $script:repo }
foreach ($f in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -in 'Save-StackCommit', 'Get-StackChange', 'Get-SettingsGit' }, $false)) { . ([scriptblock]::Create($f.Extent.Text)) }   # section 10 faked it
$keepData = $env:PLODDER_DATA; $env:PLODDER_DATA = Join-Path $tmp 'data'
try {
    [IO.File]::WriteAllText((Join-Path $repo 'stack.json'), '{ "defaultModel": "q9", "_say \"hi\"": 1 }')
    $script:said = @(); Save-StackCommit
    Check 'commit: a quote in the key kept' ([bool]((& $git --git-dir $sgDir log -1 --format=%s) -like 'stack.json: *_say "hi"*')) $true
} finally { $env:PLODDER_DATA = $keepData }

# 8. Strata only.
$text = Get-Content $Script -Raw
foreach ($w in 'unsloth', 'llama', '8080') { Check "no '$w' in stack.ps1" ([bool]($text -match $w)) $false }

# 10. Plan 2026-12-20-strata-standard-setup: the CLI is the desktop app's (control\bin\strata.cmd); the newest
#     %LOCALAPPDATA%\Strata\terminal folder only when the app has none (terminal\0.1.76 outlived app 0.2.35).
$app = Join-Path $tmp 'app'; $term = Join-Path $tmp 'terminal'
foreach ($d in "$app\control\bin", "$term\0.1.76\bin", "$term\0.1.9\bin") { New-Item -ItemType Directory -Force $d | Out-Null }
foreach ($f in "$app\control\bin\strata.cmd", "$term\0.1.76\bin\strata.cmd", "$term\0.1.9\bin\strata.cmd") { Set-Content $f '' }
Check 'cli: the app first' (Get-StrataCmd "`"$app`"" $term) "$app\control\bin\strata.cmd"
Check 'cli: no app, the newest terminal' (Get-StrataCmd '' $term) "$term\0.1.76\bin\strata.cmd"
Check 'cli: an app folder without the CLI' (Get-StrataCmd $term $term) "$term\0.1.76\bin\strata.cmd"

# OpenCode reads its config only when it starts: a config written after the running OpenCode started (apply-config's
# agents and tools) needs a restart too (plan 2026-12-20-visual-review-take-shots, deploy).
[IO.File]::WriteAllText($OpencodeJson, '{}')
$written = (Get-Item $OpencodeJson).LastWriteTime
Check 'stale: config written after OpenCode started' (Test-OpencodeConfigNewer $written.AddMinutes(-5)) $true
Check 'stale: OpenCode started after the config' (Test-OpencodeConfigNewer $written.AddMinutes(5)) $false
Check 'stale: start time unknown' (Test-OpencodeConfigNewer $null) $false

# 17. The UI (OpenCode + the dashboard) and the model start and stop on their own (plan
#     2026-12-22-model-separate-from-plodder; operator: "separating the UI and the engine").
foreach ($f in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -in 'Invoke-Action', 'Start-Stack', 'Start-App', 'Stop-App', 'Test-AppUp', 'Test-AppDown', 'Get-RunningModel' }, $false)) { . ([scriptblock]::Create($f.Extent.Text)) }
$up = @{}; $log = @(); $Direct = $true
$Stack = [pscustomobject]@{ defaultModel = 'iq3'; models = @($IQ, $Q6); ports = [pscustomobject]@{ opencode = 4096; dashboard = 4097 }; tailscaleServe = $false }
function Read-Stack { return $script:Stack }
function Get-StrataState($entry) { if ($entry.id -eq 'iq3' -and $script:up.model) { 'ready' } else { 'stopped' } }
function Test-TcpPort([int]$port) { switch ($port) { 8890 { [bool]$script:up.model } 4096 { [bool]$script:up.opencode } 4097 { [bool]$script:up.dashboard } } }
function Test-OpencodeRunning { return [bool]$script:up.opencode }
function Test-DashboardRunning { return [bool]$script:up.dashboard }
function Test-UseTailscale { return $false }
function Stop-Strata { $script:log += 'model off'; $script:up.model = $false }
function Start-Strata($entry, [bool]$force) { $script:log += 'model on'; if ($script:modelBreaks) { throw 'the model broke' }; $script:up.model = $true }
function Start-Opencode { if (-not $script:up.opencode) { $script:log += 'opencode on'; $script:up.opencode = $true } }
function Stop-Opencode { $script:log += 'opencode off'; $script:up.opencode = $false }
function Start-Dashboard { if (-not $script:up.dashboard) { $script:log += 'dashboard on'; $script:up.dashboard = $true } }
function Stop-Dashboard { $script:log += 'dashboard off'; $script:up.dashboard = $false }
function Sync-OpencodeConfig([string]$id) { return $false }
function Test-OpencodeConfigNewer($started) { return $false }
function Get-OpencodeStartTime { return $null }
function Save-StackCommit { }
function Show-Status { }
$up = @{ model = $true; opencode = $true; dashboard = $true }; $log = @()
Check 'split: Stop is the model only' "$(Invoke-Action -Action 'Stop' -Model '') $($log -join ',')" '0 model off'
Check 'split: the UI is still up after Stop' "$($up.opencode) $($up.dashboard)" 'True True'
$up = @{ model = $true; opencode = $true; dashboard = $true }; $log = @()
Check 'split: StopApp is the dashboard and OpenCode' "$(Invoke-Action -Action 'StopApp' -Model '') $($log -join ',')" '0 dashboard off,opencode off'
Check 'split: the model still runs after StopApp' $up.model True
$up = @{ model = $false; opencode = $false; dashboard = $false }; $log = @()
Check 'split: StartApp starts both, no model' "$(Invoke-Action -Action 'StartApp' -Model '') $($log -join ',')" '0 opencode on,dashboard on'
$log = @(); Check 'split: StartApp again does nothing' "$(Invoke-Action -Action 'StartApp' -Model '') $($log -join ',')" '0 '
$up = @{ model = $false; opencode = $false; dashboard = $true }; $log = @(); $modelBreaks = $true
try { Start-Stack $IQ $false } catch { }
Check 'split: OpenCode is up even when the model fails to start' "$($up.opencode) $($log -join ',')" 'True opencode on,model on'
function Read-Stack { throw 'stack.json has a problem' }
function Get-PlodderStackRaw { return $script:Stack }
$up = @{ model = $false; opencode = $false; dashboard = $false }; $log = @()
Check 'split: StartApp works with a refused stack.json (the dashboard shows the problem)' "$(Invoke-Action -Action 'StartApp' -Model '') $($log -join ',')" '0 opencode on,dashboard on'

# Review 2026-12-22: a dashboard that will not stop does not keep OpenCode running, and Tailscale being logged out
# keeps neither the model nor the dashboard from starting (it is said, and the action still ends as failed).
function Stop-Dashboard { throw 'Dashboard: still running after stop attempt' }
$up = @{ model = $true; opencode = $true; dashboard = $true }; $log = @()
try { Stop-App } catch { }
Check 'split: OpenCode stops even when the dashboard does not' $up.opencode False
foreach ($f in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Start-Opencode' }, $false)) { . ([scriptblock]::Create($f.Extent.Text)) }
function Test-UseTailscale { return $true }
function Test-TailscaleServing { return $false }
function tailscale { $global:LASTEXITCODE = 1; 'not logged in' }
$up = @{ model = $false; opencode = $true; dashboard = $false }; $log = @(); $modelBreaks = $false; $script:said = @()
try { Start-Stack $IQ $false; Start-App } catch { }
Check 'split: Tailscale down: the model and the dashboard still start' ($log -join ',') 'model on,dashboard on'
Check 'split: Tailscale down: said as an ERROR line' ([bool](($script:said -join "`n") -match 'ERROR: tailscale serve')) $true
Check 'split: Tailscale down: StartApp ends as failed' (Test-AppUp) $false

# Stop takes down OpenCode's own route only. Without --set-path, `off` removes every route on the port (someone's /plodder
# to the dashboard too) and asks yes or no first when there is more than one.
foreach ($f in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Stop-Opencode' }, $false)) { . ([scriptblock]::Create($f.Extent.Text)) }
$script:routes = @('/', '/plodder'); $script:tsCalls = @()
function Test-OpencodeRunning { return $false }
function Test-TailscaleServing { return ($script:routes -contains '/') }
function tailscale {
    $script:tsCalls += ($args -join ' '); $global:LASTEXITCODE = 0
    if ($args -contains 'off') { $path = @($args | Where-Object { $_ -like '--set-path=*' }) -replace '^--set-path=', ''; $script:routes = @($script:routes | Where-Object { $path -and $_ -ne $path[0] }) }
}
Stop-Opencode
Check 'stop: only OpenCode''s Tailscale route goes' ($script:routes -join ',') '/plodder'
Check 'stop: one Tailscale call' $script:tsCalls.Count 1

Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
if ($fails) { "$fails FAILED"; exit 1 } else { 'ALL OK'; exit 0 }
