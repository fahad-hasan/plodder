# Run on the PC: powershell -File stack\test\models.test.ps1
# models.ps1 on a fake tree shaped like D:\LLM Models (Plan, Apply, Undo). Plan 2026-12-19-plodder-takeover-plan, Task 10.
$ErrorActionPreference = 'Stop'
$Script = Join-Path $PSScriptRoot '..\models.ps1'
$fails = 0
function Check($name, $got, $want) { if ("$got" -eq "$want") { "OK   $name" } else { "FAIL $name : got '$got' want '$want'"; $script:fails++ } }
$tmp = Join-Path $env:TEMP ("models-test-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
$src = Join-Path $tmp 'LLM Models'; $dst = Join-Path $tmp 'Models'; $rec = Join-Path $tmp 'data\models-moves.json'
function Make([string]$rel, [int]$mb = 2) {
    $p = Join-Path $src $rel; New-Item -ItemType Directory -Force (Split-Path $p) | Out-Null
    $f = [IO.File]::Create($p); $f.SetLength($mb * 1MB); $f.Close(); $p
}
function Link([string]$rel, [string]$target) { $p = Join-Path $src $rel; New-Item -ItemType Directory -Force (Split-Path $p) | Out-Null; New-Item -ItemType HardLink -Path $p -Target (Join-Path $src $target) | Out-Null }
$q6 = 'tcap-data\models\qwen4-35b-a3b'
Make "$q6\ThinkingCap-Qwen4-35B-A3B-Q6_K-00001-of-00002.gguf" | Out-Null
Link "$q6\Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf" "$q6\ThinkingCap-Qwen4-35B-A3B-Q6_K-00001-of-00002.gguf"
Make "$q6\prepared\UD-Q6_K_XL\trunk40-UD-Q6_K_XL.gguf" | Out-Null
Make 'models\ThinkingCap-Qwen4-35B-A3B-RCO-GGUF\ThinkingCap-Qwen4-35B-A3B-RCO-IQ3_XXS-00001-of-00002.gguf' | Out-Null
Link 'models\ThinkingCap-Qwen4-35B-A3B-RCO-GGUF\strata-names\Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf' 'models\ThinkingCap-Qwen4-35B-A3B-RCO-GGUF\ThinkingCap-Qwen4-35B-A3B-RCO-IQ3_XXS-00001-of-00002.gguf'
Make 'models\Qwen4-35B-A3B-GGUF\engram\Qwen4-35B-A3B-engram-Q8_0.gguf_file' | Out-Null
Make 'tcap-data\dflash2\qwen4-35b-a3b-dflash2.q4_0-selq4.pack' | Out-Null
Make 'dflash2\qwen4-35b-a3b-dflash2.q4_0-selq4.pack' | Out-Null
Make 'hub\models--x\model.safetensors' | Out-Null
$compat = Join-Path $src 'tcap-data\packs\p\compat-bf16.json'; New-Item -ItemType Directory -Force (Split-Path $compat) | Out-Null
$srcJ = $src.Replace('\', '\\'); $dstJ = $dst.Replace('\', '\\')
[IO.File]::WriteAllText($compat, "{`"trunk`": `"$srcJ\\$($q6.Replace('\', '\\'))\\prepared\\UD-Q6_K_XL\\trunk40-UD-Q6_K_XL.gguf`"}")
# Stored files outside the tree: JSON with \\, one with a BOM and plain \, one with /, one that names nothing.
$out = Join-Path $tmp 'outside'; New-Item -ItemType Directory $out | Out-Null
$s1 = Join-Path $out 'install.json'
[IO.File]::WriteAllText($s1, "{`"own_gguf_dir`": `"$srcJ\\$($q6.Replace('\', '\\'))`", `"data_dir`": `"$srcJ\\tcap-data`", `"args`": [`"--model`", `"$srcJ\\models\\ThinkingCap-Qwen4-35B-A3B-RCO-GGUF\\strata-names\\Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf`"], `"cmd`": `"run \`"$srcJ\\tcap-data\\x\\\`"`", `"root`": `"$srcJ`"}")
$s2 = Join-Path $out 'settings.txt'; [IO.File]::WriteAllText($s2, "data_dir=$src\tcap-data`r`nold=$src\dflash2\qwen4-35b-a3b-dflash2.q4_0-selq4.pack`r`n", (New-Object Text.UTF8Encoding $true))
$s3 = Join-Path $out 'slash.json'; [IO.File]::WriteAllText($s3, "{`"dir`": `"$($src.Replace('\', '/'))/hub`"}")
$s4 = Join-Path $out 'other.json'; [IO.File]::WriteAllText($s4, '{"a": 1}')
# Final review M6: one string holding two old paths; a sibling folder whose name starts like the old one.
$s5 = Join-Path $out 'two.json'; [IO.File]::WriteAllText($s5, "{`"two`": `"$srcJ\\hub;$srcJ\\dflash2`", `"sib`": `"${srcJ}2\\x`"}")
$before = @{}; foreach ($f in $s1, $s2, $s3, $s4, $s5, $compat) { $before[$f] = [IO.File]::ReadAllBytes($f) }
function Run([string]$mode) { $ErrorActionPreference = 'Continue'; @(powershell -NoProfile -ExecutionPolicy Bypass -Command "& '$Script' -$mode -Source '$src' -Target '$dst' -Record '$rec' -StoredFiles '$s1','$s2','$s3','$s4','$s5' -EngineProcess 'plodder-test-engine*'" 2>&1 | ForEach-Object { "$_" }) }

# 1. Plan: a row per file, second names marked, nothing changed.
$plan = Run 'Plan'
Check 'plan: Q6 part 1 row' ([bool]($plan -match 'Qwen4_ThinkingCap_Q6_K\\ThinkingCap-Qwen4-35B-A3B-Q6_K-00001-of-00002\.gguf')) $true
Check 'plan: the UD name is a second name' ([bool]($plan -match 'strata-names\\Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002\.gguf.*\(second name\)')) $true
Check 'plan: unknown dflash2 copy to _unused' ([bool]($plan -match '_unused\\dflash2\\')) $true
Check 'plan: lists the stored files to rewrite' ([bool](($plan -match 'install\.json') -and -not ($plan -match 'other\.json'))) $true
Check 'plan: nothing moved' (Test-Path $dst) $false

# Final review M7: a MODEL.md a person wrote before the move is left alone by Apply and Undo.
$mine = Join-Path $dst 'PersonModel\MODEL.md'; New-Item -ItemType Directory -Force (Split-Path $mine) | Out-Null; Set-Content $mine 'mine'
# 2. Apply: files in their new places, hard links kept, paths rewritten, MODEL.md written, source empty.
$ap = Run 'Apply'
Check 'apply: a person''s MODEL.md kept' ((Get-Content $mine) -join '') 'mine'
$t5 = Get-Content $s5 -Raw | ConvertFrom-Json
Check 'apply: both paths in one string rewritten' $t5.two "$dst\_cache\hub;$dst\_unused\dflash2"
Check 'apply: a sibling folder left alone' $t5.sib "${src}2\x"
$q6md = Join-Path $dst 'Qwen4_ThinkingCap_Q6_K\MODEL.md'; Add-Content $q6md 'my note'
Check 'apply: says done' ([bool]($ap -match '^done: ')) $true
Check 'apply: Q6 file' (Test-Path (Join-Path $dst 'Qwen4_ThinkingCap_Q6_K\ThinkingCap-Qwen4-35B-A3B-Q6_K-00001-of-00002.gguf')) $true
Check 'apply: Q6 strata name' (Test-Path (Join-Path $dst 'Qwen4_ThinkingCap_Q6_K\strata-names\Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf')) $true
$fi = fsutil hardlink list (Join-Path $dst 'Qwen4_ThinkingCap_Q6_K\ThinkingCap-Qwen4-35B-A3B-Q6_K-00001-of-00002.gguf')
Check 'apply: Q6 names still one file' (@($fi).Count) 2
Check 'apply: IQ3 strata-names folder' (Test-Path (Join-Path $dst 'Qwen4_ThinkingCap_IQ3_XXS\strata-names\Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf')) $true
Check 'apply: engram' (Test-Path (Join-Path $dst 'Qwen4_Engram_Q8_0\Qwen4-35B-A3B-engram-Q8_0.gguf_file')) $true
Check 'apply: data folder as _strata' (Test-Path (Join-Path $dst '_strata\models\qwen4-35b-a3b\prepared\UD-Q6_K_XL\trunk40-UD-Q6_K_XL.gguf')) $true
Check 'apply: hub in _cache' (Test-Path (Join-Path $dst '_cache\hub\models--x\model.safetensors')) $true
Check 'apply: root dflash2 copy in _unused' (Test-Path (Join-Path $dst '_unused\dflash2\qwen4-35b-a3b-dflash2.q4_0-selq4.pack')) $true
Check 'apply: source left empty' (@(Get-ChildItem -Force $src).Count) 0
Check 'apply: MODEL.md in each model folder' (@('Qwen4_ThinkingCap_Q6_K', 'Qwen4_ThinkingCap_IQ3_XXS', 'Qwen4_Engram_Q8_0', '_strata' | Where-Object { Test-Path (Join-Path $dst "$_\MODEL.md") }).Count) 4
$j = Get-Content $s1 -Raw | ConvertFrom-Json
Check 'rewrite: own_gguf_dir (the alias)' $j.own_gguf_dir (Join-Path $dst 'Qwen4_ThinkingCap_Q6_K\strata-names')
Check 'rewrite: data_dir' $j.data_dir (Join-Path $dst '_strata')
Check 'rewrite: args path' $j.args[1] (Join-Path $dst 'Qwen4_ThinkingCap_IQ3_XXS\strata-names\Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf')
Check 'rewrite: path before an escaped quote' $j.cmd "run `"$dst\_strata\x\`""
Check 'rewrite: the old root itself' $j.root $dst
$t2 = [IO.File]::ReadAllBytes($s2)
Check 'rewrite: BOM kept' ($t2[0] -eq 0xEF -and $t2[1] -eq 0xBB) $true
Check 'rewrite: plain backslashes' ([IO.File]::ReadAllText($s2)) "data_dir=$dst\_strata`r`nold=$dst\_unused\dflash2\qwen4-35b-a3b-dflash2.q4_0-selq4.pack`r`n"
Check 'rewrite: forward slashes' ((Get-Content $s3 -Raw | ConvertFrom-Json).dir) "$($dst.Replace('\', '/'))/_cache/hub"
Check 'rewrite: a file naming nothing untouched' ([IO.File]::ReadAllText($s4)) '{"a": 1}'
Check 'rewrite: compat-bf16.json in the moved tree' ((Get-Content (Join-Path $dst '_strata\packs\p\compat-bf16.json') -Raw | ConvertFrom-Json).trunk) (Join-Path $dst '_strata\models\qwen4-35b-a3b\prepared\UD-Q6_K_XL\trunk40-UD-Q6_K_XL.gguf')
Check 'apply: a second apply refuses' ([bool]((Run 'Apply') -match 'already exists')) $true

# Final review M5: Undo refuses while the engine runs (a stand-in process with the name the test passes).
$fake = Join-Path $tmp 'plodder-test-engine.exe'; Copy-Item "$env:WINDIR\System32\ping.exe" $fake
$fp = Start-Process $fake -ArgumentList '-n', '60', '127.0.0.1' -WindowStyle Hidden -PassThru
Start-Sleep -Milliseconds 500
$refused = Run 'Undo'
Stop-Process -Id $fp.Id -Force; $fp.WaitForExit()
Check 'undo: refused while the engine runs' ([bool]($refused -match 'Stop the model first')) $true
Check 'undo: the refusal moved nothing' (Test-Path (Join-Path $dst 'Qwen4_ThinkingCap_Q6_K')) $true
# Final review I5: a stored file changed after the move (Strata rewrites its launch files, the operator edits stack.json)
# keeps that change on Undo; only its paths go back.
$jj = Get-Content $s1 -Raw | ConvertFrom-Json; $jj | Add-Member later 'kept' -Force
$jj | Add-Member newpath "$dst\Qwen4_Engram_Q8_0\Qwen4-35B-A3B-engram-Q8_0.gguf_file" -Force
$jj | Add-Member other "$dst\Qwen4_ThinkingCap_Q6_K" -Force
[IO.File]::WriteAllText($s1, ($jj | ConvertTo-Json -Depth 5))
# 3. Undo: every file back, every unchanged stored file byte-identical, no MODEL.md left behind.
$un = Run 'Undo'
Check 'undo: a person''s MODEL.md kept' ((Get-Content $mine) -join '') 'mine'
Check 'undo: an edited MODEL.md kept' ([bool]((Test-Path $q6md) -and ((Get-Content $q6md -Raw) -match 'my note'))) $true
$u1 = Get-Content $s1 -Raw | ConvertFrom-Json
Check 'undo, changed file: the later edit kept' $u1.later 'kept'
Check 'undo, changed file: own_gguf_dir back' $u1.own_gguf_dir (Join-Path $src $q6)
Check 'undo, changed file: data_dir back' $u1.data_dir (Join-Path $src 'tcap-data')
Check 'undo, changed file: args path back' $u1.args[1] (Join-Path $src 'models\ThinkingCap-Qwen4-35B-A3B-RCO-GGUF\strata-names\Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf')
Check 'undo, changed file: escaped quote kept' $u1.cmd "run `"$src\tcap-data\x\`""
Check 'undo, changed file: the root back' $u1.root $src
Check 'undo, changed file: a path written after the move goes back by the rules' $u1.newpath (Join-Path $src 'models\Qwen4-35B-A3B-GGUF\engram\Qwen4-35B-A3B-engram-Q8_0.gguf_file')
Check 'undo, changed file: a path no rule covers is left alone' $u1.other "$dst\Qwen4_ThinkingCap_Q6_K"
Check 'undo, changed file: said so' ([bool]($un -match 'changed since the move')) $true
$before.Remove($s1)
Check 'undo: says undone' ([bool]($un -match '^undone$')) $true
Check 'undo: Q6 back' (Test-Path (Join-Path $src "$q6\ThinkingCap-Qwen4-35B-A3B-Q6_K-00001-of-00002.gguf")) $true
Check 'undo: UD name back' (Test-Path (Join-Path $src "$q6\Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf")) $true
Check 'undo: IQ3 strata-names back' (Test-Path (Join-Path $src 'models\ThinkingCap-Qwen4-35B-A3B-RCO-GGUF\strata-names\Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf')) $true
Check 'undo: root dflash2 back' (Test-Path (Join-Path $src 'dflash2\qwen4-35b-a3b-dflash2.q4_0-selq4.pack')) $true
Check 'undo: no MODEL.md in the old tree' (@(Get-ChildItem -Recurse -Force $src -Filter MODEL.md).Count) 0
Check 'undo: no files left in the new tree but the two kept MODEL.md' ((@(Get-ChildItem -Recurse -Force -File $dst | ForEach-Object { $_.FullName }) | Sort-Object) -join ',') ((@($mine, $q6md) | Sort-Object) -join ',')
foreach ($f in $before.Keys) { Check "undo: $(Split-Path $f -Leaf) byte-identical" ([Convert]::ToBase64String([IO.File]::ReadAllBytes($f))) ([Convert]::ToBase64String($before[$f])) }
Check 'undo: record set aside' (Test-Path $rec) $false

Remove-Item -Recurse -Force $tmp
if ($fails) { "$fails FAILED"; exit 1 } else { 'ALL OK' }
