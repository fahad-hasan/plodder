# judge_pack.ps1 test (plan 2026-12-14-judge-pack-and-log-times): a project's own source is packed; dot-folders (scratch
# and tool folders such as .tmp, .github) are not, and the pack names them so the judge knows they were left out.
#   powershell -NoProfile -File dashboard\test\judge_pack.test.ps1
$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot '..\judge_pack.ps1'
$p = Join-Path ([IO.Path]::GetTempPath()) ("judgepack-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
function Put($rel, $text) { $f = Join-Path $p $rel; New-Item -ItemType Directory -Force (Split-Path $f) | Out-Null; [IO.File]::WriteAllText($f, $text) }
Put 'src\a.js' 'export const OWN = 1;'
Put 'src\.hidden\b.js' 'NESTED-DOT'
Put '.tmp\dl\package\three.js' 'BIG-VENDOR'
Put '.github\workflows\ci.yml' 'GITHUB-CI'
Put 'node_modules\x\index.js' 'NODE-MODULE'
Put 'package.json' '{ "name": "t" }'
& $script -Project $p -Out (Join-Path $p 'out.txt') | Out-Null
$pack = Get-Content (Join-Path $p 'out.txt') -Raw
$fails = 0
function Check($what, $ok) { if ($ok) { "OK   $what" } else { "FAIL $what"; $script:fails++ } }
Check 'own source packed' ($pack -match 'FILE: src/a\.js' -and $pack -match 'OWN = 1')
Check '.tmp not packed' ($pack -notmatch 'BIG-VENDOR')
Check '.github not packed' ($pack -notmatch 'GITHUB-CI')
Check 'nested dot-folder not packed' ($pack -notmatch 'NESTED-DOT')
Check 'node_modules not packed' ($pack -notmatch 'NODE-MODULE')
Check 'pack names the dot-folders it left out' ($pack -match '(?m)^===== NOT INCLUDED \(dot-folders\): \.github, \.tmp, src/\.hidden =====\r?$')
Remove-Item $p -Recurse -Force
if ($fails) { "$fails failed"; exit 1 } else { 'all passed' }
