# Judge & Fix, one Plodder queue job (plan 2026-12-12-judge-fix-button). Run by queue_job.ps1 for a judge-fix task;
# its arguments are in queue\jobs\<job>.args.json:
#   { script: "judge_fix", dir, judge: "cloud" | "local" | "none", notes: <operator findings file or "">,
#     images: [<png/jpg paths>], specs: [<request / plan files from the queue's build of this project>] }
# Steps: snapshot the project to <dir>.before-fix; pack it (spec, the builder's last answer, npm test, own source);
# run the judge agent on the pack (skipped for "none"); merge the operator's findings (first) with the judge's; run a
# fresh coder-local session on the findings, with the operator's images attached; write queue\jobs\<job>.report.md.
# Output goes to the job log. Exit 0 when the fix session ran (or there was nothing to fix), 1 on a failure.
param([Parameter(Mandatory)][string]$Job)
$ErrorActionPreference = 'Continue'   # not Stop: Windows PowerShell turns a native tool's stderr into errors
. (Join-Path $PSScriptRoot '..\stack\Paths.ps1')
$Harness = Get-PlodderRoot
$Jobs = Join-Path (Get-PlodderData) 'queue\jobs'
$OC = Join-Path $env:USERPROFILE '.local\bin\opencode.exe'
$Bun = Join-Path $env:USERPROFILE '.local\bin\bun.cmd'
$Api = Join-Path $Harness 'dashboard\judge_fix_api.ts'
function Say($m) { Write-Output ("{0:HH:mm:ss} {1}" -f (Get-Date), $m) }
function Utf8($path, $text) { [IO.File]::WriteAllText($path, $text, (New-Object Text.UTF8Encoding $false)) }
function ReadUtf8($path) { if ($path -and (Test-Path $path)) { [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8).Trim() } else { '' } }
# opencode run's JSON stream: the session id is plain ASCII, the rest is not read here (the API gives the text).
function SessionOf($file) { $t = Get-Content $file -Raw -EA SilentlyContinue; if ($t -match '"sessionID"\s*:\s*"(ses_[A-Za-z0-9]+)"') { $Matches[1] } else { '' } }

