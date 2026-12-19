# Task replay on the PC (plans/local-harness.md "Task replay benchmark"). Driven by bench/replay/replay.sh on the Mac.
#   replay.ps1 -Prepare                      build the base project (racer run 4 just before t8) once
#   replay.ps1 -Start -Label L -N n          copy the base to D:\Code\replay-t8-L-n, seed the run, start task HarnessReplay
#   replay.ps1 -State -Label L -N n          Running / Ready, and the run's outcome when finished
#   replay.ps1 -Collect -Label L -N n        quality checks (run 4's final test for the task, full suite) as one JSON line
#   replay.ps1 -Worker -Dir d -Log f         (the task itself) resume the seeded run with acceptance off
param([switch]$Prepare, [switch]$Start, [switch]$State, [switch]$Collect, [switch]$Worker, [string]$Label, [int]$N = 1, [string]$Dir, [string]$Log)
$ErrorActionPreference = 'Stop'
$Task = 't8'
$Run4 = 'D:\Code\racer\.harness\runs\2026-12-06T00-47-19'
$Snap = 'D:\Code\_utils\staging\racer-before-steerfix'     # src + tests as run 4 left them (taken before the steering fix)
$R = "D:\Code\_utils\replay\racer-$Task"
$Base = "$R\base"
$Ref = "$R\ref"
$Harness = 'D:\Code\_harness'
$bun = '$env:USERPROFILE\.local\bin\bun.cmd'
$ReplayTs = 'D:\Code\_utils\staging\orch-next\src\replay.ts'   # pure helper; the replay itself runs the deployed harness
$env:PATH = "$env:USERPROFILE\.local\bin;$env:PATH"
function Target([string]$l, [int]$n) { "D:\Code\replay-$Task-$l-$n" }

if ($Worker) {
    Add-Content $Log ("==== replay {0:yyyy-MM-dd HH:mm:ss} {1} ====" -f (Get-Date), $Dir)
    Set-Location $Harness
    cmd /c "`"$bun`" run orchestrator\src\cli.ts resume `"$Dir`" --no-acceptance >> `"$Log`" 2>&1"
    Add-Content $Log ("==== exit {0} at {1:HH:mm:ss} ====" -f $LASTEXITCODE, (Get-Date))
    exit 0
}

if ($Prepare) {
    if (Test-Path $Base) { throw "$Base exists already" }
    New-Item -ItemType Directory -Force $Base, $Ref, "$R\logs", "$R\out" | Out-Null
    Copy-Item "$Snap\src", "$Snap\tests" $Base -Recurse
    foreach ($f in 'package.json', 'package-lock.json', 'index.html', 'README.md') { Copy-Item "D:\Code\racer\$f" $Base }
    robocopy D:\Code\racer\node_modules "$Base\node_modules" /E /NFL /NDL /NJH /NJS /NP | Out-Null
    $files = & $bun run $ReplayTs files "$Run4\state.json" $Task | ConvertFrom-Json
    "done before ${Task}: $($files.done -join ', ')"
    $graph = (Get-Content "$Run4\state.json" -Raw | ConvertFrom-Json).graph.tasks | Where-Object { $_.id -eq $Task }
    foreach ($t in $graph.tests) { Copy-Item (Join-Path $Snap ($t -replace '/', '\')) $Ref }
    foreach ($f in $files.remove) { $p = Join-Path $Base ($f -replace '/', '\'); if (Test-Path $p) { Remove-Item $p; "removed $f" } }
    foreach ($f in $files.restore) {
        if ($f -ne 'src/main.ts') { throw "no saved copy of $f as the earlier task left it" }
        Copy-Item D:\Code\_utils\staging\t1-main.ts "$Base\src\main.ts"; "restored $f (t1's version, from its OpenCode session)"
    }
    Set-Location $Base
    cmd /c "npx vitest run 2>&1" | Select-String "Test Files|Tests |FAIL" | ForEach-Object { "base suite: " + $_.Line.Trim() }
    "reference test(s) kept hidden in ${Ref}: $((Get-ChildItem $Ref).Name -join ', ')"
    exit 0
}

if ($Start) {
    $d = Target $Label $N
    if (Test-Path $d) { throw "$d exists already" }
    if ((Get-ScheduledTask HarnessReplay -ErrorAction SilentlyContinue).State -eq 'Running') { throw "a replay is already running" }
    if ((Get-ScheduledTask LocalHarnessRun -ErrorAction SilentlyContinue).State -eq 'Running') { throw "a harness run is in progress" }
    robocopy $Base $d /E /NFL /NDL /NJH /NJS /NP | Out-Null
    $id = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH-mm-ss')
    New-Item -ItemType Directory -Force "$d\.harness\runs\$id" | Out-Null
    & $bun run $ReplayTs seed "$Run4\state.json" $Task $d "$d\.harness\runs\$id\state.json"
    $log = "$R\logs\$Label-$N.log"
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $act = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ('--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Worker -Dir "{1}" -Log "{2}"' -f $PSCommandPath, $d, $log) -WorkingDirectory $Harness
    $pr = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 4)
    Register-ScheduledTask -TaskName HarnessReplay -Action $act -Principal $pr -Settings $set -Force | Out-Null
    Start-ScheduledTask -TaskName HarnessReplay
    "started $d run $id"
    exit 0
}

if ($State) {
    $d = Target $Label $N
    $t = (Get-ScheduledTask HarnessReplay -ErrorAction SilentlyContinue).State
    $run = Get-ChildItem "$d\.harness\runs" -Directory -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -Last 1
    $o = if ($run) { (Get-Content "$($run.FullName)\state.json" -Raw | ConvertFrom-Json).outcome } else { '' }
    "$t|$($run.Name)|$o"
    exit 0
}

if ($Collect) {
    $d = Target $Label $N
    $out = "$R\out\$Label-$N"
    New-Item -ItemType Directory -Force $out | Out-Null
    Set-Location $d
    # Run 4's final, reviewed test for the task against the replayed code (hidden from the model during the replay).
    $refRes = @()
    foreach ($f in Get-ChildItem $Ref) {
        $name = "tests\zz-ref-" + $f.Name
        Copy-Item $f.FullName $name
        cmd /c "npx vitest run $($name -replace '\\', '/') --reporter=json --outputFile=`"$out\ref.json`" > NUL 2>&1"
        Remove-Item $name
        $j = Get-Content "$out\ref.json" -Raw | ConvertFrom-Json
        $refRes += @{ file = $f.Name; passed = $j.numPassedTests; failed = $j.numFailedTests; total = $j.numTotalTests }
    }
    cmd /c "npx vitest run --reporter=json --outputFile=`"$out\suite.json`" > NUL 2>&1"
    $s = Get-Content "$out\suite.json" -Raw | ConvertFrom-Json
    Copy-Item "$d\src\render\trackMesh.ts", "$d\tests\trackMesh.test.ts" $out -ErrorAction SilentlyContinue
    @{ ref = $refRes; suite = @{ passed = $s.numPassedTests; failed = $s.numFailedTests; total = $s.numTotalTests; files = $s.numTotalTestSuites } } | ConvertTo-Json -Compress -Depth 5
    exit 0
}
"usage: replay.ps1 -Prepare | -Start -Label L [-N n] | -State -Label L [-N n] | -Collect -Label L [-N n]"
