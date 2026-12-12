# Pack a finished build for a code-only judge (plan 2026-12-12-code-only-judge; harness copy for Judge & Fix, plan 2026-12-12-judge-fix-button): spec files, builder notes, the
# project's own test run, and every own text file, in one text file to attach with `opencode run -f`. Project-agnostic.
param([Parameter(Mandatory)][string]$Project, [Parameter(Mandatory)][string]$Out, [string[]]$Spec = @(), [string]$Notes = '')
$skipDirs = 'node_modules', '.git', 'vendor', 'vendors', 'third_party', 'dist', 'build', 'coverage', 'shots', '.tmp-shots', 'screenshots', 'reference', '.harness'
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
$files = Get-ChildItem $root -Recurse -File -Force | ? {
  $rel = $_.FullName.Substring($root.Length + 1); $parts = $rel.Split('\')
  -not ($parts[0..($parts.Count - 2)] | ? { $skipDirs -contains $_ }) -and ($textExt -contains $_.Extension.ToLower()) -and
  $_.Name -notmatch '\.min\.|\.map$|^package-lock\.json$|^yarn\.lock$|^pnpm-lock' -and $_.Length -le 150KB
} | Sort-Object FullName
$skipped = Get-ChildItem $root -Recurse -File -Force | ? { $_.Length -gt 150KB -and $textExt -contains $_.Extension.ToLower() -and $_.FullName -notmatch '\\node_modules\\' }
Add "===== PROJECT FILES ($($files.Count)) ====="
foreach ($f in $files) { $rel = $f.FullName.Substring($root.Length + 1).Replace('\', '/'); Add "----- FILE: $rel -----"; Add (Get-Content $f.FullName -Raw -Encoding UTF8) }
if ($skipped) { Add "===== NOT INCLUDED (over 150 KB, likely vendored): $(($skipped | % { $_.FullName.Substring($root.Length + 1) }) -join ', ') =====" }
[IO.File]::WriteAllText($Out, $sb.ToString(), (New-Object Text.UTF8Encoding $false))
"packed $($files.Count) files, $([math]::Round((Get-Item $Out).Length / 1KB)) KB -> $Out"
