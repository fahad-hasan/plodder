# Setup.ps1: the pieces of setup.ps1 (plan 2026-12-21-plodder-setup-plan), dot-sourced so stack\test\setup.test.ps1
# can load them. Each Get-Setup*/Invoke-Setup*/Read-Setup* function below is a seam: the tests define their own after
# dot-sourcing this file. Windows PowerShell 5.1, ASCII only. Keys are never printed.

$script:OpencodeVersion = '2.6.7'
$script:OpencodeRepo    = 'anomalyco/opencode'
$script:StrataPage      = 'https://github.com/Niko1221/Strata/releases/latest'
$script:LocalBin        = Join-Path $env:USERPROFILE '.local\bin'
$script:Utf8NoBom       = New-Object Text.UTF8Encoding $false

# id -> winget id and the page to install it by hand.
$script:WingetIds = @{
    git         = @('Git.Git', 'https://git-scm.com/download/win')
    node        = @('OpenJS.NodeJS.LTS', 'https://nodejs.org')
    tailscale   = @('Tailscale.Tailscale', 'https://tailscale.com/download/windows')
    cloudflared = @('Cloudflare.cloudflared', 'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/')
    python      = @('Python.Python.3.13', 'https://www.python.org/downloads/windows/')
}

# ---- seams ------------------------------------------------------------------------------------------------------
function Get-SetupCommandPath([string]$Name) {
    # The Store's python.exe stub (WindowsApps) only opens the Store: not Python.
    $c = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue | Where-Object { $_.Source -notmatch '\\WindowsApps\\' } | Select-Object -First 1
    if ($c) { $c.Source } else { $null }
}
function Get-SetupTask([string]$Name) { Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue }
function Get-SetupStrataCmd { try { Get-StrataCmd } catch { $null } }
function Get-SetupOpencodeVersion([string]$Exe) { try { ConvertTo-OpencodeVersion ((& $Exe --version 2>$null) | Select-Object -First 1) } catch { '' } }
# "opencode v2.5.1", "v2.5.1" or "2.5.1" -> "2.5.1".
function ConvertTo-OpencodeVersion([string]$Text) { if ($Text -match '(\d+\.\d+\.\d+)') { $Matches[1] } else { $Text.Trim() } }
function Invoke-SetupNative([string]$Exe, [string[]]$Arguments, [string]$Dir) {
    $keep = Get-Location
    try {
        if ($Dir) { Set-Location -LiteralPath $Dir }
        $out = @(& $Exe @Arguments 2>&1 | ForEach-Object { "$_" })
        [pscustomobject]@{ Code = $LASTEXITCODE; Out = $out }
    } catch { [pscustomobject]@{ Code = 1; Out = @("$_") } } finally { Set-Location $keep }
}
function Read-SetupLine([string]$Prompt) { Read-Host $Prompt }
function Read-SetupSecret([string]$Prompt) { Read-Host $Prompt -AsSecureString }
function Get-SetupRelease([string]$Version) { Invoke-RestMethod "https://api.github.com/repos/$($script:OpencodeRepo)/releases/tags/v$Version" -TimeoutSec 60 }
function Invoke-SetupDownload([string]$Url, [string]$File) { Invoke-WebRequest $Url -OutFile $File -UseBasicParsing -TimeoutSec 600 }
function Get-SetupQueue([int]$Port) { Invoke-RestMethod "http://127.0.0.1:$Port/api/queue" -TimeoutSec 5 }
function Register-SetupTask([string]$Name, [string]$Exe, [string]$Arguments) {
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    Register-ScheduledTask -TaskName $Name -Description "Plodder. Registered by setup.ps1" `
        -Action (New-ScheduledTaskAction -Execute $Exe -Argument $Arguments) `
        -Principal (New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited) `
        -Settings (New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)) `
        -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $user) | Out-Null
}

