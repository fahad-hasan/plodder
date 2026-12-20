# Run on the PC: powershell -File stack\test\presets.test.ps1
# stack\presets.ps1: how each model's Strata preset is set up (plan 2026-12-20-strata-standard-setup). Runs it against
# a fake strata.cmd that records its arguments: touches no live preset.
$ErrorActionPreference = 'Stop'
$fails = 0
function Check($name, $got, $want) { if ("$got" -eq "$want") { "OK   $name" } else { "FAIL $name : got '$got' want '$want'"; $script:fails++ } }
$script = Join-Path $PSScriptRoot '..\presets.ps1'
$tmp = Join-Path $env:TEMP ("presettest-" + [guid]::NewGuid().ToString('N').Substring(0, 8)); New-Item -ItemType Directory $tmp | Out-Null
$fake = Join-Path $tmp 'strata.cmd'; $log = Join-Path $tmp 'args.txt'
Set-Content $fake "@echo %* > `"$log`"" -Encoding ASCII
function ArgsOf([string]$preset, [switch]$Plan) {
    if ($Plan) { & powershell -NoProfile -ExecutionPolicy Bypass -File $script -Preset $preset -Plan -Strata $fake | Out-Null }
    else { & powershell -NoProfile -ExecutionPolicy Bypass -File $script -Preset $preset -Strata $fake | Out-Null }
    (Get-Content $log -Raw).Trim()
}

# 1. Every model in stack.json has its preset here (strataBase is launch-<preset>).
. (Join-Path $PSScriptRoot '..\Paths.ps1')
foreach ($m in (Get-Content (Join-Path (Get-PlodderRoot) 'stack.json') -Raw | ConvertFrom-Json).models) {
    $p = [string]$m.strataBase -replace '^launch-', ''
    $a = ArgsOf $p
    Check "$($m.id): set up as $p" ([bool]($a -match "--save-preset $p(\s|$)")) $true
}

# 2. The Q6: Strata's drafting, this PC's tunings through --set, saved under its name; nothing drafting-specific.
$a = ArgsOf 'tcap-q6-k'
foreach ($w in '--drafting dflash2', '--effort xhigh', '--set vram-reserve-mib=1536', '--set STRATA_RESIDENT_HEADROOM_GIB=4',
               '--set STRATA_PLE_AUTO_RAM=0', '--model UD-Q6_K_XL', '--context 256k', '--vision on', '--port 8890') {
    Check "q6: $w" ([bool]($a -match [regex]::Escape($w))) $true
}
foreach ($w in '--spec', '--draft-conf', '--plan') { Check "q6: no $w" ([bool]($a -match [regex]::Escape($w))) $false }

# 3. The IQ3: its own reserve and effort.
$a = ArgsOf 'tcap-iq3-xxs'
foreach ($w in '--set vram-reserve-mib=1280', '--effort high', '--model GSQ-RCO-IQ3_XXS') { Check "iq3: $w" ([bool]($a -match [regex]::Escape($w))) $true }

# 4. -Plan only shows it.
Check 'plan: --plan passed' ([bool]((ArgsOf 'tcap-q6-k' -Plan) -match '--plan')) $true

Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
if ($fails) { "$fails FAILED"; exit 1 } else { 'ALL OK'; exit 0 }
