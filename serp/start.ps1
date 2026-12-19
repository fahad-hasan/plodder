# Starts the local search service (task HarnessSerp, at logon). Brave Search API; key BRAVE_API_KEY in data\.env
# (user-only). Logs to data\logs\serp.log.
. (Join-Path $PSScriptRoot '..\stack\Paths.ps1')
$env:PLODDER_DATA = Get-PlodderData
$logs = Join-Path $env:PLODDER_DATA 'logs'; New-Item -ItemType Directory $logs -Force | Out-Null
Set-Location $PSScriptRoot
& node "$PSScriptRoot\server.cjs" *>> (Join-Path $logs 'serp.log')
