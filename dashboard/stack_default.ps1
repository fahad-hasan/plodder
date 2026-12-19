# Sets stack.json's defaultModel (the live coder) to a model the file lists, keeping the rest of the file byte for
# byte: a regex edit, not ConvertTo-Json, which would reflow the whole file. A copy is kept first. UTF-8 without BOM
# (the dashboard parses the file with plain JSON.parse). Plan 2026-12-19-plodder-model-controls.
function Set-DefaultModel([string]$Path, [string]$Id) {
    if ($Id -notmatch '^[\w.-]+$') { throw "bad model id '$Id'" }
    $raw = [IO.File]::ReadAllText($Path)
    $cfg = $raw | ConvertFrom-Json
    if (-not ($cfg.models | Where-Object { $_.id -eq $Id })) { throw "no model $Id in $Path" }
    if ($cfg.defaultModel -eq $Id) { return 'unchanged' }
    $re = [regex]'("defaultModel"\s*:\s*")[^"]*(")'
    if (-not $re.IsMatch($raw)) { throw "no defaultModel in $Path" }
    $new = $re.Replace($raw, ('${1}' + $Id + '${2}'), 1)
    if (($new | ConvertFrom-Json).defaultModel -ne $Id) { throw 'the edit did not take' }
    Copy-Item $Path ("{0}.bak-plodder-{1:yyyyMMdd-HHmmss}" -f $Path, (Get-Date))
    # git is the long undo; the five newest copies are the quick one.
    Get-ChildItem (Split-Path $Path) -Filter ((Split-Path $Path -Leaf) + '.bak-plodder-*') | Sort-Object Name -Descending | Select-Object -Skip 5 | Remove-Item -Force
    [IO.File]::WriteAllText($Path, $new, (New-Object Text.UTF8Encoding $false))
    return 'changed'
}
# Makes $Id the default, then runs $Start (it returns the start's exit code). A start that fails puts the old default
# back, so the file never names a model that is not running because of a refused start (final review M3).
function Invoke-AsDefault([string]$Path, [string]$Id, [scriptblock]$Start) {
    $prev = ([IO.File]::ReadAllText($Path) | ConvertFrom-Json).defaultModel
    $r = Set-DefaultModel $Path $Id
    $code = & $Start
    if ($code -ne 0 -and $r -eq 'changed' -and $prev) { [void](Set-DefaultModel $Path $prev) }
    return $code
}
