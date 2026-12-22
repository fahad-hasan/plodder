# Run on the PC: powershell -File stack\test\plodder.test.ps1
# Checks plodder.ps1 -SelfTest (menu and tooltip, no desktop needed). Plan 2026-12-19-plodder-takeover-plan, Task 7.
$ErrorActionPreference = 'Stop'
$Script = Join-Path $PSScriptRoot '..\plodder.ps1'
$Root = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$fails = 0
function Check($name, $got, $want) { if ("$got" -eq "$want") { "OK   $name" } else { "FAIL $name : got '$got' want '$want'"; $script:fails++ } }
function SelfTest([string]$stackFile) {
    $keep = $env:PLODDER_STACK; if ($stackFile) { $env:PLODDER_STACK = $stackFile }
    try { return @(powershell -NoProfile -STA -ExecutionPolicy Bypass -File $Script -SelfTest 2>&1 | ForEach-Object { "$_" }) } finally { $env:PLODDER_STACK = $keep }
}

# 1. The menu, in order, from the repo's stack.json (IQ3 is the default).
$out = SelfTest ''
$items = @($out | Where-Object { $_ -like 'item: *' } | ForEach-Object { $_.Substring(6) })
$stack = Get-Content (Join-Path $Root 'stack.json') -Raw | ConvertFrom-Json
$rows = @($stack.models | ForEach-Object { if ($_.id -eq $stack.defaultModel) { "$($_.name)  (active)" } else { "Activate $($_.name)" } })
$want = @('Plodder') + $rows + @('Restart model', 'Stop model', 'Start Plodder', 'Stop Plodder', 'Start everything', 'Open dashboard', 'Edit settings (stack.json)', 'Open README', 'Open logs', 'Speed check', 'Quit')
Check 'menu: items in order' ($items -join ' | ') ($want -join ' | ')
Check 'menu: the active row names the default' ([bool]($items -contains 'Qwen4 TC IQ3_XXS  (active)')) $true

# 2. Tooltip: "Plodder · <name>" for the running default; at most 63 characters for a long name.
Check 'tooltip: the live default' (($out | Where-Object { $_ -like 'tooltip: *' } | Select-Object -First 1) -replace '^tooltip: ', '') "Plodder $([char]0x00B7) Qwen4 TC IQ3_XXS"
$tmp = Join-Path $env:TEMP ("plodder-test-" + [guid]::NewGuid().ToString('N').Substring(0, 8)); New-Item -ItemType Directory $tmp | Out-Null
$long = $stack | ConvertTo-Json -Depth 20 | ConvertFrom-Json
($long.models | Where-Object { $_.id -eq $long.defaultModel }).name = ('N' * 100)
[IO.File]::WriteAllText((Join-Path $tmp 'stack.json'), ($long | ConvertTo-Json -Depth 20))
$out2 = SelfTest (Join-Path $tmp 'stack.json')
$tip2 = ($out2 | Where-Object { $_ -like 'tooltip: *' } | Select-Object -First 1) -replace '^tooltip: ', ''
Check 'tooltip: at most 63 characters for a 100-character name' ([bool]($tip2.Length -le 63 -and $tip2.StartsWith("Plodder $([char]0x00B7) NNN"))) $true

