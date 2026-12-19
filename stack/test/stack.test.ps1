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

# 5. Save-StackCommit: commits stack.json alone; without a git identity it warns and returns.
$git = Get-GitExe
$repo = Join-Path $tmp 'repo'; New-Item -ItemType Directory $repo | Out-Null
function Get-PlodderRoot { return $script:repo }
& $git -C $repo init -q 2>&1 | Out-Null
& $git -C $repo config user.name 'Test'; & $git -C $repo config user.email 'test@example.invalid'
[IO.File]::WriteAllText((Join-Path $repo "stack.json"), $old); Set-Content (Join-Path $repo 'other.txt') 'a'
& $git -C $repo add -A; & $git -C $repo commit -q -m init 2>&1 | Out-Null
[IO.File]::WriteAllText((Join-Path $repo "stack.json"), $new); Set-Content (Join-Path $repo 'other.txt') 'b'
$script:said = @(); Save-StackCommit
Check 'commit: message names the change' (& $git -C $repo log -1 --format=%s) 'stack.json: models.qwen4-35b-a3b-strata-thinkingcap-q6.name'
Check 'commit: other.txt left uncommitted' ((& $git -C $repo status --porcelain) -join ',') ' M other.txt'
$script:said = @(); Save-StackCommit
Check 'commit: nothing to record, no new commit' (& $git -C $repo rev-list --count HEAD) 2
& $git -C $repo config --unset user.email; & $git -C $repo config --unset user.name
[IO.File]::WriteAllText((Join-Path $repo "stack.json"), $new2)
$keep = @($env:GIT_CONFIG_GLOBAL, $env:GIT_CONFIG_NOSYSTEM); $env:GIT_CONFIG_GLOBAL = (Join-Path $tmp 'empty.gitconfig'); $env:GIT_CONFIG_NOSYSTEM = '1'
Set-Content $env:GIT_CONFIG_GLOBAL ''
$script:said = @(); try { Save-StackCommit; $err = '' } catch { $err = "$_" } finally { $env:GIT_CONFIG_GLOBAL, $env:GIT_CONFIG_NOSYSTEM = $keep }
Check 'no identity: no error' $err ''
Check 'no identity: no commit' (& $git -C $repo rev-list --count HEAD) 2
Check 'no identity: a warning' ([bool](($script:said -join ' ') -match 'git')) $true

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

# 9. Final review I1: a launch file apply cannot build (an unsupported drafter, a misspelt strataBase) refuses the
#    start before anything is stopped, so the running model keeps running.
$script:state = @{ 'launch-q6' = 'ready'; 'launch-iq3' = 'stopped' }; $script:portOpen = $true; $script:calls = @(); $script:cli = @()
function Get-RunningModel { return [pscustomobject]@{ Id = 'q6' } }
function Invoke-StackCli([string[]]$Arguments) { $script:cli += ($Arguments -join ' '); if ($Arguments[0] -eq 'apply') { throw 'drafter mtp is not supported yet' }; return @() }
try { Start-Strata $IQ $true; $err = '' } catch { $err = "$_" }
Check 'apply fails: the start is refused' ([bool]($err -match 'not supported')) $true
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

# 8. Strata only.
$text = Get-Content $Script -Raw
foreach ($w in 'unsloth', 'llama', '8080') { Check "no '$w' in stack.ps1" ([bool]($text -match $w)) $false }

Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
if ($fails) { "$fails FAILED"; exit 1 } else { 'ALL OK'; exit 0 }
