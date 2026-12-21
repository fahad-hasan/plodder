# Where Plodder's files are, for the PowerShell side (plan 2026-12-19-plodder-takeover-plan, Task 2); mirrors
# stack/paths.ts. Dot-source it: . (Join-Path $PSScriptRoot '..\stack\Paths.ps1')
# The root holds stack.example.json; stack.json is the user's own copy (untracked since plan
# 2026-12-21-plodder-public-plan), made from the example when missing.
function Get-PlodderRoot {
    for ($d = $PSScriptRoot; $d; $d = Split-Path $d -Parent) {
        if (Test-Path (Join-Path $d 'stack.example.json')) { Initialize-StackFile $d | Out-Null; return $d }
        if (Test-Path (Join-Path $d 'stack.json')) { return $d }
    }
    throw "stack.example.json not found above $PSScriptRoot"
}
# A fresh clone has only stack.example.json: copy it to stack.json. True when it copied; an existing file is kept.
function Initialize-StackFile([string]$Root) {
    $own = Join-Path $Root 'stack.json'; $example = Join-Path $Root 'stack.example.json'
    if ((Test-Path -LiteralPath $own) -or -not (Test-Path -LiteralPath $example)) { return $false }
    try { Copy-Item -LiteralPath $example $own; return $true } catch { return $false }
}
# stack.json's text as an object. A file that does not parse (a typo while editing) still yields its dataDir and
# secretsDir, so the services keep their data and keys until it is fixed (mirrors stackFromText in paths.ts).
function ConvertFrom-StackText([string]$text) {
    try { return ($text.TrimStart([char]0xFEFF) | ConvertFrom-Json) } catch { }
    $o = [ordered]@{}
    foreach ($k in 'dataDir', 'secretsDir') {
        $m = [regex]::Match($text, '"' + $k + '"\s*:\s*"((?:[^"\\]|\\.)*)"')
        if ($m.Success) { try { $o[$k] = ('"' + $m.Groups[1].Value + '"') | ConvertFrom-Json } catch { } }
    }
    return [pscustomobject]$o
}
function Get-PlodderStackRaw {
    try { return ConvertFrom-StackText ([IO.File]::ReadAllText((Join-Path (Get-PlodderRoot) 'stack.json'), [Text.Encoding]::UTF8)) } catch { return [pscustomobject]@{} }
}
function Resolve-FromRoot([string]$p) { if ([IO.Path]::IsPathRooted($p)) { $p } else { Join-Path (Get-PlodderRoot) $p } }
function Get-PlodderData {
    if ($env:PLODDER_DATA) { return $env:PLODDER_DATA }
    $s = Get-PlodderStackRaw
    if ($s.dataDir) { Resolve-FromRoot $s.dataDir } else { Join-Path (Get-PlodderRoot) 'data' }
}
function Get-PlodderSecrets { $s = Get-PlodderStackRaw; if ($s.secretsDir) { Resolve-FromRoot $s.secretsDir } else { Join-Path (Get-PlodderData) 'secrets' } }
# Runs stack/cli.ts on the Bun inside opencode.exe; returns its output lines, throws its output on failure.
function Invoke-StackCli([string[]]$Arguments) {
    $oc = Join-Path $env:USERPROFILE '.local\bin\opencode.exe'
    if (-not (Test-Path -LiteralPath $oc)) { throw "opencode.exe not found at $oc (Plodder runs stack/cli.ts on the Bun inside it)" }
    # The CLI writes UTF-8; read it as UTF-8, not the console's code page, so non-ASCII names come through.
    $keep = $env:BUN_BE_BUN; $env:BUN_BE_BUN = '1'; $enc = [Console]::OutputEncoding; [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
    try { $out = @(& $oc (Join-Path (Get-PlodderRoot) 'stack\cli.ts') @Arguments 2>&1 | ForEach-Object { "$_" }) } finally { $env:BUN_BE_BUN = $keep; [Console]::OutputEncoding = $enc }
    if ($LASTEXITCODE -ne 0) { throw ($(if ($out.Count) { $out -join "`n" } else { "stack/cli.ts failed ($LASTEXITCODE)" })) }
    return $out
}
# Strata's CLI: the desktop app's (it is what `strata update --app` updates); the newest %LOCALAPPDATA%\Strata\terminal
# folder only without one: that folder is not updated with the app (0.1.76 under app 0.2.35, plan
# 2026-12-20-strata-standard-setup) and its CLI writes the old run configs.
function Get-StrataCmd([string]$appDir = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Strata' -ErrorAction SilentlyContinue).InstallLocation,
                       [string]$root = (Join-Path $env:LOCALAPPDATA 'Strata\terminal')) {
    if ($appDir) { $app = Join-Path $appDir.Trim('"') 'control\bin\strata.cmd'; if (Test-Path $app) { return $app } }
    $dir = Get-ChildItem $root -Directory -ErrorAction SilentlyContinue |
        Sort-Object { try { [version]$_.Name } catch { [version]'0.0' } } -Descending | Select-Object -First 1
    if (-not $dir) { throw "Strata is not installed (no $root)" }
    return (Join-Path $dir.FullName 'bin\strata.cmd')
}
