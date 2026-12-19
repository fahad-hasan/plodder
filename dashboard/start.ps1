# Starts the Plodder dashboard (task HarnessDashboard, at logon). Logs to data\logs\dashboard.log.
. (Join-Path $PSScriptRoot '..\stack\Paths.ps1')
$env:PLODDER_DATA = Get-PlodderData
$logs = Join-Path $env:PLODDER_DATA 'logs'; New-Item -ItemType Directory $logs -Force | Out-Null
& (Join-Path $env:USERPROFILE '.local\bin\bun.cmd') run "$PSScriptRoot\server.ts" *>> (Join-Path $logs 'dashboard.log')
