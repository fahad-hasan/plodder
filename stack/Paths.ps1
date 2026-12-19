# Where Plodder's files are, for the PowerShell side (plan 2026-12-19-plodder-takeover-plan, Task 2); mirrors
# stack/paths.ts. Dot-source it: . (Join-Path $PSScriptRoot '..\stack\Paths.ps1')
function Get-PlodderRoot {
    for ($d = $PSScriptRoot; $d; $d = Split-Path $d -Parent) { if (Test-Path (Join-Path $d 'stack.json')) { return $d } }
    throw "stack.json not found above $PSScriptRoot"
}
function Get-PlodderStackRaw {
    try { return (Get-Content (Join-Path (Get-PlodderRoot) 'stack.json') -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return [pscustomobject]@{} }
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
    $keep = $env:BUN_BE_BUN; $env:BUN_BE_BUN = '1'
    try { $out = @(& $oc (Join-Path (Get-PlodderRoot) 'stack\cli.ts') @Arguments 2>&1 | ForEach-Object { "$_" }) } finally { $env:BUN_BE_BUN = $keep }
    if ($LASTEXITCODE -ne 0) { throw ($(if ($out.Count) { $out -join "`n" } else { "stack/cli.ts failed ($LASTEXITCODE)" })) }
    return $out
}