# ---- answers ----------------------------------------------------------------------------------------------------
$script:SetupYes = $false
# A question with a default. -Yes takes the default without asking. Y/N questions: Read-YesNo.
function Read-Choice([string]$Question, [string]$Default) {
    if ($script:SetupYes) { return $Default }
    $a = Read-SetupLine $(if ($Default) { "$Question [$Default]" } else { $Question })
    if ([string]::IsNullOrWhiteSpace($a)) { $Default } else { $a.Trim() }
}
function Read-YesNo([string]$Question, [bool]$Default) {
    if ($script:SetupYes) { return $Default }
    $a = Read-SetupLine ("$Question " + $(if ($Default) { '[Y/n]' } else { '[y/N]' }))
    if ([string]::IsNullOrWhiteSpace($a)) { return $Default }
    return ($a.Trim() -match '^(y|yes)$')
}

# A number from 1 to $Count; asked again until it is one. -Yes takes 1.
function Read-Index([string]$Question, [int]$Count) {
    while ($true) {
        $a = Read-Choice $Question '1'
        if ($a -match '^\d+$' -and [int]$a -ge 1 -and [int]$a -le $Count) { return [int]$a }
        Write-Host "  Give a number from 1 to $Count." -ForegroundColor Yellow
    }
}
# The titles of queue jobs running now (none when the dashboard is not up, as on a fresh PC).
function Get-RunningJobs([int]$Port) {
    try { @((Get-SetupQueue $Port).tasks | Where-Object { $_.state -eq 'running' } | ForEach-Object { [string]$_.title }) } catch { @() }
}
# The cloud providers with a key whose provider opencode.json lacks: apply-cloud.ps1 should write them (the key
# may have been put there by hand, or typed in a run that did not get to apply it).
function Get-CloudToApply([string]$Root, [string]$OpencodeJson) {
    $have = @()
    try { $have = @(([IO.File]::ReadAllText($OpencodeJson) | ConvertFrom-Json).provider.PSObject.Properties | ForEach-Object { $_.Name }) } catch { }
    $names = @()
    try { $names = @(([IO.File]::ReadAllText((Join-Path $Root 'cloud-models.json')) | ConvertFrom-Json).providers.PSObject.Properties | ForEach-Object { $_.Name }) } catch { }
    @($names | Where-Object { (Test-FileHasText (Get-KeyFile $Root $_)) -and $have -notcontains $_ })
}

