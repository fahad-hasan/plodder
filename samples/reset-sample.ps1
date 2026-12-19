# reset-sample.ps1 <name>: fresh copy of a sample project into D:\Code\_harness\work\<name>
param([Parameter(Mandatory)][string]$Name)
$src = Join-Path $PSScriptRoot $Name
$dst = Join-Path (Split-Path $PSScriptRoot) "work\$Name"
if (-not (Test-Path $src)) { throw "no sample named $Name" }
if (Test-Path $dst) { Remove-Item -Recurse -Force $dst }
Copy-Item -Recurse $src $dst
Write-Host "fresh copy at $dst"
