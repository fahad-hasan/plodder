# Run on the PC: powershell -File <pc-scripts>\test\start_llm_remote.test.ps1 [-Script <path to start_llm_remote.ps1>]
# Loads the script's functions only (its main part never runs) and fakes Strata: touches no live service.
# Plan 2026-12-19-strata-stop-shared-port.
param([string]$Script = (Join-Path $PSScriptRoot '..\start_llm_remote.ps1'))
$ErrorActionPreference = 'Stop'
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $Script), [ref]$null, [ref]$null)
foreach ($f in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
    . ([scriptblock]::Create($f.Extent.Text))
}
$fails = 0
function Check($name, $got, $want) { if ("$got" -eq "$want") { "OK   $name" } else { "FAIL $name : got '$got' want '$want'"; $script:fails++ } }

# Two entries on one port with one served name, as llm-stack.json since 2026-12-14 (Q5 listed first).
# A serving profile reports state 'ready' (strata runtime status, 2026-12-19), not 'running'.
$Q5 = [pscustomobject]@{ id = 'q5'; name = 'Q5'; backend = 'strata'; strataProfile = 'p-q5'; port = 8890; servedModel = 'shared' }
$TC = [pscustomobject]@{ id = 'tc'; name = 'TC'; backend = 'strata'; strataProfile = 'p-tc'; port = 8890; servedModel = 'shared' }
$Config = [pscustomobject]@{ models = @($Q5, $TC) }
# Fakes, defined after the script's functions so they win.
function Get-StrataModels { return ,@($Config.models) }
function Get-LlamaProcesses { }
function Write-Host { }
function Wait-Until([scriptblock]$cond, [int]$seconds, [string]$note) { return [bool](& $cond) }
function Test-TcpPort([int]$port) { return [bool]$script:portOpen }
function Get-StrataState($entry) { return [string]$script:state[[string]$entry.strataProfile] }
function Invoke-Strata([string[]]$cliArgs) {
    $script:calls += ($cliArgs -join ' ')
    if ($cliArgs[0] -eq 'runtime' -and $cliArgs[1] -eq 'stop' -and $script:state[$cliArgs[3]] -eq 'ready') { $script:state[$cliArgs[3]] = 'stopped'; $script:portOpen = $false }
    return [pscustomobject]@{ Code = 0; Out = '' }
}
function Invoke-RestMethod { return [pscustomobject]@{ data = @([pscustomobject]@{ id = 'shared' }) } }

# 1. Stop with ThinkingCap running: stops its profile only, no throw.
$script:state = @{ 'p-q5' = 'stopped'; 'p-tc' = 'ready' }; $script:portOpen = $true; $script:calls = @()
try { Stop-Strata; $err = '' } catch { $err = "$_" }
Check 'stop: no error' $err ''
Check 'stop: only the running profile was stopped' ($script:calls -join ' | ') 'runtime stop --profile p-tc'
Check 'stop: port closed' $script:portOpen $false

# 2. The running model on a shared served name is the entry whose profile runs.
$script:state = @{ 'p-q5' = 'stopped'; 'p-tc' = 'ready' }; $script:portOpen = $true
Check 'running: ThinkingCap, not the first entry' (Get-RunningModel).Id 'tc'
$script:state = @{ 'p-q5' = 'ready'; 'p-tc' = 'stopped' }
Check 'running: Q5 when Q5 runs' (Get-RunningModel).Id 'q5'

# 3. State unreadable: the old behaviour, the port decides.
$script:state = @{ 'p-q5' = ''; 'p-tc' = '' }; $script:portOpen = $false; $script:calls = @()
Stop-Strata
Check 'unknown state, port closed: nothing stopped' $script:calls.Count 0
$script:state = @{ 'p-q5' = ''; 'p-tc' = '' }; $script:portOpen = $true
Check 'unknown state, port open: first entry on the port' (Get-RunningModel).Id 'q5'

if ($fails) { "$fails FAILED"; exit 1 } else { 'ALL OK'; exit 0 }