# 3. Balloon titles say Plodder; no old names anywhere in the app.
$titles = @($out | Where-Object { $_ -like 'balloon: *' } | ForEach-Object { $_.Substring(9) })
Check 'balloons: titles start with Plodder' ([bool]($titles.Count -gt 0 -and -not ($titles | Where-Object { $_ -notlike 'Plodder*' }))) $true
$text = (Get-Content $Script -Raw) + (Get-Content (Join-Path $PSScriptRoot '..\Plodder.cs') -Raw) + (Get-Content (Join-Path $PSScriptRoot '..\install.ps1') -Raw)
foreach ($w in 'LLM', 'Unsloth', 'llama') { Check "no '$w' in the app" ([bool]($text -cmatch $w)) $false }

Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
# 4. Final review I4 (operator 2026-12-20: "Ask first"): while a queue job runs, Activate, Restart model and Stop model
#    ask before taking the model away; with no job, or no dashboard, they go ahead without asking.
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $Script), [ref]$null, [ref]$null)
$fns = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -in 'Get-QueueJob', 'Confirm-ModelChange' }, $false))
Check 'queue: the check exists' $fns.Count 2
foreach ($f in $fns) { . ([scriptblock]::Create($f.Extent.Text)) }
function Read-Stack { [pscustomobject]@{ ports = [pscustomobject]@{ dashboard = 4097 } } }
function Get-Port($s, [string]$k, [int]$def) { 4097 }
function Show-Question([string]$text) { $script:asked = $text; return $script:answer }
function Invoke-RestMethod { param($Uri, $TimeoutSec) $script:url = $Uri; if ($script:down) { throw 'refused' }; [pscustomobject]@{ tasks = $script:tasks } }
$script:down = $false; $script:asked = ''
$script:tasks = @([pscustomobject]@{ state = 'done'; text = 'old' }, [pscustomobject]@{ state = 'running'; text = 'Build the racer track editor' })
if ($fns.Count -eq 2) {
    $script:answer = $false; $r1 = Confirm-ModelChange 'Restart model'
    Check 'queue: job running, No: not done' $r1 $false
    Check 'queue: the question names the job and the action' ([bool]($script:asked -match 'Build the racer track editor' -and $script:asked -match 'Restart model')) $true
    Check 'queue: asked the dashboard' $script:url 'http://127.0.0.1:4097/api/queue'
    $script:answer = $true; Check 'queue: job running, Yes: done' (Confirm-ModelChange 'Stop model') $true
    $script:asked = ''; $script:tasks = @([pscustomobject]@{ state = 'queued'; text = 'later' })
    Check 'queue: no running job: done without asking' "$(Confirm-ModelChange 'Restart model') [$script:asked]" 'True []'
    $script:down = $true; Check 'queue: dashboard down: done without asking' "$(Confirm-ModelChange 'Restart model') [$script:asked]" 'True []'
}
$body = (Get-Content $Script -Raw)
foreach ($l in 'Restart model', 'Stop model', 'Stop Plodder') { Check "queue: '$l' asks first" ([bool]($body -match ("Add-Item '" + $l + "' \{ if \(Confirm-ModelChange"))) $true }
Check 'queue: Activate asks first' ([bool]($body -match 'param\(\$sender, \$e\)\s+if \(-not \(Confirm-ModelChange')) $true

# 5. Final review M3: Activate keeps the old default to put back; a failed restart puts it back and says so.
$fns = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Complete-Action' }, $false))
foreach ($f in $fns) { . ([scriptblock]::Create($f.Extent.Text)) }
function Update-Tray { }
function Show-Balloon([string]$title, [string]$text, [string]$kind = 'Info') { $script:balloon = "$title|$text" }
function Set-DefaultModel([string]$Path, [string]$Id) { $script:reverted = $Id; 'changed' }
function Get-StatusText($st) { 'status' }
$ActionLog = Join-Path $env:TEMP 'plodder-test-action.log'; Set-Content $ActionLog 'ERROR: it broke'
$script:reverted = ''
$script:busy = @{ Process = [pscustomobject]@{ HasExited = $true; ExitCode = 1 }; Label = 'Activating Q6'; Revert = 'iq3' }
Complete-Action
Check 'activate failed: old default put back' $script:reverted 'iq3'
Check 'activate failed: the balloon says so' ([bool]($script:balloon -match 'iq3')) $true
$script:reverted = ''
$script:busy = @{ Process = [pscustomobject]@{ HasExited = $true; ExitCode = 0 }; Label = 'Activating Q6'; Revert = 'iq3' }
Complete-Action
Check 'activate worked: nothing put back' $script:reverted ''
Check 'activate passes the old default to Start-Action' ([bool]($body -match 'Start-Action \$StackPs1 @\(.*-Model.*\) "Activating \$\(\$sender\.Tag\.name\)" \$prev')) $true
Remove-Item $ActionLog -ErrorAction SilentlyContinue

# 6. Final review M13: the Speed check also asks first while a queue job runs.
Check "queue: 'Speed check' asks first" ([bool]($body -match "Add-Item 'Speed check' \{ if \(Confirm-ModelChange 'Speed check' '")) $true

Check 'refused stack.json: Stop model stays usable' ([bool]($body -match "'Stopping the model' \} \} \(-not \`$busy -and \(\`$st\.ModelUp -or -not \`$st\.Active\)\)")) $true

# 7. The UI and the model are separate (plan 2026-12-22-model-separate-from-plodder): with OpenCode up and the model
#    stopped the tooltip says so, instead of "partly running".
$fns = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-Tip' }, $false))
foreach ($f in $fns) { . ([scriptblock]::Create($f.Extent.Text)) }
$Dot = [char]0x00B7
Check 'tooltip: model stopped, UI up' (Get-Tip 'partial' ([pscustomobject]@{ ModelUp = $false; OpencodeUp = $true })) "Plodder $Dot model stopped"
Check 'tooltip: model up, OpenCode down' (Get-Tip 'partial' ([pscustomobject]@{ ModelUp = $true; OpencodeUp = $false })) "Plodder $Dot partly running"

if ($fails) { "$fails FAILED"; exit 1 } else { 'ALL OK'; exit 0 }
