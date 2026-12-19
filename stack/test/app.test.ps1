# Run on the PC: powershell -File stack\test\app.test.ps1
# Plodder.exe built into a scratch folder: how it finds the repo, and what it says when it cannot (final review M9,
# plan 2026-12-20-takeover-minors-plan). Run over SSH: no desktop, so the exe writes its reason to stderr.
$ErrorActionPreference = 'Stop'
$fails = 0
function Check($name, $got, $want) { if ("$got" -eq "$want") { "OK   $name" } else { "FAIL $name : got '$got' want '$want'"; $script:fails++ } }
$tmp = Join-Path $env:TEMP ("apptest-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
$bin = Join-Path $tmp 'elsewhere\bin'; New-Item -ItemType Directory $bin | Out-Null
$exe = Join-Path $bin 'Plodder.exe'
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$out = & $csc /nologo /target:winexe "/out:$exe" (Join-Path $PSScriptRoot '..\Plodder.cs') 2>&1
Check 'builds' $LASTEXITCODE 0
function RunExe { $keep = $env:PLODDER_ROOT; $env:PLODDER_ROOT = $null; $ErrorActionPreference = 'Continue'
    try { $p = Start-Process $exe -ArgumentList '-SelfTest' -NoNewWindow -PassThru -RedirectStandardError (Join-Path $tmp 'err.txt'); [void]$p.Handle   # without the handle, ExitCode stays empty
          if (-not $p.WaitForExit(30000)) { $p.Kill(); return 'hung' }; return $p.ExitCode } finally { $env:PLODDER_ROOT = $keep } }

# 1. No repo above it, no root.txt: exit 2 and the reason.
$code = RunExe
Check 'no repo: exit 2' $code 2
Check 'no repo: says what it looked for' ([bool]((Get-Content (Join-Path $tmp 'err.txt') -Raw) -match 'stack\\plodder\.ps1')) $true

# 2. root.txt beside the exe (install.ps1 writes it) names the repo, wherever the data folder is.
$root = Join-Path $tmp 'repo'; New-Item -ItemType Directory (Join-Path $root 'stack') | Out-Null
$marker = Join-Path $tmp 'ran.txt'
Set-Content (Join-Path $root 'stack\plodder.ps1') "param([switch]`$SelfTest); Set-Content '$marker' `"ran `$SelfTest`""
Set-Content (Join-Path $bin 'root.txt') $root
$code = RunExe
Check 'root.txt: runs the repo''s plodder.ps1 with the arguments' "$code $((Get-Content $marker -ErrorAction SilentlyContinue) -join '')" '0 ran True'

Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
if ($fails) { "$fails FAILED"; exit 1 } else { 'ALL OK'; exit 0 }