$a = Get-Content (Join-Path $Jobs "$Job.args.json") -Raw | ConvertFrom-Json
$Dir = (Resolve-Path $a.dir).Path.TrimEnd('\')
$name = Split-Path $Dir -Leaf
$judge = "$($a.judge)".ToLower()
$images = @($a.images | Where-Object { $_ -and (Test-Path $_) })
$imgArgs = @(); foreach ($i in $images) { $imgArgs += @('-f', $i) }
$opNotes = ReadUtf8 $a.notes
$env:BROWSER = 'none'
Say "Judge & Fix on $Dir (judge: $judge; operator findings: $($opNotes.Length) characters; images: $($images.Count))"

# 1. Snapshot, so a bad fix can be undone or compared (operator decision 1). node_modules and .git stay out.
$snap = "$Dir.before-fix"; $n = 2
while (Test-Path $snap) { $snap = "$Dir.before-fix-$n"; $n++ }
robocopy $Dir $snap /E /XD node_modules .git /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { Say "snapshot failed (robocopy $LASTEXITCODE)"; exit 1 }
Say "snapshot: $snap"

# 2. Judge (Cloud = judge-deepseek on DeepSeek V4.1 Flash 1214, Local = judge-local on the live coder).
$judgeText = ''; $judgeLabel = ''
if ($judge -ne 'none') {
    $agent = if ($judge -eq 'cloud') { 'judge-deepseek' } else { 'judge-local' }
    $judgeLabel = if ($judge -eq 'cloud') { 'Cloud judge (DeepSeek V4.1 Flash)' } else { 'Local judge (live coder)' }
    $spec = @($a.specs | Where-Object { $_ -and (Test-Path $_) })
    if (-not $spec.Count) {
        # A harness build keeps its request in its newest run; otherwise the project's own design or README.
        $run = Get-ChildItem (Join-Path $Dir '.harness\runs') -Directory -EA SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1
        if ($run) { try { $st = [IO.File]::ReadAllText((Join-Path $run.FullName 'state.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
            if ($st.request) { $rq = Join-Path $Jobs "$Job.request.txt"; Utf8 $rq "$($st.request)"; $spec += $rq } } catch { Say "no request in $($run.Name)\state.json" } }
        $plan = Get-ChildItem (Join-Path $Dir '.harness\plans') -Recurse -Filter plan.md -EA SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if ($plan) { $spec += $plan.FullName }
        if (-not $spec.Count) { foreach ($f in '.harness\design.md', 'README.md') { if (Test-Path (Join-Path $Dir $f)) { $spec += (Join-Path $Dir $f); break } } }
    }
    Say "spec: $(if ($spec.Count) { ($spec | ForEach-Object { Split-Path $_ -Leaf }) -join ', ' } else { 'none found (the judge works from the code alone)' })"
    $notesFile = Join-Path $Jobs "$Job.builder-notes.txt"
    & $Bun $Api notes $Dir $notesFile 2>&1 | ForEach-Object { Say "$_" }
    $pack = Join-Path $Jobs "$Job.pack.txt"
    & (Join-Path $Harness 'dashboard\judge_pack.ps1') -Project $Dir -Out $pack -Spec $spec -Notes $notesFile | ForEach-Object { Say "$_" }
    if ($opNotes) {
        # The judge sees what the operator already found, so it spends its time on the rest.
        [IO.File]::AppendAllText($pack, "`n===== OPERATOR FINDINGS (already reported from playing the build; do not repeat them) =====`n$opNotes`n", (New-Object Text.UTF8Encoding $false))
    }
    $msg = "Judge this build. The attached text file holds the spec, the builder's notes, the test run and every project file."
    if ($images.Count) { $msg += ' The attached images are the operator''s screenshots of the build.' }
    $out = Join-Path $Jobs "$Job.judge.jsonl"
    Say "judge: $agent"
    Push-Location $Dir
    try { & $OC run --agent $agent --format json --title "Judge & Fix: judge $name" -f $pack @imgArgs $msg *> $out } finally { Pop-Location }
    $sid = SessionOf $out
    if ($sid) { $jt = Join-Path $Jobs "$Job.judge.txt"; & $Bun $Api text $sid $jt 2>&1 | ForEach-Object { Say "$_" }; $judgeText = ReadUtf8 $jt }
    if (-not $judgeText) { Say "the judge gave no answer (session '$sid', exit $LASTEXITCODE)"; if (-not $opNotes) { exit 1 } }
    else { Say "judge findings:"; $judgeText -split "`n" | ForEach-Object { Say "  $_" } }
}
if ($judgeText -match '^\s*`?none`?\s*$') { $judgeText = '' }
if ($a.judgeOnly) {
    # Test switch (args.json only, not in Plodder): stop after the judge, write what it found.
    Utf8 (Join-Path $Jobs "$Job.report.md") ("## $judgeLabel`n$(if ($judgeText) { $judgeText } else { 'none' })`n`nSnapshot: $snap")
    Say 'judge only: stopping before the fix'; exit 0
}

# 3. Findings: the operator's first (seen while playing), then the judge's.
$parts = @()
if ($opNotes) { $parts += "Findings from the operator, who played the build (seen; treat them as real):`n$opNotes" }
if ($judgeText) { $parts += "Findings from the code review ($judgeLabel), worst first:`n$judgeText" }
$report = New-Object Text.StringBuilder
if ($opNotes) { [void]$report.AppendLine("## Your findings`n$opNotes`n") }
if ($judge -ne 'none') { [void]$report.AppendLine("## $judgeLabel`n$(if ($judgeText) { $judgeText } else { 'none' })`n") }
if (-not $parts.Count) {
    Say 'nothing to fix'
    [void]$report.AppendLine("## Fix`nNothing to fix.`n`nSnapshot: $snap")
    Utf8 (Join-Path $Jobs "$Job.report.md") $report.ToString(); exit 0
}

# 4. Fix: a fresh coder-local session. The findings go in an attached file (no quoting through the command line).
$findings = Join-Path $Jobs "$Job.findings.md"
$req = "The problems below were found in this project. For each one: check it in the code; if it is real, fix it; if you cannot confirm it, leave the code alone. Keep the project's tests passing and run them at the end. End with one line per problem: fixed, not a bug (why), or not fixed (why)."
if ($images.Count) { $req += " The attached images are the operator's screenshots of the problems." }
Utf8 $findings ($req + "`n`n" + ($parts -join "`n`n") + "`n")
$out = Join-Path $Jobs "$Job.fix.jsonl"
Say "fix: coder-local, findings in $(Split-Path $findings -Leaf)"
Push-Location $Dir
try { & $OC run --agent coder-local --format json --title "Judge & Fix: fix $name" -f $findings @imgArgs "Fix the problems listed in the attached findings file, as it says." *> $out } finally { Pop-Location }
$code = $LASTEXITCODE
$sid = SessionOf $out
$fixText = ''
if ($sid) { $ft = Join-Path $Jobs "$Job.fix.txt"; & $Bun $Api text $sid $ft 2>&1 | ForEach-Object { Say "$_" }; $fixText = ReadUtf8 $ft }
[void]$report.AppendLine("## Fix report`n$(if ($fixText) { $fixText } else { "(no answer; opencode exit $code)" })`n`nSnapshot before the fix: $snap")
Utf8 (Join-Path $Jobs "$Job.report.md") $report.ToString()
Say "fix session $sid ended (opencode exit $code)"
if (-not $fixText) { exit 1 }
exit 0
