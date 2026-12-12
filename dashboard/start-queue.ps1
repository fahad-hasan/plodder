# Starts the Plodder queue service (task PlodderQueue, at logon). Logs next to this file.
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
& "C:\Users\USER\.local\bin\bun.cmd" run "$here\queued.ts" *>> "$here\queue.log"
