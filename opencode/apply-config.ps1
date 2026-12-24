# apply-config.ps1
# Writes the harness's opencode settings into the global opencode.json, in opencode 2.x form:
#   - agents, generated from agents.json (plan 2026-12-12-agent-chains): one OpenCode agent per (agent, model) pair, id
#     <key>-<model> (planner-local, planner-opus, judge-deepseek, ...), from one prompt file per agent; tools differ by
#     model (no cloud model gets web or shell). Plus the harness's own hidden agents (harness-worker, harness-reviewer,
#     harness-reviewer-quick, harness-judge), today's worker, reviewer, reviewer-quick and judge under new ids, until the
#     orchestrator moves to the chain agents. The default agent is coder-local.
#   - per local agent, from stack.json "agents": how hard it thinks, as a variant of OpenCode's strata/local model
#     ("strata/local#xhigh", "strata/local#high-think6144"; stack/opencode.ts). The strata provider is written whole
#     from stack.json too, so no per-level model copies remain (plan 2026-12-19-plodder-takeover-plan, Task 5).
#   - tool_output caps and a smaller compaction tail, to keep the local model's context small
#   - harness v3: the "harness" MCP server (orchestrator\src\toolserver.ts, run by the Bun inside opencode.exe) with
#     codemode off, so its tools are offered as harness_<tool>; the planner may call harness_verify_plan and the worker
#     the other harness tools; every other agent denies them (their rules start with a deny-all)
# Prompts stay in opencode\ and are referenced with {file:...}; one that says {{PLODDER}} (the repo folder) is written
# filled in under opencode\generated, since OpenCode reads {file:} as is. A prompt with the web part
# (agents\parts\web.md, local planner and research) is written whole to opencode\generated\<id>.md: run this script
# again after editing either file.
# stack\stack.ps1 writes the same provider and agent models on every model start and leaves everything else alone, so the two coexist.
# Idempotent; backs up opencode.json once per day before changing it. OpenCode reads it only when it starts: then run
# stack\stack.ps1 (Start), which restarts OpenCode in the desktop session when this file is newer than the running one.
# -InFile/-OutFile (test-agents.ps1): read the config from -InFile and write the result to -OutFile only, always, with
# no backup; the generated prompts go beside -OutFile (<OutFile>.prompts), so nothing in the live config or under
# opencode\generated changes. -InFile without -OutFile is refused, so a copy can never be written over the live file.

param([string]$OpencodeJson = (Join-Path $env:USERPROFILE '.config\opencode\opencode.json'),
      [string]$Registry = (Join-Path $PSScriptRoot 'agents.json'),
      [string]$OpencodeExe = (Join-Path $env:USERPROFILE '.local\bin\opencode.exe'),
      [string]$PointerFile,
      [string]$InFile,
      [string]$OutFile)
$ErrorActionPreference = 'Stop'
# Not an advanced script ([CmdletBinding()] empties $PSScriptRoot in the defaults above under -File in 5.1), so refuse
# unknown arguments by hand: an unknown -OutFile-like switch must never fall through to writing the live config.
if ($args.Count) { throw "unknown arguments: $($args -join ' ')" }
$Here = $PSScriptRoot -replace '\\', '/'
. (Join-Path $PSScriptRoot '..\stack\Paths.ps1')
$Root = Split-Path $PSScriptRoot -Parent
if (-not $PointerFile) { $PointerFile = Join-Path (Get-PlodderData) 'state\current-run.json' }
if ($InFile -and -not $OutFile) { throw '-InFile needs -OutFile (this script never writes a copy over the live config)' }
# Test mode (-InFile or -OutFile given) never writes a live config: an empty -OutFile would fall through to the live
# write, and an -OutFile naming the live file would skip its backup. Full paths, case-insensitive; both the default
# live file and -OpencodeJson count.
if ($PSBoundParameters.ContainsKey('InFile') -or $PSBoundParameters.ContainsKey('OutFile')) {
    if ([string]::IsNullOrWhiteSpace($OutFile)) { throw '-OutFile is empty (test mode writes only to -OutFile)' }
    $full = { param($p) [IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($p)) }
    $outFull = & $full $OutFile
    foreach ($l in (Join-Path $env:USERPROFILE '.config\opencode\opencode.json'), $OpencodeJson) {
        if ($outFull -ieq (& $full $l)) { throw "-OutFile is the live config ($l): test mode never writes it" }
    }
}
$source = if ($InFile) { $InFile } else { $OpencodeJson }
$promptDir = if ($OutFile) { "$OutFile.prompts" } else { Join-Path $PSScriptRoot 'generated' }
# The live model's effort entries for chain steps that pick a level (plan 2026-12-15-coder-effort-dropdown): a keyless
# map chain.ts reads, since it never reads opencode.json. Beside -OutFile in test mode.
$effortFile = if ($OutFile) { "$OutFile.effort.json" } else { Join-Path $PSScriptRoot 'local-effort.json' }
# The generated agent ids (no keys), for the dashboard: a template uses a cloud agent only when it exists.
$idsFile = if ($OutFile) { "$OutFile.agent-ids.json" } else { Join-Path $PSScriptRoot 'generated\agent-ids.json' }

