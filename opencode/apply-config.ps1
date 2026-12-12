# apply-config.ps1
# Writes the harness's opencode settings into the global opencode.json, in opencode 2.x form:
#   - agents: code (interactive, lean) and the harness roles planner, worker, judge, reviewer (plan 2026-12-09-agent-names:
#     one name per role, no versions; the phased planner and worker and worker-v2 are retired, prompts in agents\retired)
#   - per role, from ..\roles.json (the one place for role settings, operator 2026-12-08): a model, and how hard it
#     thinks. "thinking": N makes a capped copy of OpenCode's model ("<model>-think<N>": same API model, a
#     thinking_budget_tokens limit on every request; OpenCode passes model options into the request body).
#     "effort": low|high|xhigh makes "<model>-effort-<level>" with reasoning_effort (Strata's Qwen4 levels; high is
#     its default). A role with both gets one entry "<model>-effort-<level>-think<N>" with both options (operator
#     2026-12-09, plan 2026-12-09-xl-post-settings: low effort with a 3072 cap).
#   - modes (primary agents, Tab switches): fix, review, research, general (the plan and build modes are retired,
#     plan 2026-12-10-prompt-cleanup: prompts in modes\retired)
#   - tool_output caps and a smaller compaction tail, to keep the local model's context small
#   - harness v3: the "harness" MCP server (orchestrator\src\toolserver.ts, run by the Bun inside opencode.exe) with
#     codemode off, so its tools are offered as harness_<tool>; the planner may call harness_verify_plan and the worker
#     the other harness tools; every other agent and mode denies them (their rules start with a deny-all)
# Prompts stay in D:\Code\_harness\opencode and are referenced with {file:...}.
# start_llm_remote.ps1 owns the provider/model keys and leaves everything else alone, so the two coexist.
# Idempotent; backs up opencode.json once per day before changing it.

param([string]$OpencodeJson = (Join-Path $env:USERPROFILE '.config\opencode\opencode.json'),
      [string]$Roles = (Join-Path (Split-Path $PSScriptRoot -Parent) 'roles.json'),
      [string]$OpencodeExe = (Join-Path $env:USERPROFILE '.local\bin\opencode.exe'),
      [string]$PointerFile = (Join-Path (Split-Path $PSScriptRoot -Parent) 'state\current-run.json'))
$ErrorActionPreference = 'Stop'
$Here = $PSScriptRoot -replace '\\', '/'

