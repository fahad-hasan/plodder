# Starts the Plodder queue service (task PlodderQueue, at logon). Logs to data\logs\queue.log.
. (Join-Path $PSScriptRoot '..\stack\Paths.ps1')
$env:PLODDER_DATA = Get-PlodderData
$logs = Join-Path $env:PLODDER_DATA 'logs'; New-Item -ItemType Directory $logs -Force | Out-Null
& (Join-Path $env:USERPROFILE '.local\bin\bun.cmd') run "$PSScriptRoot\queued.ts" *>> (Join-Path $logs 'queue.log')