function Rule($action, $effect = 'allow', $resource = '*') { [ordered]@{ action = $action; resource = $resource; effect = $effect } }
function Allow([string[]]$actions) { @(Rule '*' 'deny') + @($actions | ForEach-Object { Rule $_ }) }
# Extra rules on top of Allow, added in this order whatever order an agent lists them:
#   judge-temp: the judge keeps its scripts and screenshots in $env:TEMP\judge (judge.md); a read outside the project is
#     OpenCode's external_directory permission, refused by the deny-all, so allow that one folder (plan 2026-12-10-judge-read-screenshots)
#   guides: the product-type guides live outside the project (opencode\guides), so reading them is external_directory
#     too (plans 2026-12-10-judge-guides, 2026-12-11-code-agent-guides)
#   no-vendor: vendored libraries are not the product (operator 2026-12-09: replays read all of three.module.js); the
#     tool gets relative or absolute paths, either slash
$ExtraRules = [ordered]@{
    'judge-temp' = @(foreach ($r in "$env:TEMP\judge", "$env:TEMP\judge\*", ("$env:TEMP\judge" -replace '\\', '/'), ("$env:TEMP\judge/*" -replace '\\', '/')) { Rule 'external_directory' 'allow' $r })
    'guides'     = @(foreach ($r in "$Here/guides", "$Here/guides/*", ("$Here/guides" -replace '/', '\'), ("$Here/guides/*" -replace '/', '\')) { Rule 'external_directory' 'allow' $r })
    'no-vendor'  = @(foreach ($a in 'read', 'glob', 'grep', 'list') { foreach ($d in 'vendor', 'node_modules') { foreach ($r in $d, "*/$d", "*\$d", "$d/*", "*/$d/*", "$d\*", "*\$d\*") { Rule $a 'deny' $r } } })
}
function Perms([string[]]$tools, [string[]]$extras) {
    foreach ($x in $extras) { if (-not $ExtraRules.Contains($x)) { throw "unknown extra '$x' (known: $($ExtraRules.Keys -join ', '))" } }
    $p = @(Allow $tools)
    foreach ($k in $ExtraRules.Keys) { if ($extras -contains $k) { $p += $ExtraRules[$k] } }
    , $p
}
function Read-Text($path) { [IO.File]::ReadAllText($path) }   # UTF-8, whatever the console code page
$prompts = [ordered]@{}   # generated prompt file name -> text
# A prompt file's {file:} reference: the file itself, or, when it says {{PLODDER}}, a copy with the repo folder filled
# in, written under the generated folder at the same relative path (plan 2026-12-19-plodder-takeover-plan, Task 2).
function SystemRef([string]$rel) {
    $text = Read-Text (Join-Path $PSScriptRoot $rel)
    if (-not $text.Contains('{{PLODDER}}')) { return "{file:$Here/$rel}" }
    $script:prompts[$rel] = $text.Replace('{{PLODDER}}', $Root)
    return "{file:$($promptDir -replace '\\', '/')/$rel}"
}
function Has($obj, $name) { [bool]($obj -and $obj.PSObject.Properties[$name]) }

# The harness's own agents (plan 2026-12-09-agent-names, renamed by plan 2026-12-12-agent-chains): today's prompts and
# tools, used by the orchestrator until it moves to the chain agents. agents.json lists their ids.
$hiddenAgents = [ordered]@{
    'harness-reviewer' = [ordered]@{
        description = 'Harness: the final review of the whole change against its plan (read-only)'
        mode        = 'all'
        hidden      = $true
        system      = "{file:$Here/agents/reviewer.md}"
        steps       = 8
        permissions = Perms @('read', 'glob', 'grep', 'list')
    }
    # A second reviewer for the quick look after each milestone (plan 2026-12-10-milestone-review): the same prompt,
    # its own id so stack.json can cap it apart from the final review.
    'harness-reviewer-quick' = [ordered]@{
        description = 'Harness: a quick review of one milestone while the build goes on (read-only)'
        mode        = 'all'
        hidden      = $true
        system      = "{file:$Here/agents/reviewer.md}"
        steps       = 8
        permissions = Perms @('read', 'glob', 'grep', 'list')
    }
    # Builds the plan in one session and tests its own work. The harness tools are off (operator 2026-12-09, plan
    # 2026-12-09-bare-worker-judge-shell). To give them back: 'harness_run_checks', 'harness_playtest', 'harness_try',
    # 'harness_checkpoint', 'harness_status', 'harness_set_tasks', 'harness_task_done' (and run with --harness-tools).
    'harness-worker' = [ordered]@{
        description = 'Harness: builds the plan milestone by milestone in one session, with the harness checks as tools'
        mode        = 'all'
        hidden      = $true
        system      = SystemRef 'agents/worker.md'
        steps       = 60
        permissions = Perms @('shell', 'read', 'edit', 'glob', 'grep', 'list') @('guides')
    }
    # The end-of-build judge. No step cap (operator 2026-12-09, plan 2026-12-09-judge-hands): it plays the product and
    # reads code, with a shell instead of harness_try. Hidden: a chain's or a hand-started Judge reads code only.
    'harness-judge' = [ordered]@{
        description = 'Harness: uses a built product as its user would and reads its code; reports critical and major bugs (read-only). Runs at the end of each build.'
        mode        = 'all'
        hidden      = $true
        system      = SystemRef 'agents/judge.md'
        permissions = Perms @('read', 'glob', 'grep', 'list', 'shell') @('judge-temp', 'guides', 'no-vendor')
    }
}

$before = [IO.File]::ReadAllText($source, [Text.Encoding]::UTF8)   # UTF-8 (no BOM), not the ANSI code page
$oc = $before | ConvertFrom-Json
function Set-Prop($obj, $name, $value) {
    if ($obj.PSObject.Properties[$name]) { $obj.$name = $value } else { $obj | Add-Member -NotePropertyName $name -NotePropertyValue $value }
}

# The generated agents (agents.json): one per (agent, model) pair. A model's entry may override the agent's id, prompt,
# steps, tools or extras. Web tools and the web part of the prompt go to local models only; a cloud model is refused
# web and shell tools ("to save $$", design 2026-12-12-agent-chains). Model ids OpenCode does not know are refused.
$reg = Read-Text $Registry | ConvertFrom-Json
$webPart = Join-Path $PSScriptRoot 'agents\parts\web.md'
# Every generated agent, local and cloud, also gets the batch part: ask for the next files together, since each step
# re-reads the conversation (time locally, money in the cloud; plan 2026-12-16-investigate-batch-reads).
$batchPart = Join-Path $PSScriptRoot 'agents\parts\batch.md'
# And the think part: thinking does not repeat file contents or draft the code twice (operator 2026-12-22); replies lead
# with the answer and say each thing once (operator 2026-12-24).
$thinkPart = Join-Path $PSScriptRoot 'agents\parts\think.md'
# An agent that may call harness_report (the reviews) gets the report part: how to send its findings as data
# (plan 2026-12-17-review-report-tool).
$reportPart = Join-Path $PSScriptRoot 'agents\parts\report.md'
$agents = [ordered]@{}
$skipped = @()
$cloudProviders = @(try { (Read-Text (Join-Path $Root 'cloud-models.json') | ConvertFrom-Json).providers.PSObject.Properties | ForEach-Object { $_.Name } } catch { })
foreach ($a in $reg.agents) {
    foreach ($mp in $a.models.PSObject.Properties) {
        $mk = $mp.Name; $o = $mp.Value; $model = $reg.models.$mk
        $id = "$($a.key)-$mk"
        if (-not $model) { throw "agents.json: $id`: unknown model '$mk' (known: $($reg.models.PSObject.Properties.Name -join ', '))" }
        if ($agents.Contains($id)) { throw "agents.json: $id is defined twice" }
        # A cloud model whose provider opencode.json lacks (no key: apply-cloud.ps1 leaves it out) is skipped, so a user
        # with no cloud key, or one, still gets every other agent (plan 2026-12-21-plodder-setup-plan, Revision 1).
        if ($model.cloud) {
            $cid = if (Has $o 'id') { [string]$o.id } elseif (Has $model 'id') { [string]$model.id } else { '' }
            $cprov = ($cid -split '/', 2)[0]
            # Only a provider cloud-models.json describes: a misspelt one still stops below.
            if ($cprov -and $cloudProviders -contains $cprov -and -not ($oc.provider -and $oc.provider.PSObject.Properties[$cprov])) { $skipped += $id; continue }
        }
        $prompt = if (Has $o 'prompt') { $o.prompt } else { $a.prompt }
        $steps = if (Has $o 'steps') { $o.steps } else { $a.steps }
        $tools = @(if (Has $o 'tools') { $o.tools } else { $a.tools })
        $extras = @(if (Has $o 'extras') { $o.extras } elseif (Has $a 'extras') { $a.extras })
        $web = @()
        if (-not $model.cloud -and (Has $a 'web')) {
            if ($a.web -is [bool]) { if ($a.web) { $web = @('webfetch', 'websearch') } } else { $web = @($a.web) }
        }
        if ($model.cloud) {
            foreach ($t in $tools) { if ($t -in 'webfetch', 'websearch', 'shell') { throw "agents.json: $id runs on a cloud model, which gets no web or shell tools ('$t')" } }
        }
        $promptPath = Join-Path $PSScriptRoot $prompt
        if (-not (Test-Path $promptPath)) { throw "agents.json: $id`: prompt file $prompt not found" }
        $parts = @(if ($web.Count) { $webPart }) + @(if ($tools -contains 'harness_report') { $reportPart }) + @($batchPart, $thinkPart)
        if ($parts.Count) {
            $text = (Read-Text $promptPath).Replace('{{PLODDER}}', $Root).TrimEnd()
            foreach ($part in $parts) { $text += "`n`n" + (Read-Text $part) }
            $prompts["$id.md"] = $text
            $system = "{file:$($promptDir -replace '\\', '/')/$id.md}"
        } else { $system = SystemRef $prompt }
        $e = [ordered]@{ description = "$($a.label) ($($model.label)): $($a.description)"; mode = 'primary'; system = $system }
        if ($null -ne $steps) { $e['steps'] = [int]$steps }
        $e['permissions'] = Perms ($tools + $web) $extras
        if ($model.cloud) {
            $mid = if (Has $o 'id') { [string]$o.id } elseif (Has $model 'id') { [string]$model.id } else { throw "agents.json: $id`: no model id (give one on the model or on $($a.key)'s $mk entry)" }
            $prov, $rest = $mid -split '/', 2
            $known = $oc.provider.$prov.models.PSObject.Properties.Name
            if (-not $rest -or -not ($known -contains $rest)) { throw "agents.json: $id names model '$mid', which opencode.json does not configure" }
            $e['model'] = $mid
        } elseif (Has $o 'id') { throw "agents.json: $id`: a local model takes no id (it is the live model)" }
        $agents[$id] = $e
    }
}
if ($skipped.Count) { Write-Host "left out (their cloud provider has no key): $($skipped -join ', ')" }
$hiddenIds = @($reg.hidden)
if (Compare-Object $hiddenIds @($hiddenAgents.Keys)) { throw "agents.json: hidden lists $($hiddenIds -join ', '); apply-config.ps1 defines $($hiddenAgents.Keys -join ', ')" }
foreach ($k in $hiddenAgents.Keys) { if ($agents.Contains($k)) { throw "agents.json: $k is both generated and hidden" }; $agents[$k] = $hiddenAgents[$k] }

# Per local agent from stack.json: its variant of strata/local. Unknown agents and agents on a cloud model are refused,
# so a typo cannot silently drop a setting. The strata provider (the default model as "local", with its variants) and
# the effort map for chain steps come from the same place (stack/cli.ts opencode).
$frag = (Invoke-StackCli @('opencode')) -join "`n" | ConvertFrom-Json
$localIds = @($agents.Keys | Where-Object { -not $agents[$_].Contains('model') })
foreach ($p in $frag.agents.PSObject.Properties) {
    if (-not $agents.Contains($p.Name)) { throw "stack.json agents: unknown agent '$($p.Name)' (known: $($localIds -join ', '))" }
    if ($agents[$p.Name].Contains('model')) { throw "stack.json agents: '$($p.Name)' runs on a cloud model; effort and thinking are for local agents" }
    $agents[$p.Name]['model'] = [string]$p.Value
}
if (-not $oc.PSObject.Properties['provider']) { Set-Prop $oc 'provider' ([pscustomobject]@{}) }
Set-Prop $oc.provider 'strata' $frag.provider.strata
$EffortMap = $frag.effort
# The 1.x "agent" block is replaced by the 2.x "agents" block.
if ($oc.PSObject.Properties['agent']) { $oc.PSObject.Properties.Remove('agent') }
Set-Prop $oc 'agents' ([pscustomobject]$agents)
Set-Prop $oc 'default_agent' 'coder-local'
Set-Prop $oc 'tool_output' ([pscustomobject][ordered]@{ max_lines = 300; max_bytes = 12000 })
# Compaction (operator 2026-12-07): automatic compaction stays ON as the safety net for every session the harness does
# not manage (interactive sessions, queue tasks, the single-agent baseline compacted cleanly at 48.6k on 2026-12-07);
# with it off such a session ends with an error when its context fills. Background summaries stay OFF: they ran on the
# single llama slot beside the work and both recorded ones failed. Harness runs hand over or compact on purpose at task
# boundaries (POST /api/session/:id/compact) before OpenCode's ceiling (context minus its 16k buffer: ~82k at 96k), and log it if OpenCode's fires.
# Harness v3 Part B: the harness tool server. Spike 2026-12-07 (OpenCode 2.4.3): shape {"mcp": {"servers": {...}}};
# codemode (the default) hides MCP tools behind one `execute` tool, so it is off; timeout.execution is in ms (run_checks
# may run a whole test suite). Other MCP servers in the file are kept.
$harnessRoot = (Split-Path $PSScriptRoot -Parent)
$mcpServer = [ordered]@{
    type        = 'local'
    command     = @($OpencodeExe, 'run', (Join-Path $harnessRoot 'orchestrator\src\toolserver.ts'))
    environment = [ordered]@{ BUN_BE_BUN = '1'; HARNESS_POINTER = $PointerFile; HARNESS_ACCEPTANCE_DIR = (Join-Path $harnessRoot 'acceptance') }
    codemode    = $false
    timeout     = [ordered]@{ execution = 600000 }
}
if (-not $oc.PSObject.Properties['mcp']) { Set-Prop $oc 'mcp' ([pscustomobject]@{}) }
if (-not $oc.mcp.PSObject.Properties['servers']) { Set-Prop $oc.mcp 'servers' ([pscustomobject]@{}) }
Set-Prop $oc.mcp.servers 'harness' ([pscustomobject]$mcpServer)
# keep: tokens kept verbatim after a compaction; 12000 since the 96k switch (operator 2026-12-07, was 8000 at 64k).
Set-Prop $oc 'compaction' ([pscustomobject][ordered]@{ auto = $true; background = $false; keep = [pscustomobject]@{ tokens = 12000 } })

$utf8 = New-Object Text.UTF8Encoding $false
# The prompts with the web part, written whole (under opencode\generated, or beside -OutFile).
$promptChanged = $false
if ($prompts.Count) {
    if (-not (Test-Path $promptDir)) { New-Item -ItemType Directory $promptDir | Out-Null }
    foreach ($k in $prompts.Keys) {
        $f = Join-Path $promptDir $k
        New-Item -ItemType Directory (Split-Path $f) -Force | Out-Null
        if (-not (Test-Path $f) -or (Read-Text $f) -ne $prompts[$k]) { [IO.File]::WriteAllText($f, $prompts[$k], $utf8); $promptChanged = $true }
    }
}
$effortJson = $EffortMap | ConvertTo-Json
if (-not (Test-Path $effortFile) -or (Read-Text $effortFile) -ne $effortJson) { [IO.File]::WriteAllText($effortFile, $effortJson, $utf8) }
$idsJson = ConvertTo-Json @($agents.Keys) -Compress
New-Item -ItemType Directory (Split-Path $idsFile) -Force | Out-Null
if (-not (Test-Path $idsFile) -or (Read-Text $idsFile) -ne $idsJson) { [IO.File]::WriteAllText($idsFile, $idsJson, $utf8) }
$after = $oc | ConvertTo-Json -Depth 20
if ($OutFile) { [IO.File]::WriteAllText($OutFile, $after, $utf8); Write-Host "written to $OutFile (no backup, live config untouched)"; exit 0 }
if (($before | ConvertFrom-Json | ConvertTo-Json -Depth 20) -eq $after) {
    # OpenCode reads the prompts when it starts too, and stack.ps1 restarts it for a newer opencode.json only.
    if ($promptChanged) { (Get-Item $OpencodeJson).LastWriteTime = Get-Date; Write-Host 'opencode.json: already up to date; prompts changed, so the next model start restarts OpenCode' }
    else { Write-Host 'opencode.json: already up to date' }
    exit 0
}
$backup = "$OpencodeJson.bak-harness-$(Get-Date -Format yyyyMMdd)"
if (-not (Test-Path $backup)) { Copy-Item $OpencodeJson $backup }
[IO.File]::WriteAllText($OpencodeJson, $after, $utf8)
Write-Host "opencode.json: updated (backup $backup)"
