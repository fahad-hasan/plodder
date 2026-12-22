# test-agents.ps1
# Checks the agents apply-config.ps1 generates from agents.json and stack.json, without touching the live config:
# it copies the live opencode.json to a temp file, runs apply-config.ps1 -InFile <copy> -OutFile <temp>, asserts on
# the parsed output, and checks the live file's SHA-256 is the same before and after. It never prints the config
# (it holds API keys): only agent ids, model ids and PASS/FAIL lines. The temp folder (copies with keys) is removed on
# every way out, errors included.
# The harness-* agents are compared with today's entries pinned in test-fixtures\today-hidden-agents.json (agent
# entries only, no keys), not with the live file, whose old ids go at the switch-over.
# Run: powershell -NoProfile -ExecutionPolicy Bypass -File test-agents.ps1

param([string]$LiveJson = (Join-Path $env:USERPROFILE '.config\opencode\opencode.json'))
$ErrorActionPreference = 'Stop'
$apply = Join-Path $PSScriptRoot 'apply-config.ps1'
$fixture = Join-Path $PSScriptRoot 'test-fixtures\today-hidden-agents.json'
$work = Join-Path $env:TEMP 'oc-test-agents'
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

# Runs apply-config in a child PowerShell with the given argument text (so an empty string reaches it as one) and
# returns its exit code and the message it failed with. Only the failure message is kept, never other output.
function Run-Apply([string]$argText) {
    $ErrorActionPreference = 'Continue'
    $cmd = "try { & '$apply' $argText | Out-Null; exit 0 } catch { Write-Output ('ERR: ' + `$_.Exception.Message); exit 1 }"
    $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($cmd))
    $text = (& powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand $enc 2>&1 | Out-String)
    @{ code = $LASTEXITCODE; text = $text }
}

