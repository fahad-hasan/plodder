# setup.ps1: takes a Windows PC with a GPU from a Plodder clone to a running Plodder (plan
# 2026-12-21-plodder-setup-plan). It finds what is there, installs what is missing (asking first), asks about the
# optional parts, writes your settings and registers Plodder's services.
#
#   powershell -ExecutionPolicy Bypass -File setup.ps1          ask, install, set up, start
#   powershell -ExecutionPolicy Bypass -File setup.ps1 -Check   show what is there and what is missing; change nothing
#   powershell -ExecutionPolicy Bypass -File setup.ps1 -Yes     take every default; ask for no key
#
# Run it again any time: what is already set up is left as it is, and only what is missing is asked about.
param([switch]$Check, [switch]$Yes)

$Root = $PSScriptRoot
. (Join-Path $Root 'stack\Paths.ps1')
. (Join-Path $Root 'stack\Setup.ps1')
. (Join-Path $Root 'dashboard\stack_default.ps1')   # Set-DefaultModel: checks the id, keeps a copy
$script:SetupYes = [bool]$Yes
$ps = Join-Path $PSHOME 'powershell.exe'
function Say([string]$t, [string]$c = 'Gray') { Write-Host $t -ForegroundColor $c }
function ById($items, $id) { $items | Where-Object { $_.Id -eq $id } | Select-Object -First 1 }
function Last($r) { (@($r.Out | Where-Object { "$_".Trim() }) | Select-Object -Last 1) }

Say "Plodder setup: $Root" 'Cyan'
$items = Get-SetupItems $Root
Show-SetupTable $items
if ($Check) { exit $(if (@($items | Where-Object { $_.Required -and -not $_.Found }).Count) { 1 } else { 0 }) }

$results = @{}
$freshStack = Initialize-StackFile $Root
$sj = Join-Path $Root 'stack.json'; $example = Join-Path $Root 'stack.example.json'

# ---- 1. Required tools -----------------------------------------------------------------------------------------
$missing = @($items | Where-Object { $_.Id -in 'git', 'node', 'opencode', 'bunshim', 'acceptance' -and -not $_.Found })
if ($missing.Count) {
    Say ''
    if (Read-YesNo ("Install the missing ones now (" + (($missing | ForEach-Object { $_.Name }) -join ', ') + ')?') $true) {
        foreach ($i in $missing) {
            Say "Installing $($i.Name)..."
            $results[$i.Id] = Install-SetupItem $i $Root
            Say "  $($results[$i.Id])"
        }
    } else { foreach ($i in $missing) { $results[$i.Id] = 'skipped' } }
}
$oc = ById $items 'opencode'
if ($oc.Found -and $oc.Note -like '*tested on*') {
    if (Read-YesNo "Replace OpenCode with $($script:OpencodeVersion), the version Plodder is tested on?" $false) { $results.opencode = Install-OpenCode -Replace; Say "  $($results.opencode)" }
}
if (Add-UserPath $script:LocalBin) { Say "Added $($script:LocalBin) to your PATH (new windows see it)." }
Update-SessionPath

if (-not (ById $items 'strata').Found) {
    Say ''
    Say "Strata runs the local model. Install it from $($script:StrataPage)"
    Say '(Strata-<version>-windows-x64-setup.exe), open it once and download a model in it.'
    if (-not $script:SetupYes) { [void](Read-SetupLine 'Press Enter once Strata is installed, or S then Enter to skip') }
    $results.strata = if (Get-SetupStrataCmd) { 'installed' } else { 'skipped:no Strata, so no local model' }
}

