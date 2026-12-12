# test-agents.ps1
# Checks the agents apply-config.ps1 generates from agents.json and roles.json, without touching the live config:
# it copies the live opencode.json to a temp file, runs apply-config.ps1 -InFile <copy> -OutFile <temp>, asserts on
# the parsed output, and checks the live file's SHA-256 is the same before and after. It never prints the config
# (it holds API keys): only agent ids, model ids and PASS/FAIL lines.
# Run: powershell -NoProfile -ExecutionPolicy Bypass -File test-agents.ps1

param([string]$LiveJson = (Join-Path $env:USERPROFILE '.config\opencode\opencode.json'))
$ErrorActionPreference = 'Stop'
$apply = Join-Path $PSScriptRoot 'apply-config.ps1'
$work = Join-Path $env:TEMP 'oc-test-agents'
if (Test-Path $work) { Remove-Item $work -Recurse -Force }
New-Item -ItemType Directory $work | Out-Null
$inFile = Join-Path $work 'in.json'
$outFile = Join-Path $work 'oc-test.json'

$fails = 0
function Check([string]$name, [bool]$ok) {
    if ($ok) { Write-Host "PASS  $name" } else { Write-Host "FAIL  $name"; $script:fails++ }
}

# Never run an apply-config that cannot take -InFile/-OutFile: an old one ignores them and writes the live file.
$params = (Get-Command $apply).Parameters
if (-not ($params -and $params.ContainsKey('InFile') -and $params.ContainsKey('OutFile'))) {
    Write-Host 'FAIL  apply-config.ps1 has no -InFile/-OutFile parameters (not run: it would write the live config)'
    exit 1
}

$backup = "$LiveJson.bak-harness-$(Get-Date -Format yyyyMMdd)"
$backupBefore = Test-Path $backup
$hashBefore = (Get-FileHash $LiveJson -Algorithm SHA256).Hash
Copy-Item $LiveJson $inFile
# The copies hold API keys: the work folder is deleted on every way out (Finish).
function Finish {
    Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
    if ($script:fails) { Write-Host "$script:fails check(s) failed"; exit 1 }
    Write-Host 'all checks passed'; exit 0
}

& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $apply -InFile $inFile -OutFile $outFile
$code = $LASTEXITCODE

$hashAfter = (Get-FileHash $LiveJson -Algorithm SHA256).Hash
Write-Host "live opencode.json SHA-256 before: $hashBefore"
Write-Host "live opencode.json SHA-256 after:  $hashAfter"
Check 'live opencode.json unchanged' ($hashBefore -eq $hashAfter)
Check 'no new backup of the live file' ((Test-Path $backup) -eq $backupBefore)
Check 'apply-config exit code 0' ($code -eq 0)
Check 'output file written' (Test-Path $outFile)
if ($code -ne 0 -or -not (Test-Path $outFile)) { Finish }

$out = Get-Content $outFile -Raw | ConvertFrom-Json
$live = Get-Content $inFile -Raw | ConvertFrom-Json
$agents = $out.agents
$ids = @($agents.PSObject.Properties.Name)

$generated = 'planner-local', 'planner-opus', 'planner-minimax', 'coder-local', 'task-coder-local', 'judge-local',
             'judge-opus', 'judge-minimax', 'quick-review-local', 'research-local', 'research-minimax', 'general-local'
$hidden = 'harness-worker', 'harness-reviewer', 'harness-reviewer-quick', 'harness-judge'
$expected = @($generated + $hidden)
Check "16 agent ids exactly (got: $($ids -join ', '))" (($ids.Count -eq 16) -and -not (Compare-Object ($ids | Sort-Object) ($expected | Sort-Object)))

function Allowed($id, $action) {
    $a = $agents.$id
    if (-not $a) { return $false }
    $last = $null
    foreach ($r in @($a.permissions)) { if (($r.action -eq $action -or $r.action -eq '*') -and $r.resource -eq '*') { $last = $r.effect } }
    return ($last -eq 'allow')
}