$backup = "$LiveJson.bak-harness-$(Get-Date -Format yyyyMMdd)"
$backupBefore = Test-Path $backup
$hashBefore = (Get-FileHash $LiveJson -Algorithm SHA256).Hash
try {
    if (Test-Path $work) { Remove-Item $work -Recurse -Force }
    New-Item -ItemType Directory $work | Out-Null
    Copy-Item $LiveJson $inFile

    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $apply -InFile $inFile -OutFile $outFile
    $code = $LASTEXITCODE
    Check 'apply-config exit code 0' ($code -eq 0)
    Check 'output file written' (Test-Path $outFile)

    if ($code -eq 0 -and (Test-Path $outFile)) {
        $out = Get-Content $outFile -Raw | ConvertFrom-Json
        # Plan 2026-12-19-plodder-takeover-plan, Task 5: one strata/local model with a variant per level (no copies),
        # and the map beside -OutFile.
        $sm = $out.provider.strata.models
        Check "strata has one model, local (got: $(@($sm.PSObject.Properties.Name) -join ', '))" ((@($sm.PSObject.Properties.Name) -join ',') -eq 'local')
        foreach ($lvl in 'low', 'high', 'xhigh') { Check "variant $lvl`: reasoning_effort $lvl" ($sm.local.variants.$lvl.reasoning_effort -eq $lvl) }
        $emap = Get-Content "$outFile.effort.json" -Raw | ConvertFrom-Json
        Check 'effort map beside -OutFile names the three variants' (($emap.low -eq 'strata/local#low') -and ($emap.high -eq 'strata/local#high') -and ($emap.xhigh -eq 'strata/local#xhigh'))
        $agents = $out.agents
        $ids = @($agents.PSObject.Properties.Name)

        # investigate-* (plan 2026-12-15-investigate-agent), visual-review-opus (plan 2026-12-14-art-review-agent) and
        # commit-local (plan 2026-12-19-presets-and-commit-step) joined later.
        $generated = 'planner-local', 'planner-opus', 'planner-deepseek', 'coder-local', 'task-coder-local', 'judge-local',
                     'judge-opus', 'judge-deepseek', 'investigate-local', 'investigate-opus', 'investigate-deepseek',
                     'quick-review-local', 'commit-local', 'visual-review-opus', 'research-local', 'research-deepseek', 'general-local'
        $hidden = 'harness-worker', 'harness-reviewer', 'harness-reviewer-quick', 'harness-judge'
        $expected = @($generated + $hidden)
        Check "21 agent ids exactly (got: $($ids -join ', '))" (($ids.Count -eq 21) -and -not (Compare-Object ($ids | Sort-Object) ($expected | Sort-Object)))

        function Allowed($id, $action) {
            $a = $agents.$id
            if (-not $a) { return $false }
            $last = $null
            foreach ($r in @($a.permissions)) { if (($r.action -eq $action -or $r.action -eq '*') -and $r.resource -eq '*') { $last = $r.effect } }
            return ($last -eq 'allow')
        }

        Check "planner-deepseek.model is not deepseek-flash-medium (got: $($agents.'planner-deepseek'.model))" ($agents.'planner-deepseek'.model -ne 'openrouter/deepseek-flash-medium')
        Check 'planner-deepseek.model -eq openrouter/deepseek-flash-low' ($agents.'planner-deepseek'.model -eq 'openrouter/deepseek-flash-low')
        Check "judge-deepseek.model -eq openrouter/deepseek-flash-medium (got: $($agents.'judge-deepseek'.model))" ($agents.'judge-deepseek'.model -eq 'openrouter/deepseek-flash-medium')
        Check 'planner-opus.model -eq anthropic/claude-opus-5-5' ($agents.'planner-opus'.model -eq 'anthropic/claude-opus-5-5')
        foreach ($id in $ids | Where-Object { $_ -like '*-opus' -or $_ -like '*-deepseek' }) {
            foreach ($t in 'webfetch', 'websearch', 'shell') { Check "$id does not allow $t" (-not (Allowed $id $t)) }
        }
        Check 'planner-local allows webfetch' (Allowed 'planner-local' 'webfetch')
        Check 'planner-local allows websearch' (Allowed 'planner-local' 'websearch')
        Check 'planner-local allows harness_verify_plan' (Allowed 'planner-local' 'harness_verify_plan')
        Check 'planner-deepseek allows harness_verify_plan' (Allowed 'planner-deepseek' 'harness_verify_plan')
        Check 'research-local allows webfetch' (Allowed 'research-local' 'webfetch')
        Check 'judge-local allows shell' (Allowed 'judge-local' 'shell')
        Check 'coder-local allows edit and shell' ((Allowed 'coder-local' 'edit') -and (Allowed 'coder-local' 'shell'))
        Check "default_agent -eq coder-local (got: $($out.default_agent))" ($out.default_agent -eq 'coder-local')
        # The coders run on the plain default model, as the old code agent did: no model key, so no effort or thinking.
        foreach ($id in 'coder-local', 'task-coder-local') { Check "$id has no model key (default model, no effort/thinking)" (-not $agents.$id.PSObject.Properties['model']) }
        Check "judge-local runs on the xhigh variant (got: $($agents.'judge-local'.model))" ([string]$agents.'judge-local'.model -eq 'strata/local#xhigh')
        Check "harness-worker runs on high with a 6144 cap (got: $($agents.'harness-worker'.model))" ([string]$agents.'harness-worker'.model -eq 'strata/local#high-think6144')
        Check 'that variant caps thinking at 6144' ($out.provider.strata.models.local.variants.'high-think6144'.thinking_budget_tokens -eq 6144)

        # Every system file exists; only the local planner and research prompts carry the web part; every generated
        # agent, and no hidden one, carries the batch part (plan 2026-12-16-investigate-batch-reads).
        $webLine = (Get-Content (Join-Path $PSScriptRoot 'agents\parts\web.md') -TotalCount 1)
        $batchPart = Join-Path $PSScriptRoot 'agents\parts\batch.md'
        $batchLine = if (Test-Path $batchPart) { Get-Content $batchPart -TotalCount 1 } else { '(agents\parts\batch.md is missing)' }
        # So does the think part: no file contents or finished code repeated while thinking (operator 2026-12-22).
        $thinkPart = Join-Path $PSScriptRoot 'agents\parts\think.md'
        $thinkLine = if (Test-Path $thinkPart) { Get-Content $thinkPart -TotalCount 1 } else { '(agents\parts\think.md is missing)' }
        $hiddenIds = @((Get-Content (Join-Path $PSScriptRoot 'agents.json') -Raw | ConvertFrom-Json).hidden)
        # The review agents report through harness_report and carry the report part; no other agent does
        # (plan 2026-12-17-review-report-tool).
        $reportPart = Join-Path $PSScriptRoot 'agents\parts\report.md'
        $reportLine = if (Test-Path $reportPart) { Get-Content $reportPart -TotalCount 1 } else { '(agents\parts\report.md is missing)' }
        $reviewIds = 'judge-local', 'judge-opus', 'judge-deepseek', 'investigate-local', 'investigate-opus', 'investigate-deepseek', 'quick-review-local', 'visual-review-opus'
        foreach ($id in $ids) {
            $sys = [string]$agents.$id.system
            $path = if ($sys -match '^\{file:(.+)\}$') { $Matches[1] } else { $null }
            $exists = [bool]($path -and (Test-Path $path))
            Check "$id system file exists" $exists
            if ($exists) {
                $hasWeb = (Get-Content $path -Raw).Contains($webLine)
                $wantWeb = $id -in 'planner-local', 'research-local'
                Check "$id web part $(if ($wantWeb) { 'present' } else { 'absent' })" ($hasWeb -eq $wantWeb)
                $hasBatch = (Get-Content $path -Raw).Contains($batchLine)
                $wantBatch = $id -notin $hiddenIds
                Check "$id batch part $(if ($wantBatch) { 'present' } else { 'absent' })" ($hasBatch -eq $wantBatch)
                Check "$id think part $(if ($wantBatch) { 'present' } else { 'absent' })" ((Get-Content $path -Raw).Contains($thinkLine) -eq $wantBatch)
                $wantReport = $id -in $reviewIds
                Check "$id report part $(if ($wantReport) { 'present' } else { 'absent' })" ((Get-Content $path -Raw).Contains($reportLine) -eq $wantReport)
                Check "$id harness_report $(if ($wantReport) { 'allowed' } else { 'not allowed' })" ((Allowed $id 'harness_report') -eq $wantReport)
                # Only the Visual Review asks the harness for screenshots (plan 2026-12-20-visual-review-take-shots).
                $wantShots = $id -like 'visual-review-*'
                Check "$id harness_take_shots $(if ($wantShots) { 'allowed' } else { 'not allowed' })" ((Allowed $id 'harness_take_shots') -eq $wantShots)
            }
        }

        # The hidden agents are today's worker, reviewer, reviewer-quick and judge (the pinned fixture) under new ids:
        # same permissions, steps and prompt file, after mapping the opencode folder and %TEMP% each side points at.
        $today = Get-Content $fixture -Raw | ConvertFrom-Json
        function Root($sys) { if ([string]$sys -match '^\{file:(.+)/agents/[^/]+\}$') { $Matches[1] } else { $null } }
        function Norm([string]$json, [string]$root, [string]$temp) {
            foreach ($p in @(@($root, '<root>'), @($temp, '<temp>'))) {
                if (-not $p[0]) { continue }
                $fwd = $p[0] -replace '\\', '/'; $esc = ($p[0] -replace '/', '\') -replace '\\', '\\'
                $json = $json.Replace($fwd, $p[1]).Replace($esc, $p[1])
            }
            $json
        }
        # The reviewer's prompt names no folder, so it is never a filled-in copy under the generated folder (Task 2 of
        # plan 2026-12-19-plodder-takeover-plan); its folder is the opencode folder on each side.
        $oldRoot = Root $today.reviewer.system; $newRoot = Root $agents.'harness-reviewer'.system
        $oldTemp = if ([string]($today.judge.permissions | Where-Object { $_.resource -like '*\judge' } | Select-Object -First 1).resource -match '^(.+)\\judge$') { $Matches[1] } else { $null }
        Check 'fixture roots found' ([bool]($oldRoot -and $newRoot -and $oldTemp))
        foreach ($pair in @(@('worker', 'harness-worker'), @('reviewer', 'harness-reviewer'), @('reviewer-quick', 'harness-reviewer-quick'), @('judge', 'harness-judge'))) {
            $old = $today.($pair[0]); $new = $agents.($pair[1])
            if (-not $old) { Check "fixture has today's $($pair[0])" $false; continue }
            $oldPerm = Norm ($old.permissions | ConvertTo-Json -Depth 10 -Compress) $oldRoot $oldTemp
            $newPerm = Norm ($new.permissions | ConvertTo-Json -Depth 10 -Compress) $newRoot $env:TEMP
            Check "$($pair[1]) permissions identical to today's $($pair[0]) ($(@($old.permissions).Count) rules)" ($oldPerm -eq $newPerm)
            Check "$($pair[1]) steps identical to today's $($pair[0])" ([string]$old.steps -eq [string]$new.steps)
            Check "$($pair[1]) prompt file identical to today's $($pair[0])" ((Split-Path ([string]$old.system) -Leaf) -eq (Split-Path ([string]$new.system) -Leaf))
        }
    }

    # Test mode never writes a live config. Each case points -OpencodeJson at a decoy and, where -InFile is given, at
    # a file that is not JSON: even if the guard were missing, the run would fail reading before any write.
    $bad = Join-Path $work 'not-json.json'; $decoy = Join-Path $work 'decoy.json'
    [IO.File]::WriteAllText($bad, 'not json'); [IO.File]::WriteAllText($decoy, 'not json')
    $decoyHash = (Get-FileHash $decoy -Algorithm SHA256).Hash
    $liveDotted = Join-Path $env:USERPROFILE '.config\opencode\..\opencode\opencode.json'
    $cases = @(
        @('-OutFile empty', "-OpencodeJson '$decoy' -OutFile ''", '-OutFile is empty'),
        @('-OutFile = live config', "-OpencodeJson '$decoy' -InFile '$bad' -OutFile '$LiveJson'", '-OutFile is the live config'),
        @('-OutFile = live config, upper case', "-OpencodeJson '$decoy' -InFile '$bad' -OutFile '$($LiveJson.ToUpper())'", '-OutFile is the live config'),
        @('-OutFile = live config via ..', "-OpencodeJson '$decoy' -InFile '$bad' -OutFile '$liveDotted'", '-OutFile is the live config'),
        @('-OutFile = -OpencodeJson', "-OpencodeJson '$decoy' -InFile '$bad' -OutFile '$decoy'", '-OutFile is the live config'),
        @('-InFile without -OutFile', "-OpencodeJson '$decoy' -InFile '$bad'", '-InFile needs -OutFile')
    )
    foreach ($c in $cases) {
        $r = Run-Apply $c[1]
        Check "refused: $($c[0]) (exit $($r.code))" (($r.code -ne 0) -and $r.text.Contains("ERR: $($c[2])"))
    }
    Check 'decoy config untouched by the refused runs' ((Get-FileHash $decoy -Algorithm SHA256).Hash -eq $decoyHash)

    # No cloud key (plan 2026-12-21-plodder-setup-plan): with the cloud providers gone, apply-config still makes every
    # local agent and leaves the cloud ones out; agent-ids.json beside -OutFile lists what it made.
    $noKey = Get-Content $inFile -Raw | ConvertFrom-Json
    foreach ($p in 'anthropic', 'openrouter') { if ($noKey.provider.PSObject.Properties[$p]) { $noKey.provider.PSObject.Properties.Remove($p) } }
    $noKeyIn = Join-Path $work 'nokey-in.json'; $noKeyOut = Join-Path $work 'nokey-out.json'
    [IO.File]::WriteAllText($noKeyIn, ($noKey | ConvertTo-Json -Depth 30), (New-Object Text.UTF8Encoding $false))
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $apply -InFile $noKeyIn -OutFile $noKeyOut | Out-Null
    Check 'no cloud key: exit code 0' ($LASTEXITCODE -eq 0)
    $nkIds = @((Get-Content $noKeyOut -Raw | ConvertFrom-Json).agents.PSObject.Properties.Name)
    $cloudIds = @($nkIds | Where-Object { $_ -match '-(opus|deepseek)$' })
    Check "no cloud key: no cloud agent (got: $($cloudIds -join ', '))" ($cloudIds.Count -eq 0)
    $localWant = @($ids | Where-Object { $_ -notmatch '-(opus|deepseek)$' })
    Check "no cloud key: every local agent ($($nkIds.Count) of $($localWant.Count))" (-not (Compare-Object ($localWant | Sort-Object) ($nkIds | Sort-Object)))
    $idList = @((Get-Content "$noKeyOut.agent-ids.json" -Raw | ConvertFrom-Json) | ForEach-Object { $_ })   # 5.1 returns the array as one object
    Check "agent-ids.json beside -OutFile lists them ($($idList.Count))" (-not (Compare-Object $idList $nkIds))
} catch {
    # The message is not printed: it could quote the config.
    Check "test ran without an error (line $($_.InvocationInfo.ScriptLineNumber), $($_.Exception.GetType().Name))" $false
} finally {
    Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
}

$hashAfter = (Get-FileHash $LiveJson -Algorithm SHA256).Hash
Write-Host "live opencode.json SHA-256 before: $hashBefore"
Write-Host "live opencode.json SHA-256 after:  $hashAfter"
Check 'live opencode.json unchanged' ($hashBefore -eq $hashAfter)
Check 'no new backup of the live file' ((Test-Path $backup) -eq $backupBefore)
Check 'temp folder with the config copies removed' (-not (Test-Path $work))
if ($fails) { Write-Host "$fails check(s) failed"; exit 1 }
Write-Host 'all checks passed'
exit 0
