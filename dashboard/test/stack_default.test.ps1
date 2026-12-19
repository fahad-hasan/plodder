# Run on the PC: powershell -File dashboard\test\stack_default.test.ps1  (plan 2026-12-19-plodder-model-controls)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\stack_default.ps1')
$dir = Join-Path $env:TEMP ("stackdef-" + [guid]::NewGuid().ToString('N').Substring(0, 8)); New-Item -ItemType Directory $dir | Out-Null
$f = Join-Path $dir 'llm-stack.json'
$orig = "{`r`n  `"defaultModel`":  `"m-q6`",`r`n  `"models`": [ { `"id`": `"m-q5`", `"name`": `"Q5`" }, { `"id`": `"m-q6`", `"name`": `"Q6`", `"extra`": { `"deep`": [1, 2] } } ],`r`n  `"note`": `"keep me`"`r`n}`r`n"
[IO.File]::WriteAllText($f, $orig, (New-Object Text.UTF8Encoding $false))
$fails = 0
function Check($name, $got, $want) { if ("$got" -eq "$want") { "OK   $name" } else { "FAIL $name : got '$got' want '$want'"; $script:fails++ } }
Check 'switch to Q5' (Set-DefaultModel $f 'm-q5') 'changed'
$now = [IO.File]::ReadAllText($f)
Check 'only defaultModel changed' $now ($orig -replace '"defaultModel":  "m-q6"', '"defaultModel":  "m-q5"') 
Check 'no BOM' ([IO.File]::ReadAllBytes($f)[0]) 123
Check 'a copy was kept' (@(Get-ChildItem $dir -Filter 'llm-stack.json.bak-plodder-*').Count) 1
Check 'same model again: unchanged' (Set-DefaultModel $f 'm-q5') 'unchanged'
foreach ($bad in @('m-nope', '../x', '')) { try { Set-DefaultModel $f $bad | Out-Null; Check "refuses '$bad'" 'accepted' 'refused' } catch { Check "refuses '$bad'" 'refused' 'refused' } }
Check 'file intact after refusals' ([IO.File]::ReadAllText($f)) ($orig -replace '"defaultModel":  "m-q6"', '"defaultModel":  "m-q5"')
Remove-Item -Recurse -Force $dir
if ($fails) { "$fails FAILED"; exit 1 } else { 'ALL OK'; exit 0 }
