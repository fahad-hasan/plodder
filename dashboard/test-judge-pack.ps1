# Test for judge_pack.ps1 (plan 2026-12-16-judge-pack-size, options 1 and 2). Usage: test-pack.ps1 <judge_pack.ps1>
param([string]$Pack)
$fails = 0
function Check([string]$name, [bool]$ok) { if ($ok) { "PASS  $name" } else { "FAIL  $name"; $script:fails++ } }
$p = Join-Path $env:TEMP ("packtest-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory "$p\src", "$p\copy", "$p\assets" | Out-Null
$code = "export function train(t) {`n  return t + 1;`n}`n"
[IO.File]::WriteAllText("$p\src\a.js", $code)
[IO.File]::WriteAllText("$p\copy\a.js", $code)
[IO.File]::WriteAllBytes("$p\src\._a.js", [byte[]](0, 5, 22, 7, 0, 2, 77, 97, 99))
[IO.File]::WriteAllText("$p\src\blob.json", "{`"a`":1}" + [char]0 + "rest")
[IO.File]::WriteAllText("$p\assets\data.mjs", "export const DATA = [" + ((1..400 | % { $_ }) -join ",") + "];`nexport const N = 1;`n")
$out = "$p\pack.txt"
& $Pack -Project $p -Out $out | Out-Null
$t = Get-Content $out -Raw
Check "normal file packed with its code" ($t.Contains("----- FILE: copy/a.js -----") -and $t.Contains("return t + 1;"))
Check "macOS ._ file not packed" (-not $t.Contains("FILE: src/._a.js"))
Check "binary (NUL) file not packed" (-not $t.Contains("FILE: src/blob.json"))
# Files are packed in path order, so copy/a.js comes first and src/a.js points at it.
Check "exact copy packed once, named as a copy" ($t.Contains("----- FILE: src/a.js (same as copy/a.js) -----") -and ([regex]::Matches($t, "return t \+ 1;").Count -eq 1))
Check "data file not packed" (-not $t.Contains("FILE: assets/data.mjs -----") -and -not $t.Contains("export const DATA"))
Check "data file listed by name" ($t -match "NOT INCLUDED \(data[^\n]*assets\\data\.mjs")
Check "binary file listed by name" ($t -match "NOT INCLUDED \(binary[^\n]*src\\blob\.json")
Remove-Item $p -Recurse -Force
if ($fails) { "$fails check(s) failed"; exit 1 } else { "all checks passed" }
