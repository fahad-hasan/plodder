# Pack a finished build for a code-only judge (plan 2026-12-12-code-only-judge; harness copy for Judge & Fix, plan 2026-12-12-judge-fix-button): spec files, builder notes, the
# project's own test run, and every own text file, in one text file to attach with `opencode run -f`. Project-agnostic.
param([Parameter(Mandatory)][string]$Project, [Parameter(Mandatory)][string]$Out, [string[]]$Spec = @(), [string]$Notes = '')
# Dot-folders (.git, .harness, .tmp, .github, ...) are tool and scratch folders: never packed, but named in the pack.
# A 10.7 MB npm package a coder left in .tmp\dl took a judge pack past Opus's context (plan 2026-12-14-judge-pack-and-log-times).
$skipDirs = 'node_modules', 'vendor', 'vendors', 'third_party', 'dist', 'build', 'coverage', 'shots', 'screenshots', 'reference'
$textExt = '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.html', '.htm', '.css', '.json', '.md', '.txt', '.glsl', '.vert', '.frag', '.yml', '.yaml', '.toml', '.py', '.ps1', '.sh'
$sb = New-Object System.Text.StringBuilder
function Add($t) { [void]$sb.AppendLine($t) }
foreach ($f in $Spec) { if (Test-Path $f) { Add "===== SPEC: $(Split-Path $f -Leaf) ====="; Add (Get-Content $f -Raw -Encoding UTF8) } }
if ($Notes -and (Test-Path $Notes)) { Add "===== BUILDER NOTES (the builder's own claims, to check) ====="; Add (Get-Content $Notes -Raw -Encoding UTF8) }
$pkg = Join-Path $Project 'package.json'
if ((Test-Path $pkg) -and ((Get-Content $pkg -Raw | ConvertFrom-Json).scripts.test)) {
  Add "===== TEST RUN: npm test ====="
  $tmp = [IO.Path]::GetTempFileName()
  $p = Start-Process cmd.exe -ArgumentList "/c npm test > `"$tmp`" 2>&1" -WorkingDirectory $Project -PassThru -WindowStyle Hidden
  if (-not $p.WaitForExit(180000)) { & taskkill /PID $p.Id /T /F | Out-Null; Add "(stopped after 180 s)" }
  Add ((Get-Content $tmp -Tail 80) -join "`n"); Remove-Item $tmp -EA SilentlyContinue
}
$root = (Resolve-Path $Project).Path.TrimEnd('\')
$all = Get-ChildItem $root -Recurse -File -Force
$dotDirs = [Collections.Generic.SortedSet[string]]::new([StringComparer]::Ordinal)
$inSkipped = { param($f)
  $dirs = $f.FullName.Substring($root.Length + 1).Split('\'); $dirs = $dirs[0..($dirs.Count - 2)]
  for ($i = 0; $i -lt $dirs.Count; $i++) {
    if ($dirs[$i].StartsWith('.')) { [void]$dotDirs.Add(($dirs[0..$i] -join '/')); return $true }
    if ($skipDirs -contains $dirs[$i]) { return $true }
  }
  $false }
$own = @($all | ? { $f = $_; $dirs = $f.FullName.Substring($root.Length + 1).Split('\'); -not ($dirs.Count -gt 1 -and (& $inSkipped $f)) })
$files = $own | ? { ($textExt -contains $_.Extension.ToLower()) -and
  $_.Name -notmatch '\.min\.|\.map$|^package-lock\.json$|^yarn\.lock$|^pnpm-lock' -and $_.Length -le 150KB } | Sort-Object FullName
$skipped = $own | ? { $_.Length -gt 150KB -and $textExt -contains $_.Extension.ToLower() }
Add "===== PROJECT FILES ($($files.Count)) ====="
foreach ($f in $files) { $rel = $f.FullName.Substring($root.Length + 1).Replace('\', '/'); Add "----- FILE: $rel -----"; Add (Get-Content $f.FullName -Raw -Encoding UTF8) }
if ($skipped) { Add "===== NOT INCLUDED (over 150 KB, likely vendored): $(($skipped | % { $_.FullName.Substring($root.Length + 1) }) -join ', ') =====" }
if ($dotDirs.Count) { Add "===== NOT INCLUDED (dot-folders): $(@($dotDirs) -join ', ') =====" }
[IO.File]::WriteAllText($Out, $sb.ToString(), (New-Object Text.UTF8Encoding $false))
"packed $($files.Count) files, $([math]::Round((Get-Item $Out).Length / 1KB)) KB -> $Out"
