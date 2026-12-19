# Starts the local search service (task HarnessSerp, at logon). Brave Search API; key BRAVE_API_KEY in D:\Code\_harness\.env (user-only).
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here
& node "$here\server.cjs" *>> "$here\serp.log"
