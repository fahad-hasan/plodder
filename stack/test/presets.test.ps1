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

# 3b. NemoChonk: its own family, engine settings and effort; Strata's own download; none of the Qwen tunings.
$a = ArgsOf 'nemochonk-compact'
foreach ($w in '--family nemochonk', '--model Compact', '--context 256k', '--vision off', '--drafting mtp', '--effort low', '--port 8890',
               '--set vram-reserve-mib=2048', '--set NCX_CPU_EXPERTS=6', '--set NCX_CPU_ADMIT=2', '--set NCX_KV_TYPE=q8', '--set STRATA_RAM_KEEP_GIB=6.3', '--set NCX_RAM_KEEP_GIB=6',
               '--set NCX_TMAX=256', '--set NCX_SCRATCH_MAX=16', '--set spec=1', '--set NCX_SPEC_MTP=1', '--set NCX_SPEC_SAMPLED=1') {
    Check "nemochonk: $w" ([bool]($a -match [regex]::Escape($w))) $true
}
foreach ($w in '--model-path', 'HEADROOM', 'PLE_AUTO') { Check "nemochonk: no $w" ([bool]($a -match [regex]::Escape($w))) $false }

# 4. -Plan only shows it.
Check 'plan: --plan passed' ([bool]((ArgsOf 'tcap-q6-k' -Plan) -match '--plan')) $true

# 5. Any other model (setup.ps1): Strata chooses the rest; none of this PC's tunings.
& powershell -NoProfile -ExecutionPolicy Bypass -File $script -Preset 'my q4' -Family fam -Model Q4 -ModelPath 'E:\M x\a.gguf' -Port 8080 -Strata $fake | Out-Null
$a = (Get-Content $log -Raw).Trim()
foreach ($w in '--family fam', '--model Q4', '--custom-label "my q4"', '--save-preset "my q4"', '--port 8080', '--access local', '--model-path "E:\M x\a.gguf"') {
    Check "other: $w" ([bool]($a -match [regex]::Escape($w))) $true
}
foreach ($w in 'vram-reserve', 'HEADROOM', '--drafting', '--context', '--data-dir') { Check "other: no $w" ([bool]($a -match [regex]::Escape($w))) $false }
& powershell -NoProfile -ExecutionPolicy Bypass -File $script -Preset 'official' -Model Q4 -Strata $fake | Out-Null
$a = (Get-Content $log -Raw).Trim()
Check 'official: no --model-path' ([bool]($a -match '--model-path')) $false
Check 'official: saved' ([bool]($a -match '--save-preset official')) $true
$ErrorActionPreference = 'Continue'
$out = & powershell -NoProfile -ExecutionPolicy Bypass -File $script -Preset 'nope' -Strata $fake 2>&1 | Out-String
$ErrorActionPreference = 'Stop'
Check 'unknown without -Model: refused' ($LASTEXITCODE -ne 0 -and $out -match 'give -Model') $true

Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
if ($fails) { "$fails FAILED"; exit 1 } else { 'ALL OK'; exit 0 }
