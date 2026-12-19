# reset-sample.ps1 <name>: fresh copy of a sample project into data\work\<name>
param([Parameter(Mandatory)][string]$Name)
. (Join-Path $PSScriptRoot '..\stack\Paths.ps1')
$src = Join-Path $PSScriptRoot $Name
$dst = Join-Path (Get-PlodderData) "work\$Name"
if (-not (Test-Path $src)) { throw "no sample named $Name" }
if (Test-Path $dst) { Remove-Item -Recurse -Force $dst }
Copy-Item -Recurse $src $dst
Write-Host "fresh copy at $dst"
