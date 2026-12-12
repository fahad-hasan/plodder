# Starts the harness dashboard (task HarnessDashboard, at logon). Logs next to this file.
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
& "C:\Users\USER\.local\bin\bun.cmd" run "$here\server.ts" *>> "$here\dashboard.log"