# ---- the inventory ----------------------------------------------------------------------------------------------
function New-SetupItem($Id, $Name, $Required, $Found, $Note = '', $Path = '') {
    [pscustomobject]@{ Id = $Id; Name = $Name; Required = $Required; Found = [bool]$Found; Path = $Path; Note = $Note }
}
function Get-StackObject([string]$Root) {
    $f = Join-Path $Root 'stack.json'
    if (-not (Test-Path -LiteralPath $f)) { $f = Join-Path $Root 'stack.example.json' }
    try { [IO.File]::ReadAllText($f).TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { [pscustomobject]@{} }
}
function Get-SecretsDirOf([string]$Root) {
    $s = Get-StackObject $Root
    $data = if ($env:PLODDER_DATA) { $env:PLODDER_DATA } elseif ($s.dataDir) { if ([IO.Path]::IsPathRooted($s.dataDir)) { $s.dataDir } else { Join-Path $Root $s.dataDir } } else { Join-Path $Root 'data' }
    if ($s.secretsDir) { if ([IO.Path]::IsPathRooted($s.secretsDir)) { $s.secretsDir } else { Join-Path $Root $s.secretsDir } } else { Join-Path $data 'secrets' }
}
function Get-DataDirOf([string]$Root) { Split-Path (Get-SecretsDirOf $Root) -Parent }
# True when the file holds something; the content is read, never returned or printed.
function Test-FileHasText([string]$File) {
    if (-not (Test-Path -LiteralPath $File)) { return $false }
    return ([IO.File]::ReadAllText($File).Trim().Length -gt 0)
}
function Test-EnvLineSet([string]$File, [string]$Name) {
    if (-not (Test-Path -LiteralPath $File)) { return $false }
    foreach ($l in [IO.File]::ReadAllLines($File)) { if ($l -match ('^\s*' + [regex]::Escape($Name) + '\s*=\s*\S')) { return $true } }
    return $false
}
# The key file of a cloud-models.json provider: a name in the secrets folder, or a full path.
function Get-KeyFile([string]$Root, [string]$Provider) {
    $kf = $null
    try { $kf = ([IO.File]::ReadAllText((Join-Path $Root 'cloud-models.json')) | ConvertFrom-Json).providers.$Provider.keyFile } catch { }
    if (-not $kf) { $kf = "$Provider.key" }
    if ([IO.Path]::IsPathRooted($kf)) { $kf } else { Join-Path (Get-SecretsDirOf $Root) $kf }
}
function Get-LaunchDir { if ($env:PLODDER_STRATA_LAUNCH) { $env:PLODDER_STRATA_LAUNCH } else { Join-Path $env:LOCALAPPDATA 'Strata\launch' } }
# The stack.json models whose Strata launch file exists (set up, so Plodder can start them).
function Get-ReadyModels([string]$Root) {
    @((Get-StackObject $Root).models | Where-Object { $_ -and $_.strataBase -and (Test-Path -LiteralPath (Join-Path (Get-LaunchDir) (([string]$_.strataBase -replace '^launch-', '') + '.json'))) })
}
$script:ServiceTasks = @('Plodder', 'PlodderTrim', 'LocalLLMStack', 'HarnessDashboard', 'PlodderQueue', 'HarnessSerp')

function Get-SetupItems([string]$Root) {
    $items = @()
    $git = Get-SetupCommandPath 'git'; $items += New-SetupItem 'git' 'Git' $true $git '' $git
    $node = Get-SetupCommandPath 'node'; $items += New-SetupItem 'node' 'Node.js' $true $node '' $node
    $oc = Join-Path $script:LocalBin 'opencode.exe'
    if (Test-Path -LiteralPath $oc) {
        $v = Get-SetupOpencodeVersion $oc
        $note = if ($v -eq $script:OpencodeVersion) { "version $v" } else { "version $v, Plodder is tested on $($script:OpencodeVersion)" }
        $items += New-SetupItem 'opencode' 'OpenCode' $true $true $note $oc
    } else { $items += New-SetupItem 'opencode' 'OpenCode' $true $false "version $($script:OpencodeVersion) goes to $($script:LocalBin)" }
    $shim = Join-Path $script:LocalBin 'bun.cmd'
    $items += New-SetupItem 'bunshim' 'bun (the Bun inside OpenCode)' $true (Test-Path -LiteralPath $shim) '' $shim
    $strata = Get-SetupStrataCmd
    $items += New-SetupItem 'strata' 'Strata' $true $strata $(if (-not $strata) { "get it from $($script:StrataPage)" } else { '' }) $strata
    $acc = Join-Path $Root 'acceptance'
    $accOk = (Test-Path -LiteralPath (Join-Path $acc 'node_modules\playwright')) -and [bool](Get-ChildItem -LiteralPath (Join-Path $acc 'browsers') -Directory -Filter 'chromium*' -ErrorAction SilentlyContinue)
    $items += New-SetupItem 'acceptance' 'Screenshot runner (Playwright)' $true $accOk ''
    $ready = @(Get-ReadyModels $Root)
    $def = (Get-StackObject $Root).defaultModel
    $modelOk = [bool]($ready | Where-Object { $_.id -eq $def })
    $items += New-SetupItem 'model' 'A local model' $true $modelOk $(if ($modelOk) { $def } elseif ($ready.Count) { "defaultModel '$def' is not set up in Strata" } else { 'none set up yet' })
    $ts = Get-SetupCommandPath 'tailscale'; $items += New-SetupItem 'tailscale' 'Tailscale (dashboard from your phone)' $false $ts '' $ts
    $cfTool = [string](Get-StackObject $Root).tools.cloudflared
    $cf = if ($cfTool -and (Test-Path -LiteralPath $cfTool)) { $cfTool } else { Get-SetupCommandPath 'cloudflared' }
    $items += New-SetupItem 'cloudflared' 'cloudflared (Share links)' $false $cf '' $cf
    $py = Get-SetupCommandPath 'py'; if (-not $py) { $py = Get-SetupCommandPath 'python' }
    $items += New-SetupItem 'python' 'Python (Python projects, the bench)' $false $py '' $py
    $items += New-SetupItem 'brave' 'Brave Search key (web search)' $false (Test-EnvLineSet (Join-Path (Get-DataDirOf $Root) '.env') 'BRAVE_API_KEY')
    $items += New-SetupItem 'anthropic' 'Anthropic key (Opus steps)' $false (Test-FileHasText (Get-KeyFile $Root 'anthropic'))
    $items += New-SetupItem 'openrouter' 'OpenRouter key (DeepSeek steps)' $false (Test-FileHasText (Get-KeyFile $Root 'openrouter'))
    $missing = @($script:ServiceTasks | Where-Object { -not (Get-SetupTask $_) })
    $items += New-SetupItem 'services' "Plodder's services (scheduled tasks)" $true ($missing.Count -eq 0) $(if ($missing.Count) { 'missing: ' + ($missing -join ', ') } else { '' })
    return $items
}

function Show-SetupTable($Items, [hashtable]$Results = @{}) {
    foreach ($i in $Items) {
        $state = if ($Results.ContainsKey($i.Id)) { $Results[$i.Id] } elseif ($i.Found) { 'OK' } elseif ($i.Required) { 'MISSING' } else { 'not set up' }
        $line = '  {0,-38} {1,-12} {2}' -f $i.Name, $state, $i.Note
        $color = if ($state -eq 'OK' -or $state -like 'installed*' -or $state -like 'saved*') { 'Green' } elseif ($state -eq 'MISSING' -or $state -like 'failed*') { 'Red' } else { 'Gray' }
        Write-Host $line.TrimEnd() -ForegroundColor $color
    }
}

# ---- installs ---------------------------------------------------------------------------------------------------
# The user and machine PATH again, so a tool winget just installed works in this run.
function Update-SessionPath {
    $env:Path = (@([Environment]::GetEnvironmentVariable('Path', 'Machine'), [Environment]::GetEnvironmentVariable('Path', 'User')) | Where-Object { $_ }) -join ';'
}
# Adds a folder to the user PATH once. Returns $true when it added it.
function Add-UserPath([string]$Dir) {
    $cur = [Environment]::GetEnvironmentVariable('Path', 'User')
    if (@($cur -split ';' | Where-Object { $_.TrimEnd('\') -ieq $Dir.TrimEnd('\') }).Count) { return $false }
    [Environment]::SetEnvironmentVariable('Path', ((@($cur, $Dir) | Where-Object { $_ }) -join ';'), 'User')
    return $true
}
function Install-WithWinget([string]$Id) {
    $w = $script:WingetIds[$Id]
    $winget = Get-SetupCommandPath 'winget'
    if (-not $winget) { return "failed:winget not found, install it from $($w[1])" }
    $r = Invoke-SetupNative $winget @('install', '--id', $w[0], '--exact', '--accept-package-agreements', '--accept-source-agreements')
    Update-SessionPath
    if ($r.Code -ne 0) { return "failed:winget install $($w[0]) exit $($r.Code), install it from $($w[1])" }
    return 'installed'
}
# OpenCode from its GitHub release zip, the sha256 checked against GitHub's digest. An existing exe is kept unless -Replace.
function Install-OpenCode([string]$Version = $script:OpencodeVersion, [switch]$Replace) {
    $exe = Join-Path $script:LocalBin 'opencode.exe'
    if ((Test-Path -LiteralPath $exe) -and -not $Replace) { return 'skipped:opencode.exe is there; kept' }
    try { $asset = @((Get-SetupRelease $Version).assets | Where-Object { $_.name -eq 'opencode-windows-x64.zip' })[0] } catch { return "failed:could not read release v$Version ($_)" }
    if (-not $asset) { return "failed:release v$Version has no opencode-windows-x64.zip" }
    if ([string]$asset.digest -notmatch '^sha256:([0-9a-fA-F]{64})$') { return 'failed:the release gives no sha256 digest to check the download against' }
    $want = $Matches[1].ToLower()
    $tmp = Join-Path $env:TEMP ('plodder-oc-' + [guid]::NewGuid().ToString('N').Substring(0, 8)); New-Item -ItemType Directory $tmp | Out-Null
    try {
        $zip = Join-Path $tmp 'opencode.zip'
        Invoke-SetupDownload $asset.browser_download_url $zip
        $got = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLower()
        if ($got -ne $want) { return "failed:download sha256 $got does not match GitHub's $want; nothing installed" }
        Expand-Archive -LiteralPath $zip -DestinationPath (Join-Path $tmp 'x') -Force
        $found = Get-ChildItem -LiteralPath (Join-Path $tmp 'x') -Recurse -Filter 'opencode.exe' | Select-Object -First 1
        if (-not $found) { return 'failed:the zip has no opencode.exe' }
        New-Item -ItemType Directory -Force $script:LocalBin | Out-Null
        Copy-Item -LiteralPath $found.FullName $exe -Force
        return "installed:v$Version"
    } catch { return "failed:$_" } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
}
# bun.cmd: runs the Bun built into opencode.exe. Written only when missing.
function New-BunShim {
    $f = Join-Path $script:LocalBin 'bun.cmd'
    if (Test-Path -LiteralPath $f) { return 'skipped:bun.cmd is there' }
    New-Item -ItemType Directory -Force $script:LocalBin | Out-Null
    $lines = @('@echo off', 'rem bun shim: runs the Bun built into opencode.exe (BUN_BE_BUN=1). Installed by Plodder setup.ps1.',
               'setlocal', 'set BUN_BE_BUN=1', '"%~dp0opencode.exe" %*', 'exit /b %ERRORLEVEL%')
    [IO.File]::WriteAllText($f, (($lines -join "`r`n") + "`r`n"), [Text.Encoding]::ASCII)
    return 'installed'
}
# The screenshot runner: acceptance\node_modules (npm ci) and Chromium in acceptance\browsers, where Plodder looks.
function Install-Acceptance([string]$Root) {
    $acc = Join-Path $Root 'acceptance'
    $npm = Get-SetupCommandPath 'npm.cmd'; if (-not $npm) { $npm = Get-SetupCommandPath 'npm' }
    $npx = Get-SetupCommandPath 'npx.cmd'; if (-not $npx) { $npx = Get-SetupCommandPath 'npx' }
    if (-not $npm -or -not $npx) { return 'failed:npm not found (install Node.js first)' }
    if (-not (Test-Path -LiteralPath (Join-Path $acc 'node_modules\playwright'))) {
        $r = Invoke-SetupNative $npm @('ci', '--no-audit', '--no-fund') $acc
        if ($r.Code -ne 0) { return "failed:npm ci in acceptance exit $($r.Code)" }
    }
    $keep = $env:PLAYWRIGHT_BROWSERS_PATH; $env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $acc 'browsers'
    try { $r = Invoke-SetupNative $npx @('playwright', 'install', 'chromium') $acc } finally { $env:PLAYWRIGHT_BROWSERS_PATH = $keep }
    if ($r.Code -ne 0) { return "failed:playwright install chromium exit $($r.Code)" }
    return 'installed'
}
function Install-SetupItem($Item, [string]$Root) {
    switch ($Item.Id) {
        'opencode'   { return Install-OpenCode }
        'bunshim'    { return New-BunShim }
        'acceptance' { return Install-Acceptance $Root }
        default {
            if ($script:WingetIds.ContainsKey($Item.Id)) { return Install-WithWinget $Item.Id }
            return "skipped:$($Item.Name) is not installed by setup"
        }
    }
}

# ---- settings -----------------------------------------------------------------------------------------------------
function ConvertTo-JsonText([string]$s) {
    $b = New-Object Text.StringBuilder
    foreach ($c in $s.ToCharArray()) {
        switch ($c) {
            '"' { [void]$b.Append('\"') } '\' { [void]$b.Append('\\') }
            "`n" { [void]$b.Append('\n') } "`r" { [void]$b.Append('\r') } "`t" { [void]$b.Append('\t') }
            default { if ([int]$c -lt 32 -or [int]$c -gt 126) { [void]$b.Append(('\u{0:x4}' -f [int]$c)) } else { [void]$b.Append($c) } }
        }
    }
    '"' + $b.ToString() + '"'
}
# Sets one top-level value of stack.json, keeping the rest of the file byte for byte (a text edit, like
# Set-DefaultModel). $Json is the value as JSON text. A key the file lacks goes in first. Returns changed|unchanged.
function Set-StackValue([string]$Path, [string]$Key, [string]$Json) {
    $raw = [IO.File]::ReadAllText($Path).TrimStart([char]0xFEFF)
    $re = [regex]('("' + [regex]::Escape($Key) + '"\s*:\s*)("(?:[^"\\]|\\.)*"|true|false|null|-?\d+(?:\.\d+)?)')
    $m = $re.Match($raw)
    if ($m.Success) {
        if ($m.Groups[2].Value -eq $Json) { return 'unchanged' }
        $new = $raw.Substring(0, $m.Groups[2].Index) + $Json + $raw.Substring($m.Groups[2].Index + $m.Groups[2].Length)
    } else {
        $i = $raw.IndexOf('{'); if ($i -lt 0) { throw "$Path is not a JSON object" }
        $new = $raw.Substring(0, $i + 1) + "`r`n  `"$Key`": $Json," + $raw.Substring($i + 1)
    }
    $null = $new | ConvertFrom-Json   # throws rather than write a broken file
    [IO.File]::WriteAllText($Path, $new, $script:Utf8NoBom)
    return 'changed'
}
# NAME=value in a .env file: replaced when the line is there, else added. No BOM. The value is never printed.
function Set-EnvLine([string]$File, [string]$Name, [string]$Value) {
    New-Item -ItemType Directory -Force (Split-Path $File) | Out-Null
    $lines = if (Test-Path -LiteralPath $File) { @([IO.File]::ReadAllLines($File)) } else { @() }
    $re = '^\s*' + [regex]::Escape($Name) + '\s*='
    $done = $false
    $out = @(foreach ($l in $lines) { if ($l -match $re) { if (-not $done) { "$Name=$Value"; $done = $true } } else { $l } })
    if (-not $done) { $out += "$Name=$Value" }
    [IO.File]::WriteAllText($File, (($out -join "`r`n") + "`r`n"), $script:Utf8NoBom)
}
function ConvertFrom-Secure([Security.SecureString]$S) {
    $p = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($S)
    try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($p) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p) }
}
# A key on its own line in its file, no BOM. Returns $true when one was written ($false: nothing typed).
function Save-SecretFile([string]$File, [Security.SecureString]$Secret) {
    if (-not $Secret -or $Secret.Length -eq 0) { return $false }
    $plain = (ConvertFrom-Secure $Secret).Trim()
    if (-not $plain) { return $false }
    New-Item -ItemType Directory -Force (Split-Path $File) | Out-Null
    [IO.File]::WriteAllText($File, $plain, $script:Utf8NoBom)
    return $true
}

# ---- the model ------------------------------------------------------------------------------------------------------
function Invoke-StrataJson([string]$Strata, [string[]]$Arguments) {
    $keep = $env:PYTHONIOENCODING; $env:PYTHONIOENCODING = 'utf-8'
    try { $r = Invoke-SetupNative $Strata $Arguments } finally { $env:PYTHONIOENCODING = $keep }
    if ($r.Code -ne 0) { return $null }
    $text = ($r.Out -join "`n"); $i = $text.IndexOf('{')
    if ($i -lt 0) { return $null }
    try { $text.Substring($i) | ConvertFrom-Json } catch { $null }
}
# What Plodder can run: the user's Strata presets, then downloaded models no preset uses yet.
function Get-ModelChoices([string]$Strata) {
    $out = @()
    $presets = @((Invoke-StrataJson $Strata @('launch', '--list-presets', '--output', 'json')).presets | Where-Object { $_ })
    foreach ($p in $presets) {
        $out += [pscustomobject]@{ Kind = 'preset'; Label = [string]$p.name; Preset = [string]$p.name; Context = $p.context; Vision = ([string]$p.vision -ne 'off'); Port = $p.port }
    }
    $models = @((Invoke-StrataJson $Strata @('models', 'list', '--json')).models | Where-Object { $_ -and $_.component_status -eq 'present' })
    foreach ($m in $models) {
        if ($presets | Where-Object { $_.custom_id -eq $m.id -or ($_.model -and $_.model -eq $m.base_model -and $_.family -eq $m.base_family -and -not $_.custom_id) }) { continue }
        if (-not $m.base_family -or -not $m.base_model) { continue }   # an official build without them: make a preset in the Strata app
        $src = $null
        if ($m.custom -and $m.source_config) { try { $src = ([IO.File]::ReadAllText($m.source_config) | ConvertFrom-Json).custom_source } catch { } }
        $out += [pscustomobject]@{ Kind = 'model'; Label = [string]$(if ($m.display_name) { $m.display_name } else { $m.name }); Family = [string]$m.base_family
            Model = [string]$m.base_model; ModelPath = $src; Context = $m.context_tokens; Vision = $true; Port = 8890 }
    }
    return $out
}
function ConvertTo-Slug([string]$s) { (($s.ToLower() -replace '[^a-z0-9._-]+', '-').Trim('-')) }
# The launch file a preset made (Strata names it): the .json newer than $Since, else the one named like the preset.
function Find-LaunchSlug([string]$Preset, [datetime]$Since) {
    $dir = Get-LaunchDir
    $named = Join-Path $dir ((ConvertTo-Slug $Preset) + '.json')
    $new = Get-ChildItem -LiteralPath $dir -Filter '*.json' -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -notmatch '\.(choices|strata-original)\.json$' -and $_.LastWriteTime -gt $Since } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($new) { return $new.BaseName }
    if (Test-Path -LiteralPath $named) { return (ConvertTo-Slug $Preset) }
    return $null
}
function New-ModelEntry($Choice, [string]$Slug) {
    $ctx = if ($Choice.Context) { [int]$Choice.Context } else { 131072 }
    [ordered]@{ id = "strata-$Slug"; name = $Choice.Label; strataBase = "launch-$Slug"; port = $(if ($Choice.Port) { [int]$Choice.Port } else { 8890 })
        context = $ctx; outputLimit = [Math]::Min(40960, [int]($ctx / 4)); vision = [bool]$Choice.Vision }
}
function ConvertTo-EntryText($Entry) {
    $parts = foreach ($k in $Entry.Keys) {
        $v = $Entry[$k]
        $j = if ($v -is [bool]) { $(if ($v) { 'true' } else { 'false' }) } elseif ($v -is [int]) { "$v" } else { ConvertTo-JsonText ([string]$v) }
        "      `"$k`": $j"
    }
    "    {`r`n" + ($parts -join ",`r`n") + "`r`n    }"
}
# Where the "models" array's brackets are in the text: @(open, close), string-aware.
function Find-ModelsArray([string]$Raw) {
    $m = [regex]::Match($Raw, '"models"\s*:\s*\[')
    if (-not $m.Success) { return $null }
    $open = $m.Index + $m.Length - 1; $depth = 0; $inStr = $false
    for ($i = $open; $i -lt $Raw.Length; $i++) {
        $c = $Raw[$i]
        if ($inStr) { if ($c -eq '\') { $i++ } elseif ($c -eq '"') { $inStr = $false }; continue }
        if ($c -eq '"') { $inStr = $true } elseif ($c -eq '[' -or $c -eq '{') { $depth++ } elseif ($c -eq ']' -or $c -eq '}') { $depth--; if ($depth -eq 0) { return @($open, $i) } }
    }
    return $null
}
# Adds the model to stack.json. When the models are still the example's (none of them is this user's), they are
# replaced by this one. An entry with the same id is left as it is. Returns added|replaced|unchanged.
function Add-StackModel([string]$Path, [string]$ExamplePath, $Entry) {
    $raw = [IO.File]::ReadAllText($Path).TrimStart([char]0xFEFF)
    $cur = @(($raw | ConvertFrom-Json).models | ForEach-Object { $_.id })
    if ($cur -contains $Entry.id) { return 'unchanged' }
    $ex = @(([IO.File]::ReadAllText($ExamplePath) | ConvertFrom-Json).models | ForEach-Object { $_.id })
    $span = Find-ModelsArray $raw
    if (-not $span) { throw "$Path has no models list" }
    $text = ConvertTo-EntryText $Entry
    $onlyExample = $cur.Count -gt 0 -and -not (Compare-Object $cur $ex)
    if ($onlyExample -or $cur.Count -eq 0) {
        $new = $raw.Substring(0, $span[0] + 1) + "`r`n" + $text + "`r`n  " + $raw.Substring($span[1]); $r = 'replaced'
    } else {
        $new = $raw.Substring(0, $span[0] + 1) + "`r`n" + $text + ',' + $raw.Substring($span[0] + 1); $r = 'added'
    }
    $null = $new | ConvertFrom-Json
    [IO.File]::WriteAllText($Path, $new, $script:Utf8NoBom)
    return $r
}

# ---- services -------------------------------------------------------------------------------------------------------
# The three at-logon services that no other script registers, in the form they run on the operator's PC.
# conhost --headless: without it Windows opens an empty window at sign-in, and closing it stops the service.
function Get-ServiceSpecs([string]$Root) {
    $conhost = Join-Path $env:WINDIR 'System32\conhost.exe'
    $ps = { param($f) "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$f`"" }
    @(
        [pscustomobject]@{ Name = 'HarnessDashboard'; Exe = $conhost; Args = '--headless powershell.exe ' + (& $ps (Join-Path $Root 'dashboard\start.ps1')) }
        [pscustomobject]@{ Name = 'PlodderQueue'; Exe = $conhost; Args = '--headless powershell.exe ' + (& $ps (Join-Path $Root 'dashboard\start-queue.ps1')) }
        [pscustomobject]@{ Name = 'HarnessSerp'; Exe = $conhost; Args = '--headless powershell.exe ' + (& $ps (Join-Path $Root 'serp\start.ps1')) }
    )
}
# Registers each missing one. A task already there is never replaced: with the same action it is fine, with another
# it is reported. Returns name -> registered|ok|different:<its arguments>.
function Register-PlodderServices([string]$Root) {
    $r = [ordered]@{}
    foreach ($s in Get-ServiceSpecs $Root) {
        $t = Get-SetupTask $s.Name
        if (-not $t) { Register-SetupTask $s.Name $s.Exe $s.Args; $r[$s.Name] = 'registered'; continue }
        $a = @($t.Actions)[0]
        $r[$s.Name] = if ([string]$a.Arguments -eq $s.Args) { 'ok' } else { "different:$($a.Arguments)" }
    }
    return $r
}