function Rule($action, $effect = 'allow', $resource = '*') { [ordered]@{ action = $action; resource = $resource; effect = $effect } }
function Allow([string[]]$actions) { @(Rule '*' 'deny') + @($actions | ForEach-Object { Rule $_ }) }
# The product-type guides live outside the project (opencode\guides): reading them is external_directory. The code
# agent, the worker and the judge read them (plan 2026-12-10-judge-guides; the code agent since plan 2026-12-11-code-agent-guides).
$guideRules = @(foreach ($r in "$Here/guides", "$Here/guides/*", ("$Here/guides" -replace '/', '\'), ("$Here/guides/*" -replace '/', '\')) { Rule 'external_directory' 'allow' $r })

$agents = [ordered]@{
    code = [ordered]@{
        description = 'Code: lean coding agent for the local model (short prompt, core coding tools only)'
        mode        = 'primary'
        system      = "{file:$Here/code-agent.md}"
        steps       = 180  # 50 -> 180 (operator 2026-12-12: at the limit OpenCode re-sends the whole conversation twice, 11-23% of build time; plan 2026-12-12-q5-speed-research). Under 200: direct2.ts reads one 200-message page
        permissions = @(Allow @('shell', 'read', 'edit', 'glob', 'grep', 'list')) + $guideRules
    }
    planner = [ordered]@{
        description = 'Harness: scopes a request with the operator and writes a product requirements plan (read-only)'
        mode        = 'all'
        hidden      = $true
        system      = "{file:$Here/agents/planner.md}"
        steps       = 25
        permissions = Allow @('read', 'glob', 'grep', 'list', 'webfetch', 'websearch', 'harness_verify_plan')
    }
    # Cloud planner (operator 2026-12-11, plan 2026-12-11-cloud-planner-openrouter): turns a request or an idea into an
    # implementation plan for the coder without asking questions. Read-only; no web (operator: built-in knowledge). Its
    # model comes from roles.json (MiniMax M4 via OpenRouter, operator: "for cost reasons").
    'cloud-planner' = [ordered]@{
        description = 'Cloud planner: turns a request or idea into an implementation plan for the coder, no questions (read-only)'
        mode        = 'primary'
        system      = "{file:$Here/agents/cloud-planner.md}"
        steps       = 30
        permissions = Allow @('read', 'glob', 'grep', 'list')
    }
    # Cloud judge (operator 2026-12-12, plan 2026-12-12-code-only-judge): reads a finished build's whole code and its
    # spec (the harness attaches them in one file) and reports critical/major bugs; never plays the product (operator:
    # "my 3 min test reveals more things"). Read-only tools for use by hand. Model from roles.json.
    'cloud-judge' = [ordered]@{
        description = 'Cloud judge: reads a built project''s code against its spec and reports critical and major bugs (read-only)'
        mode        = 'primary'
        system      = "{file:$Here/agents/code-judge.md}"
        steps       = 20
        permissions = Allow @('read', 'glob', 'grep', 'list')
    }
    # Local judge (operator 2026-12-12, plan 2026-12-12-judge-fix-button): the cloud judge's prompt on the live coder,
    # for Judge & Fix -> Local in Plodder. No roles.json entry: the default model.
    'local-judge' = [ordered]@{
        description = 'Local judge: reads a built project''s code against its spec and reports critical and major bugs (read-only)'
        mode        = 'primary'
        system      = "{file:$Here/agents/code-judge.md}"
        steps       = 20
        permissions = Allow @('read', 'glob', 'grep', 'list')
    }
    reviewer = [ordered]@{
        description = 'Harness: the final review of the whole change against its plan (read-only)'
        mode        = 'all'
        hidden      = $true
        system      = "{file:$Here/agents/reviewer.md}"
        steps       = 8
        permissions = Allow @('read', 'glob', 'grep', 'list')
    }
    # A second reviewer for the quick look after each milestone (plan 2026-12-10-milestone-review): the same prompt,
    # its own role so roles.json can cap it apart from the final review.
    'reviewer-quick' = [ordered]@{
        description = 'Harness: a quick review of one milestone while the build goes on (read-only)'
        mode        = 'all'
        hidden      = $true
        system      = "{file:$Here/agents/reviewer.md}"
        steps       = 8
        permissions = Allow @('read', 'glob', 'grep', 'list')
    }
    # The harness worker: builds the plan in one session, with the harness checks as tools, and tests its own work.
    worker = [ordered]@{
        description = 'Harness: builds the plan milestone by milestone in one session, with the harness checks as tools'
        mode        = 'all'
        hidden      = $true
        system      = "{file:$Here/agents/worker.md}"
        steps       = 60
        # The harness tools are off for now (operator 2026-12-09, plan 2026-12-09-bare-worker-judge-shell). To give them back:
        #   'harness_run_checks', 'harness_playtest', 'harness_try', 'harness_checkpoint', 'harness_status', 'harness_set_tasks', 'harness_task_done'
        # (and run the harness with --harness-tools).
        # The product-type guides live outside the project (opencode\guides): reading them is external_directory (plan 2026-12-10-judge-guides).
        permissions = @(Allow @('shell', 'read', 'edit', 'glob', 'grep', 'list')) + $guideRules
    }
    judge = [ordered]@{
        description = 'Judge: uses a built product as its user would (its own shell and browser scripts) and reads its code; reports critical and major bugs (read-only). Runs at the end of each build; you can also call it by hand.'
        mode        = 'all'
        hidden      = $false   # also called by hand (operator 2026-12-09)
        system      = "{file:$Here/agents/judge.md}"
        # No step cap (operator 2026-12-09, plan 2026-12-09-judge-hands): it plays the product and reads code.
        # Vendored libraries are not the product (operator 2026-12-09: replays read all of three.module.js).
        # A shell instead of harness_try (operator 2026-12-09): it serves and drives the product its own way.
        # Its screenshots live in $env:TEMP\judge (judge.md); a read outside the project is OpenCode's external_directory
        # permission, refused by the deny-all, so allow that one folder (plan 2026-12-10-judge-read-screenshots), and its
        # product-type guides in opencode\guides (plan 2026-12-10-judge-guides).
        permissions = @(Allow @('read', 'glob', 'grep', 'list', 'shell')) + @(foreach ($r in "$env:TEMP\judge", "$env:TEMP\judge\*", ("$env:TEMP\judge" -replace '\\', '/'), ("$env:TEMP\judge/*" -replace '\\', '/'), "$Here/guides", "$Here/guides/*", ("$Here/guides" -replace '/', '\'), ("$Here/guides/*" -replace '/', '\')) { Rule 'external_directory' 'allow' $r }) + @(foreach ($a in 'read', 'glob', 'grep', 'list') { foreach ($d in 'vendor', 'node_modules') { foreach ($r in $d, "*/$d", "*\$d", "$d/*", "*/$d/*", "$d\*", "*\$d\*") { Rule $a 'deny' $r } } })   # the tool gets relative or absolute paths, either slash
    }
    # Modes (operator 2026-12-06): fix, review, research, general. Quick edits stay with "code". The plan and build
    # modes are retired (plan 2026-12-10-prompt-cleanup, prompts in modes\retired).
    # Fix mode (operator 2026-12-06): one reported bug, cause first, failing test, smallest fix, whole suite.
    fix = [ordered]@{
        description = 'Fix mode: fixes one reported bug (finds the cause, failing test first, smallest fix, runs the suite)'
        mode        = 'primary'
        system      = "{file:$Here/modes/fix.md}"
        steps       = 40
        permissions = Allow @('shell', 'read', 'edit', 'glob', 'grep', 'list')
    }
    review = [ordered]@{
        description = 'Review mode: graded findings on a folder, diff or run, against its plan (no edits)'
        mode        = 'primary'
        system      = "{file:$Here/modes/review.md}"
        steps       = 40
        permissions = Allow @('read', 'glob', 'grep', 'list', 'shell')
    }
    research = [ordered]@{
        description = 'Research mode: answers from code and the web, with sources (no edits)'
        mode        = 'primary'
        system      = "{file:$Here/modes/research.md}"
        steps       = 30
        permissions = Allow @('read', 'glob', 'grep', 'list', 'webfetch')
    }
    general = [ordered]@{
        description = 'General: everyday questions, writing and planning that is not code (no edits, no commands)'
        mode        = 'primary'
        system      = "{file:$Here/modes/general.md}"
        steps       = 15
        permissions = Allow @('webfetch')
    }
}

$before = Get-Content $OpencodeJson -Raw
$oc = $before | ConvertFrom-Json
function Set-Prop($obj, $name, $value) {
    if ($obj.PSObject.Properties[$name]) { $obj.$name = $value } else { $obj | Add-Member -NotePropertyName $name -NotePropertyValue $value }
}
# Per role from roles.json: "<model>" or { "model": "<model>", "thinking": N, "effort": "low|high|xhigh" }. Unknown
# roles, fields and models OpenCode does not know are refused, so a typo cannot silently send a role to the wrong
# model or drop a setting.
$ThinkingCaps = @{}; $Effort = @{}
if (Test-Path $Roles) {
    $map = Get-Content $Roles -Raw | ConvertFrom-Json
    foreach ($p in $map.PSObject.Properties) {
        if ($p.Name.StartsWith('_')) { continue }
        if (-not $agents.Contains($p.Name)) { throw "roles.json: unknown role '$($p.Name)' (known: $($agents.Keys -join ', '))" }
        $m = 'default'
        if ($p.Value -is [string]) { $m = $p.Value }
        else {
            foreach ($f in $p.Value.PSObject.Properties) {
                switch ($f.Name) {
                    'model'    { $m = [string]$f.Value }
                    'thinking' { $n = [int]$f.Value; if ($n -lt 1) { throw "roles.json: role '$($p.Name)': thinking must be a positive number of tokens" }; $ThinkingCaps[$p.Name] = $n }
                    'effort'   { $l = [string]$f.Value; if ($l -notin 'low', 'high', 'xhigh') { throw "roles.json: role '$($p.Name)': effort '$l' is not low, high or xhigh" }; $Effort[$p.Name] = $l }
                    default    { if (-not $f.Name.StartsWith('_')) { throw "roles.json: role '$($p.Name)': unknown field '$($f.Name)' (model, thinking, effort)" } }
                }
            }
        }
        if ($m -eq 'default') { continue }
        $prov, $rest = $m -split '/', 2
        $known = $oc.provider.$prov.models.PSObject.Properties.Name
        if (-not $rest -or -not ($known -contains $rest)) { throw "roles.json: role '$($p.Name)' names model '$m', which opencode.json does not configure" }
        $agents[$p.Name]['model'] = $m
    }
}
# Thinking caps and effort (roles.json): OpenCode 2.4.3 sends a model's "options" in the request body but not an
# agent's, so a per-role setting is a second entry for the same API model ("id") with those options, and the role uses
# it. Verified on the PC with a capture server: the capped entry sent model "m1" with thinking_budget_tokens 3000, the
# plain one sent neither. Only for roles left on the default model; start_llm_remote.ps1 rewrites the provider when the
# model changes, so run this script again after a model switch.
$defaultModel = [string]$oc.model
if (($ThinkingCaps.Count -or $Effort.Count) -and $defaultModel -match '^([^/]+)/(.+)$') {
    $prov, $key = $Matches[1], $Matches[2]
    $models = $oc.provider.$prov.models
    $base = if ($models) { $models.$key } else { $null }
    if ($base) {
        foreach ($role in $ThinkingCaps.Keys) {
            if (-not $agents.Contains($role) -or $agents[$role].Contains('model') -or $Effort.Contains($role)) { continue }
            $n = [int]$ThinkingCaps[$role]
            $capKey = "$key-think$n"
            $cap = $base | ConvertTo-Json -Depth 20 | ConvertFrom-Json
            Set-Prop $cap 'id' $(if ($base.id) { $base.id } else { $key })
            Set-Prop $cap 'name' "$(if ($base.name) { $base.name } else { $key }) (thinking <= $n)"
            if (-not $cap.PSObject.Properties['options']) { Set-Prop $cap 'options' ([pscustomobject]@{}) }
            Set-Prop $cap.options 'thinking_budget_tokens' $n
            Set-Prop $models $capKey $cap
            $agents[$role]['model'] = "$prov/$capKey"
        }
        foreach ($role in $Effort.Keys) {
            if (-not $agents.Contains($role) -or $agents[$role].Contains('model')) { continue }
            $lvl = [string]$Effort[$role]
            $effKey = "$key-effort-$lvl"; $label = "effort $lvl"; $opts = [ordered]@{ reasoning_effort = $lvl }
            if ($ThinkingCaps.Contains($role)) { $n = [int]$ThinkingCaps[$role]; $effKey += "-think$n"; $label += ", thinking <= $n"; $opts['thinking_budget_tokens'] = $n }
            $eff = $base | ConvertTo-Json -Depth 20 | ConvertFrom-Json
            Set-Prop $eff 'id' $(if ($base.id) { $base.id } else { $key })
            Set-Prop $eff 'name' "$(if ($base.name) { $base.name } else { $key }) ($label)"
            Set-Prop $eff 'options' ([pscustomobject]$opts)
            Set-Prop $models $effKey $eff
            $agents[$role]['model'] = "$prov/$effKey"
        }
    } else { Write-Host "thinking caps and effort skipped: OpenCode's model $defaultModel is not in its provider list" }
}
# The 1.x "agent" block is replaced by the 2.x "agents" block.
if ($oc.PSObject.Properties['agent']) { $oc.PSObject.Properties.Remove('agent') }
Set-Prop $oc 'agents' ([pscustomobject]$agents)
Set-Prop $oc 'default_agent' 'code'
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

$after = $oc | ConvertTo-Json -Depth 20
if (($before | ConvertFrom-Json | ConvertTo-Json -Depth 20) -eq $after) { Write-Host 'opencode.json: already up to date'; exit 0 }
$backup = "$OpencodeJson.bak-harness-$(Get-Date -Format yyyyMMdd)"
if (-not (Test-Path $backup)) { Copy-Item $OpencodeJson $backup }
[IO.File]::WriteAllText($OpencodeJson, $after, (New-Object Text.UTF8Encoding $false))
Write-Host "opencode.json: updated (backup $backup)"
