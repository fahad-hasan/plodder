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
$want = @('Plodder') + $rows + @('Restart model', 'Stop stack', 'Start everything', 'Open dashboard', 'Edit settings (stack.json)', 'Open README', 'Open logs', 'Speed check', 'Quit')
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
if ($fails) { "$fails FAILED"; exit 1 } else { 'ALL OK'; exit 0 }