# ---- 2. Where your projects are (asked while it is not an existing folder) --------------------------------------
$cur = [string](Get-StackObject $Root).projectsRoot
if ($freshStack -or -not ($cur -and (Test-Path -LiteralPath $cur -PathType Container))) {
Say ''
$def = if ($cur -and (Test-Path -LiteralPath $cur -PathType Container)) { $cur } else { Split-Path $Root -Parent }
do {
    $ans = Read-Choice 'Folder that holds your projects' $def
    $ok = Test-Path -LiteralPath $ans -PathType Container
    if (-not $ok) { Say "  There is no folder $ans. Make it first, or give another." 'Yellow' }
} until ($ok -or $script:SetupYes)
if ($ok) { $results.projects = Set-StackValue $sj 'projectsRoot' (ConvertTo-JsonText $ans.TrimEnd('\')) }
}

# ---- 3. The model ----------------------------------------------------------------------------------------------
if (-not (ById $items 'model').Found) {
    Say ''
    $strata = Get-SetupStrataCmd
    $ready = @(Get-ReadyModels $Root)
    if ($ready.Count) {
        Say 'Models set up in Strata:'; for ($k = 0; $k -lt $ready.Count; $k++) { Say "  $($k + 1). $($ready[$k].name)" }
        $pick = $ready[(Read-Index 'Which model should Plodder start?' $ready.Count) - 1]
        $results.model = 'saved:' + $pick.id + ' ' + (Set-DefaultModel $sj $pick.id)
    } elseif (-not $strata) { $results.model = 'skipped:no Strata' }
    else {
        $choices = @(Get-ModelChoices $strata)
        if (-not $choices.Count) {
            Say 'Strata has no model downloaded yet. Download one in the Strata app, then run setup again (README: Add a model).' 'Yellow'
            $results.model = 'skipped:no model downloaded in Strata'
        } else {
            Say 'Models Strata has:'
            for ($k = 0; $k -lt $choices.Count; $k++) { Say ("  {0}. {1}{2}" -f ($k + 1), $choices[$k].Label, $(if ($choices[$k].Kind -eq 'preset') { ' (your preset)' } else { '' })) }
            $c = $choices[(Read-Index 'Which model should Plodder use?' $choices.Count) - 1]
            Say "Setting up $($c.Label) in Strata. This starts it once; a first start can take 10-15 minutes." 'Yellow'
            $since = Get-Date
            if ($c.Kind -eq 'preset') { $r = Invoke-SetupNative $strata @('launch', '--preset', $c.Preset, '--no-tui', '--yes') }
            else {
                $c | Add-Member -NotePropertyName Preset -NotePropertyValue (ConvertTo-Slug $c.Label) -Force
                $pa = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $Root 'stack\presets.ps1'), '-Preset', $c.Preset, '-Family', $c.Family, '-Model', $c.Model, '-Strata', $strata)
                if ($c.ModelPath) { $pa += @('-ModelPath', $c.ModelPath) }
                $r = Invoke-SetupNative $ps $pa
            }
            $slug = Find-LaunchSlug $c.Preset $since
            [void](Invoke-SetupNative $strata @('launch', '--stop', '--preset', $c.Preset))
            if ($r.Code -ne 0 -or -not $slug) { $results.model = "failed:Strata could not set it up (exit $($r.Code)): $(Last $r)" }
            else {
                $entry = New-ModelEntry $c $slug
                [void](Add-StackModel $sj $example $entry)
                [void](Set-DefaultModel $sj $entry.id)
                $results.model = "saved:$($entry.id)"
            }
        }
    }
}

# ---- 4. Optional tools -----------------------------------------------------------------------------------------
$ask = [ordered]@{
    tailscale   = 'Tailscale lets you open the dashboard from your phone. Install it?'
    cloudflared = "cloudflared makes the dashboard's Share links work. Install it?"
    python      = "Python runs Python projects' tests and the speed bench. Install it?"
}
foreach ($id in $ask.Keys) {
    if ((ById $items $id).Found) { continue }
    Say ''
    if (Read-YesNo $ask[$id] $false) { Say "Installing..."; $results[$id] = Install-SetupItem (ById $items $id) $Root; Say "  $($results[$id])" }
    else { $results[$id] = 'skipped' }
}
# Serving OpenCode on the tailnet needs Tailscale installed and signed in; otherwise every Start would fail on it.
$ts = Get-SetupCommandPath 'tailscale'
$tsUp = $ts -and ((Invoke-SetupNative $ts @('status')).Code -eq 0)
# A stack.json made in this run is changed without asking; your own only when you say so.
if (-not $tsUp -and (Get-StackObject $Root).tailscaleServe) {
    if ($freshStack -or (Read-YesNo 'Tailscale is not installed or not signed in, and stack.json serves OpenCode on it (tailscaleServe), so Start would fail. Turn that off?' $false)) {
        [void](Set-StackValue $sj 'tailscaleServe' 'false')
        Say $(if ($ts) { 'tailscaleServe is off. After you sign in (tailscale up), set "tailscaleServe": true in stack.json.' } else { 'tailscaleServe is off (no Tailscale).' })
    }
}

# ---- 5. Keys (typed hidden, never shown) --------------------------------------------------------------------------
$keyChanged = $false
if (-not $script:SetupYes) {
    if (-not (ById $items 'brave').Found) {
        $s = Read-SetupSecret "Brave Search API key for the agents' web search (Enter to skip)"
        if ($s -and $s.Length) { Set-EnvLine (Join-Path (Get-DataDirOf $Root) '.env') 'BRAVE_API_KEY' (ConvertFrom-Secure $s).Trim(); $results.brave = 'saved' } else { $results.brave = 'skipped' }
    }
    foreach ($p in @(@('anthropic', 'Anthropic API key for the Opus Planner, Visual Review and Judge (Enter to skip)'), @('openrouter', 'OpenRouter API key for the DeepSeek steps (Enter to skip)'))) {
        if ((ById $items $p[0]).Found) { continue }
        if (Save-SecretFile (Get-KeyFile $Root $p[0]) (Read-SetupSecret $p[1])) { $results[$p[0]] = 'saved'; $keyChanged = $true } else { $results[$p[0]] = 'skipped' }
    }
}

# ---- 6. Services and the first start -------------------------------------------------------------------------------
Say ''
if (Read-YesNo "Register Plodder's services and start everything now?" $true) {
    $ocJson = Join-Path $env:USERPROFILE '.config\opencode\opencode.json'
    if (-not (Test-Path -LiteralPath $ocJson)) {
        New-Item -ItemType Directory -Force (Split-Path $ocJson) | Out-Null
        [IO.File]::WriteAllText($ocJson, '{ "$schema": "https://opencode.ai/config.json" }', $script:Utf8NoBom)
    }
    $dashPort = (Get-StackObject $Root).ports.dashboard; if (-not $dashPort) { $dashPort = 4097 }
    $jobs = @(Get-RunningJobs $dashPort)
    $desk = Get-CimInstance Win32_Process -Filter "Name = 'explorer.exe'" -ErrorAction SilentlyContinue | Where-Object { (Invoke-CimMethod -InputObject $_ -MethodName GetOwner -ErrorAction SilentlyContinue).User -eq $env:USERNAME }
    if ($jobs.Count) {
        # Writing opencode.json or starting makes OpenCode restart, which would end the job (cloud-models.json _help).
        Say "A queue job is running ($($jobs -join ', ')): OpenCode's config and the model are left alone. Run setup again when the queue is idle." 'Yellow'
        $results.agents = 'skipped:a queue job is running'
    } else {
        if ($keyChanged -or @(Get-CloudToApply $Root $ocJson).Count) {
            $r = Invoke-SetupNative $ps @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $Root 'opencode\apply-cloud.ps1'))
            $results.cloud = if ($r.Code -eq 0) { 'ok' } else { "failed:apply-cloud: $(Last $r)" }
            Say "Cloud models: $(Last $r)"
        }
        $r = Invoke-SetupNative $ps @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $Root 'opencode\apply-config.ps1'))
        $results.agents = if ($r.Code -eq 0) { 'ok' } else { "failed:apply-config: $(Last $r)" }
        Say "Agents: $(Last $r)"
    }
    $serp = Join-Path $Root 'serp'
    if (-not (Test-Path -LiteralPath (Join-Path $serp 'node_modules'))) {
        $npm = Get-SetupCommandPath 'npm.cmd'
        if ($npm) { [void](Invoke-SetupNative $npm @('install', '--no-audit', '--no-fund') $serp) }
    }
    $exe = Join-Path (Get-DataDirOf $Root) 'bin\Plodder.exe'
    if (-not (Get-SetupTask 'Plodder') -or -not (Get-SetupTask 'PlodderTrim') -or -not (Test-Path -LiteralPath $exe)) {
        $r = Invoke-SetupNative $ps @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $Root 'stack\install.ps1'), '-NoStart')
        $results.app = if ($r.Code -eq 0) { 'installed' } else { "failed:install.ps1: $(Last $r)" }
    }
    $reg = Register-PlodderServices $Root
    foreach ($k in $reg.Keys) { if ($reg[$k] -like 'different:*') { Say "Task $k is already there with another action; left as it is: $($reg[$k].Substring(10))" 'Yellow' } }
    $new = @($reg.Keys | Where-Object { $reg[$_] -eq 'registered' })
    $results.services = if ($new.Count) { 'registered:' + ($new -join ', ') } else { 'ok' }
    $def = (Get-StackObject $Root).defaultModel
    # The tray starts the stack at logon (task Plodder), so Start here registers no logon trigger of its own.
    if ($jobs.Count) { $results.start = 'skipped:a queue job is running' }
    elseif (-not $desk) { $results.start = 'skipped:nobody is logged in to the desktop; the tray starts it at logon' }
    elseif (@(Get-ReadyModels $Root | Where-Object { $_.id -eq $def }).Count) {
        Say 'Starting the model and OpenCode (a cold start can take 10-15 minutes)...' 'Yellow'
        $r = Invoke-SetupNative $ps @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $Root 'stack\stack.ps1'), '-Action', 'Start')
        $results.start = if ($r.Code -eq 0) { 'ok' } else { "failed:$(Last $r)" }
    } else { $results.start = 'skipped:no model set up yet' }
    foreach ($t in 'Plodder', 'HarnessDashboard', 'PlodderQueue', 'HarnessSerp') {
        $task = Get-SetupTask $t
        if ($task -and $task.State -ne 'Running') { try { Start-ScheduledTask -TaskName $t } catch { } }
    }
    if (-not $desk) { Say "Nobody is logged in to the desktop as $($env:USERNAME), so the services start at the next logon." 'Yellow' }
    else {
        $ports = (Get-StackObject $Root).ports
        $want = [ordered]@{ dashboard = $(if ($ports.dashboard) { $ports.dashboard } else { 4097 }); queue = 4099 }
        if ($results.start -eq 'ok') { $want.opencode = $(if ($ports.opencode) { $ports.opencode } else { 4096 }) }
        foreach ($k in $want.Keys) {
            $up = $false
            for ($w = 0; $w -lt 30 -and -not $up; $w++) { $up = [bool](Get-NetTCPConnection -LocalPort $want[$k] -State Listen -ErrorAction SilentlyContinue); if (-not $up) { Start-Sleep 1 } }
            $results["port-$k"] = if ($up) { 'ok' } else { "failed:nothing on port $($want[$k]) (see data\logs)" }
        }
    }
}

# ---- 7. Summary ---------------------------------------------------------------------------------------------------
Say ''
Say 'Summary' 'Cyan'
$after = Get-SetupItems $Root
Show-SetupTable $after $results
foreach ($k in $results.Keys | Where-Object { $_ -like 'port-*' -or $_ -in 'projects', 'cloud', 'agents', 'app', 'start' }) {
    $v = $results[$k]; Say ('  {0,-38} {1}' -f $k, $v) $(if ($v -like 'failed*') { 'Red' } else { 'Gray' })
}
$dash = (Get-StackObject $Root).ports.dashboard; if (-not $dash) { $dash = 4097 }
Say ''
Say "Dashboard: http://localhost:$dash" 'Cyan'
exit $(if (@($after | Where-Object { $_.Required -and -not $_.Found }).Count -or @($results.Values | Where-Object { "$_" -like 'failed*' }).Count) { 1 } else { 0 })