Check "planner-minimax.model is not minimax-m4-medium (got: $($agents.'planner-minimax'.model))" ($agents.'planner-minimax'.model -ne 'openrouter/minimax-m4-medium')
Check 'planner-minimax.model -eq openrouter/minimax-m4-low' ($agents.'planner-minimax'.model -eq 'openrouter/minimax-m4-low')
Check "judge-minimax.model -eq openrouter/minimax-m4-medium (got: $($agents.'judge-minimax'.model))" ($agents.'judge-minimax'.model -eq 'openrouter/minimax-m4-medium')
Check 'planner-opus.model -eq anthropic/claude-opus-5-5' ($agents.'planner-opus'.model -eq 'anthropic/claude-opus-5-5')
foreach ($id in $ids | Where-Object { $_ -like '*-opus' -or $_ -like '*-minimax' }) {
    foreach ($t in 'webfetch', 'websearch', 'shell') { Check "$id does not allow $t" (-not (Allowed $id $t)) }
}
Check 'planner-local allows webfetch' (Allowed 'planner-local' 'webfetch')
Check 'planner-local allows websearch' (Allowed 'planner-local' 'websearch')
Check 'planner-local allows harness_verify_plan' (Allowed 'planner-local' 'harness_verify_plan')
Check 'planner-minimax allows harness_verify_plan' (Allowed 'planner-minimax' 'harness_verify_plan')
Check 'research-local allows webfetch' (Allowed 'research-local' 'webfetch')
Check 'judge-local allows shell' (Allowed 'judge-local' 'shell')
Check 'coder-local allows edit and shell' ((Allowed 'coder-local' 'edit') -and (Allowed 'coder-local' 'shell'))
Check "default_agent -eq coder-local (got: $($out.default_agent))" ($out.default_agent -eq 'coder-local')
Check "coder-local runs on the effort-high think6144 variant (got: $($agents.'coder-local'.model))" ([string]$agents.'coder-local'.model -match '-effort-high-think6144$')
Check "judge-local runs on the effort-xhigh variant (got: $($agents.'judge-local'.model))" ([string]$agents.'judge-local'.model -match '-effort-xhigh$')

# Every system file exists; only the local planner and research prompts carry the web part.
$webLine = (Get-Content (Join-Path $PSScriptRoot 'agents\parts\web.md') -TotalCount 1)
foreach ($id in $ids) {
    $sys = [string]$agents.$id.system
    $path = if ($sys -match '^\{file:(.+)\}$') { $Matches[1] } else { $null }
    $exists = [bool]($path -and (Test-Path $path))
    Check "$id system file exists" $exists
    if ($exists) {
        $hasWeb = (Get-Content $path -Raw).Contains($webLine)
        $wantWeb = $id -in 'planner-local', 'research-local'
        Check "$id web part $(if ($wantWeb) { 'present' } else { 'absent' })" ($hasWeb -eq $wantWeb)
    }
}

# The hidden agents are today's worker, reviewer, reviewer-quick and judge under new ids: same permissions (after
# mapping the opencode folder each config points at), steps and prompt file.
function Root($sys) { if ([string]$sys -match '^\{file:(.+)/agents/[^/]+\}$') { $Matches[1] } else { $null } }
$newRoot = Root $agents.'harness-worker'.system
$oldRoot = Root $live.agents.worker.system
foreach ($pair in @(@('worker', 'harness-worker'), @('reviewer', 'harness-reviewer'), @('reviewer-quick', 'harness-reviewer-quick'), @('judge', 'harness-judge'))) {
    $old = $live.agents.($pair[0]); $new = $agents.($pair[1])
    if (-not $old) { Check "today's $($pair[0]) is in the live config" $false; continue }
    $oldPerm = ($old.permissions | ConvertTo-Json -Depth 10 -Compress)
    $newPerm = ($new.permissions | ConvertTo-Json -Depth 10 -Compress)
    if ($oldRoot -and $newRoot) {
        $oldPerm = $oldPerm.Replace($oldRoot, '<root>').Replace(($oldRoot -replace '/', '\\'), '<root>')
        $newPerm = $newPerm.Replace($newRoot, '<root>').Replace(($newRoot -replace '/', '\\'), '<root>')
    }
    Check "$($pair[1]) permissions identical to today's $($pair[0])" ($oldPerm -eq $newPerm)
    Check "$($pair[1]) steps identical to today's $($pair[0])" ([string]$old.steps -eq [string]$new.steps)
    Check "$($pair[1]) prompt file identical to today's $($pair[0])" ((Split-Path ([string]$old.system) -Leaf) -eq (Split-Path ([string]$new.system) -Leaf))
}

Finish
