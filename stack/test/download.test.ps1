# Run on the PC: powershell -File stack\test\download.test.ps1
# download_model.ps1 without its scheduled task: the missing-hf.exe refusal and the MODEL.md a download leaves.
# Final review M7 and M8 (plan 2026-12-20-takeover-minors-plan).
$ErrorActionPreference = 'Stop'
$Script = Join-Path $PSScriptRoot '..\download_model.ps1'
$fails = 0
function Check($name, $got, $want) { if ("$got" -eq "$want") { "OK   $name" } else { "FAIL $name : got '$got' want '$want'"; $script:fails++ } }
$tmp = Join-Path $env:TEMP ("dltest-" + [guid]::NewGuid().ToString('N').Substring(0, 8)); New-Item -ItemType Directory $tmp | Out-Null

# 1. No hf.exe: a plain refusal before any task is made.
$keep = $env:USERPROFILE; $env:USERPROFILE = $tmp; $ErrorActionPreference = 'Continue'
try { $out = @(powershell -NoProfile -ExecutionPolicy Bypass -File $Script -Repo 'someone/Some-GGUF' -Variant Q4_K_M -ModelsDir $tmp 2>&1 | ForEach-Object { "$_" }) } finally { $env:USERPROFILE = $keep; $ErrorActionPreference = 'Stop' }
Check 'no hf.exe: said plainly' ([bool](($out -join "`n") -match 'hf\.exe not found')) $true
Check 'no hf.exe: says how to get it' ([bool](($out -join "`n") -match 'uv tool install huggingface_hub')) $true
Check 'no hf.exe: no request written for the task' ([bool](($out -join "`n") -match 'Download started')) $false

# 2. A finished download leaves a MODEL.md saying where it came from; an existing one is kept.
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $Script), [ref]$null, [ref]$null)
$fn = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Write-DownloadNote' }, $false) | Select-Object -First 1
Check 'note: the function exists' ([bool]$fn) $true
if ($fn) {
    . ([scriptblock]::Create($fn.Extent.Text))
    $d = Join-Path $tmp 'Some-GGUF'; New-Item -ItemType Directory $d | Out-Null
    Write-DownloadNote $d 'someone/Some-GGUF' 'Q4_K_M'
    $md = Get-Content (Join-Path $d 'MODEL.md') -Raw
    Check 'note: names the source' ([bool]($md -match [regex]::Escape('https://huggingface.co/someone/Some-GGUF'))) $true
    Check 'note: names what was taken' ([bool]($md -match 'Q4_K_M')) $true
    Check 'note: points at the README' ([bool]($md -match 'Add a model')) $true
    Set-Content (Join-Path $d 'MODEL.md') 'mine'
    Write-DownloadNote $d 'someone/Some-GGUF' 'Q4_K_M'
    Check 'note: an existing MODEL.md kept' ((Get-Content (Join-Path $d 'MODEL.md')) -join '') 'mine'
}
Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
if ($fails) { "$fails FAILED"; exit 1 } else { 'ALL OK'; exit 0 }
