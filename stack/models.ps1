# models.ps1: moves the model files from D:\LLM Models into one folder per model under D:\Models (plan
# 2026-12-19-plodder-takeover-plan, Task 10; layout chosen by the operator 2026-12-19: each model folder holds its
# downloaded GGUFs, Strata's whole data folder moves once as D:\Models\_strata).
#   models.ps1 -Plan    a table: every file over 1 MB, its new place, its size, what uses it; one row per file (a
#                       hard link's other names are listed as "second name"); changes nothing
#   models.ps1 -Apply   renames on D: (instant, no copies), rewrites every stored path (Strata's settings, install
#                       records, launch files, presets, compat-bf16.json, stack.json), writes MODEL.md in each model
#                       folder, records every move and rewrite in data\models-moves.json. Stop the model first.
#   models.ps1 -Undo    reverses that record: moves back, rewritten files restored from their copies.
# Nothing is deleted: files no model uses go to D:\Models\_unused, download caches to D:\Models\_cache.
param(
    [switch]$Plan, [switch]$Apply, [switch]$Undo,
    [string]$Source = 'D:\LLM Models',
    [string]$Target = 'D:\Models',
    [string]$Record,
    [string[]]$StoredFiles,  # files outside the tree that name model paths; default: Strata's and stack.json
    [string]$EngineProcess = 'strata*'   # Apply and Undo refuse while a process of this name runs (tests pass another)
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Paths.ps1')
if (-not $Record) { $Record = Join-Path (Get-PlodderData) 'models-moves.json' }
$Real = -not $StoredFiles
if ($Real) {
    $StoredFiles = @(@("$env:LOCALAPPDATA\Strata", "$env:APPDATA\Strata", "$env:USERPROFILE\.strata") | Where-Object { Test-Path $_ } |
        ForEach-Object { Get-ChildItem -LiteralPath $_ -Recurse -File -Filter *.json -Force -ErrorAction SilentlyContinue } |
        Where-Object { $_.Length -lt 5MB -and $_.FullName -notmatch '\\logs?\\' } | ForEach-Object FullName) + @(Join-Path (Get-PlodderRoot) 'stack.json')
}

# The moves, in order: relative to $Source -> relative to $Target. Files and folders; the first rules take files out
# of folders that later rules move whole. What no rule takes goes to _unused\ under its old name.
$Moves = @(
    @('tcap-data\models\qwen4-35b-a3b\ThinkingCap-Qwen4-35B-A3B-Q6_K-00001-of-00002.gguf', 'Qwen4_ThinkingCap_Q6_K\ThinkingCap-Qwen4-35B-A3B-Q6_K-00001-of-00002.gguf'),
    @('tcap-data\models\qwen4-35b-a3b\ThinkingCap-Qwen4-35B-A3B-Q6_K-00002-of-00002.gguf', 'Qwen4_ThinkingCap_Q6_K\ThinkingCap-Qwen4-35B-A3B-Q6_K-00002-of-00002.gguf'),
    # The names Strata prepared the Q6 under (hard links to the two files above).
    @('tcap-data\models\qwen4-35b-a3b\Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf', 'Qwen4_ThinkingCap_Q6_K\strata-names\Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf'),
    @('tcap-data\models\qwen4-35b-a3b\Qwen4-35B-A3B-UD-Q6_K_XL-00002-of-00002.gguf', 'Qwen4_ThinkingCap_Q6_K\strata-names\Qwen4-35B-A3B-UD-Q6_K_XL-00002-of-00002.gguf'),
    @('tcap-data\models\qwen4-35b-a3b\mmproj-BF16.gguf', 'Qwen4_Vision_F16\mmproj-BF16.gguf'),
    @('models\ThinkingCap-Qwen4-35B-A3B-GGUF\mmproj-ThinkingCap-Qwen4-35B-A3B-f16.gguf', 'Qwen4_Vision_F16\mmproj-ThinkingCap-Qwen4-35B-A3B-f16.gguf'),
    @('models\ThinkingCap-Qwen4-35B-A3B-RCO-GGUF\strata-names', 'Qwen4_ThinkingCap_IQ3_XXS\strata-names'),
    @('models\ThinkingCap-Qwen4-35B-A3B-RCO-GGUF\ThinkingCap-Qwen4-35B-A3B-RCO-IQ3_XXS-00001-of-00002.gguf', 'Qwen4_ThinkingCap_IQ3_XXS\ThinkingCap-Qwen4-35B-A3B-RCO-IQ3_XXS-00001-of-00002.gguf'),
    @('models\Qwen4-35B-A3B-GGUF\engram\Qwen4-35B-A3B-engram-Q8_0.gguf_file', 'Qwen4_Engram_Q8_0\Qwen4-35B-A3B-engram-Q8_0.gguf_file'),
    @('models\qwen4-35b-a3b\mtp-rt', 'Qwen4_MTP\mtp-rt'),
    @('models\qwen4-35b-a3b\Qwen4-35B-A3B-MTP.strata', 'Qwen4_MTP\Qwen4-35B-A3B-MTP.strata'),
    @('tcap-data', '_strata'),
    @('hub', '_cache\hub'),
    @('xet-cache', '_cache\xet-cache')
)
# A folder named on its own (not as the start of a longer path) that moves somewhere else than its contents: the Q6's
# source folder (Strata's own_gguf_dir / custom_source) now holds its GGUFs under the names Strata prepared them as.
# The old downloads folder itself (Strata's native-host downloadDirectory) becomes the new root.
$Aliases = @{ 'tcap-data\models\qwen4-35b-a3b' = 'Qwen4_ThinkingCap_Q6_K\strata-names'; 'models' = '' }
# Who uses what (for -Plan and MODEL.md), by target folder.
$Uses = [ordered]@{
    'Qwen4_ThinkingCap_Q6_K' = 'Qwen4 TC Q6_K: the source Strata prepared its trunk from (fetched into tcap-data\models\qwen4-35b-a3b)'
    'Qwen4_ThinkingCap_IQ3_XXS' = 'Qwen4 TC IQ3_XXS: the source (fetched as models\ThinkingCap-Qwen4-35B-A3B-RCO-GGUF); strata-names\ part 2 is the engram table under the name Strata expects'
    'Qwen4_Engram_Q8_0' = 'both models: the engram table (Q6 --ple-gguf; IQ3 as its part 2), fetched as models\Qwen4-35B-A3B-GGUF\engram'
    'Qwen4_Vision_F16' = 'both models: mmproj, image input (fetched as models\ThinkingCap-Qwen4-35B-A3B-GGUF)'
    'Qwen4_MTP' = 'MTP draft layer from the Q5 era; the Q6 launch file still names mtp-rt'
    '_strata' = "Strata's data folder (data_dir): packs, prepared trunks, expert profiles, the DFlash2 drafter"
    '_cache' = 'download caches (Hugging Face hub, xet); safe to empty'
    '_unused' = 'no live model uses these; delete only on the operator''s OK'
}

Add-Type -TypeDefinition @'
using System; using System.IO; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles;
public static class PlodderFileId {
  [StructLayout(LayoutKind.Sequential)] struct BHFI { public uint attr, c1, c2, a1, a2, w1, w2, vol, szHi, szLo, links, idHi, idLo; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandle(SafeFileHandle h, out BHFI i);
  public static string Get(string p) {
    using (var f = new FileStream(p, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)) {
      BHFI i; if (!GetFileInformationByHandle(f.SafeFileHandle, out i)) return "?";
      return i.vol.ToString("x") + "-" + ((((ulong)i.idHi) << 32) | i.idLo).ToString("x");
    }
  }
}
'@ -ErrorAction SilentlyContinue

# Where an old path goes: an alias for an exact folder, else the longest move rule it starts with, else _unused.
function Get-NewPath([string]$old) {
    $rel = $old.Substring($Source.Length).TrimStart('\')
    if (-not $rel) { return $Target }
    foreach ($k in $Aliases.Keys) { if ($rel -ieq $k) { if ($Aliases[$k]) { return Join-Path $Target $Aliases[$k] } else { return $Target } } }
    $best = $null
    foreach ($m in $Moves) { if (($rel -ieq $m[0] -or $rel.StartsWith($m[0] + '\', 'OrdinalIgnoreCase')) -and (-not $best -or $m[0].Length -gt $best[0].Length)) { $best = $m } }
    if ($best) { return Join-Path $Target ($best[1] + $rel.Substring($best[0].Length)) }
    return Join-Path $Target ('_unused\' + $rel)
}
# Where a path under the new tree came from (Undo of a file changed since the move): the root, a reverse alias, the
# longest move rule, or _unused\<old name>; $null for a path no rule made (a model folder named later), left alone.
function Get-OldPath([string]$new) {
    $rel = $new.Substring($Target.Length).TrimStart('\')
    if (-not $rel) { return $Source }
    foreach ($k in $Aliases.Keys) { if ($Aliases[$k] -and $rel -ieq $Aliases[$k]) { return Join-Path $Source $k } }
    $best = $null
    foreach ($m in $Moves) { if (($rel -ieq $m[1] -or $rel.StartsWith($m[1] + '\', 'OrdinalIgnoreCase')) -and (-not $best -or $m[1].Length -gt $best[1].Length)) { $best = $m } }
    if ($best) { return Join-Path $Source ($best[0] + $rel.Substring($best[1].Length)) }
    if ($rel.StartsWith('_unused\', 'OrdinalIgnoreCase')) { return Join-Path $Source $rel.Substring(8) }
    return $null
}
# Rewrites every path under $root in a text through $map, keeping how it was written (\, \\ in JSON, or /). The
# root must end there or at a separator (D:\Models2 is another folder). $map returning $null leaves the path alone.
function Convert-Text([string]$text, [string]$root = $Source, [scriptblock]$map = { param($p) Get-NewPath $p }) {
    # A path ends at a quote, a line end, a ; or where the next old root starts, so one string can hold several.
    $rootRe = [regex]::Escape($root).Replace('\\', '(?:\\\\|\\|/)')
    $re = $rootRe + '(?![\w.-])(?:(?:\\\\|\\|/)(?:(?!' + $rootRe + ')[^"\r\n;])*)?'
    return [regex]::Replace($text, $re, [Text.RegularExpressions.MatchEvaluator] {
        param($m)
        $v = $m.Value; $sep = if ($v -match '\\\\') { '\\' } elseif ($v -match '/') { '/' } else { '\' }
        $keep = ''
        if ($sep -eq '\\' -and $v -match '(\\+)$' -and $Matches[1].Length % 2 -eq 1) { $keep = '\'; $v = $v.Substring(0, $v.Length - 1) }   # the \ of an escaped quote
        $plain = ($v -replace '\\\\', '\' -replace '/', '\').TrimEnd('\')
        $trail = $v.Length -gt 0 -and ($v.EndsWith('\') -or $v.EndsWith('/'))
        $new = & $map $plain
        if ($null -eq $new) { return $m.Value }
        if ($trail) { $new += '\' }
        return $new.Replace('\', $sep) + $keep
    }, 'IgnoreCase')
}
function Get-Rows {
    Get-ChildItem -LiteralPath $Source -Recurse -File -Force -ErrorAction SilentlyContinue | Where-Object { $_.Length -gt 1MB } | ForEach-Object {
        [pscustomobject]@{ Old = $_.FullName; New = (Get-NewPath $_.FullName); MB = [math]::Round($_.Length / 1MB); Id = $(try { [PlodderFileId]::Get($_.FullName) } catch { '?' }) }
    } | Sort-Object Id, Old
}
function Write-Utf8([string]$path, [string]$text, [bool]$bom) { [IO.File]::WriteAllText($path, $text, (New-Object Text.UTF8Encoding $bom)) }

if ($Plan) {
    $rows = @(Get-Rows); $first = @{}
    # A file with several names: the first name is the one outside a strata-names folder (the downloaded name).
    foreach ($g in $rows | Group-Object Id) { $first[$g.Name] = ($g.Group | Sort-Object { $_.New -match '\\strata-names\\' }, New | Select-Object -First 1).Old }
    "{0,8}  {1,-58}  {2}" -f 'MB', "new place (under $Target)", "old place (under $Source)"
    foreach ($r in $rows | Sort-Object New) {
        $second = $r.Id -ne '?' -and $first[$r.Id] -ne $r.Old
        "{0,8}  {1,-58}  {2}{3}" -f $(if ($second) { '' } else { $r.MB }), $r.New.Substring($Target.Length + 1), $r.Old.Substring($Source.Length + 1), $(if ($second) { '   (second name)' } else { '' })
    }
    ''
    $byTop = $rows | Sort-Object Id -Unique | Group-Object { ($_.New.Substring($Target.Length + 1) -split '\\')[0] }
    foreach ($g in $byTop | Sort-Object Name) { "{0,8} MB  {1,-28} {2}" -f ($g.Group | Measure-Object MB -Sum).Sum, $g.Name, $(if ($Uses.Contains($g.Name)) { $Uses[$g.Name] } else { '' }) }
    ''
    "stored files that name $Source and would be rewritten:"
    foreach ($f in $StoredFiles) { $t = try { [IO.File]::ReadAllText($f) } catch { "  (in use now, so not read; -Apply reads it with the model stopped)  $f"; continue }; $n = ([regex]::Matches($t, [regex]::Escape($Source).Replace('\\', '(?:\\\\|\\|/)'), 'IgnoreCase')).Count; if ($n) { "  $n  $f" } }
    exit 0
}

function Assert-EngineStopped {
    $running = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -like $EngineProcess })
    if ($running) { throw "Stop the model first (stack\stack.ps1 -Action Stop); still running: $(($running.Name | Sort-Object -Unique) -join ', ')" }
}
if ($Apply) {
    Assert-EngineStopped
    if (Test-Path $Record) { throw "A move record already exists ($Record): -Undo it first, or move it away" }
    $rec = [ordered]@{ applied = (Get-Date).ToString('o'); source = $Source; target = $Target; moves = @(); files = @(); modelMd = @() }
    $save = { New-Item -ItemType Directory -Force -Path (Split-Path $Record) | Out-Null; [IO.File]::WriteAllText($Record, ($rec | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding $false)) }
    New-Item -ItemType Directory -Force -Path $Target | Out-Null
    # 1. Stored files outside the tree, rewritten first (a copy kept beside the record), so a stop halfway can be undone.
    $copies = Join-Path (Split-Path $Record) 'models-moves-files'; New-Item -ItemType Directory -Force -Path $copies | Out-Null
    $i = 0
    foreach ($f in $StoredFiles) {
        $bytes = [IO.File]::ReadAllBytes($f); $bom = $bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF
        $t = [IO.File]::ReadAllText($f); $n = Convert-Text $t
        if ($n -eq $t) { continue }
        $copy = Join-Path $copies ("{0:d3}-{1}" -f (++$i), (Split-Path $f -Leaf)); Copy-Item -LiteralPath $f $copy
        Write-Utf8 $f $n $bom
        $rec.files += [ordered]@{ path = $f; copy = $copy; hash = (Get-FileHash -LiteralPath $f).Hash }; & $save
        "rewrote $f"
    }
    # 2. The moves (renames on one drive), then what is left to _unused.
    foreach ($m in $Moves) {
        $from = Join-Path $Source $m[0]; $to = Join-Path $Target $m[1]
        if (-not (Test-Path -LiteralPath $from)) { continue }
        if (Test-Path -LiteralPath $to) { throw "Already there, nothing moved onto it: $to" }
        New-Item -ItemType Directory -Force -Path (Split-Path $to) | Out-Null
        Move-Item -LiteralPath $from $to
        $rec.moves += [ordered]@{ from = $from; to = $to }; & $save
        "moved $($m[0]) -> $($m[1])"
    }
    foreach ($e in @(Get-ChildItem -LiteralPath $Source -Force)) {
        $to = Join-Path $Target ('_unused\' + $e.Name)
        if (Test-Path -LiteralPath $to) { throw "Already there, nothing moved onto it: $to" }
        New-Item -ItemType Directory -Force -Path (Split-Path $to) | Out-Null
        Move-Item -LiteralPath $e.FullName $to
        $rec.moves += [ordered]@{ from = $e.FullName; to = $to }; & $save
        "moved $($e.Name) -> _unused\$($e.Name)"
    }
    # 3. Stored paths inside the moved tree (compat-bf16.json and other small JSON files).
    foreach ($f in Get-ChildItem -LiteralPath $Target -Recurse -File -Filter *.json -Force -ErrorAction SilentlyContinue | Where-Object { $_.Length -lt 5MB }) {
        $t = [IO.File]::ReadAllText($f.FullName); $n = Convert-Text $t
        if ($n -eq $t) { continue }
        $bytes = [IO.File]::ReadAllBytes($f.FullName); $bom = $bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF
        $copy = Join-Path $copies ("{0:d3}-{1}" -f (++$i), $f.Name); Copy-Item -LiteralPath $f.FullName $copy
        Write-Utf8 $f.FullName $n $bom
        $rec.files += [ordered]@{ path = $f.FullName; copy = $copy; inTree = $true; hash = (Get-FileHash -LiteralPath $f.FullName).Hash }; & $save
        "rewrote $($f.FullName)"
    }
    # 4. A Defender exclusion for the old folder follows the files (operator 2026-12-20: without it the Q6, which reads
    #    much from the SSD, lost 15-25 % to scanning).
    if ($Real -and @((Get-MpPreference).ExclusionPath) -contains $Source) {
        Add-MpPreference -ExclusionPath $Target; Remove-MpPreference -ExclusionPath $Source
        $rec.defender = $true; & $save
        "Defender: exclusion moved from $Source to $Target"
    }
    # 5. MODEL.md in each top folder that has none: what it is, what uses it, its files. A person's own is left alone.
    foreach ($d in Get-ChildItem -LiteralPath $Target -Directory) {
        if (Test-Path -LiteralPath (Join-Path $d.FullName 'MODEL.md')) { continue }
        $files = @(Get-ChildItem -LiteralPath $d.FullName -Recurse -File -Force | Where-Object { $_.Length -gt 1MB } | ForEach-Object { "| ``$($_.FullName.Substring($d.FullName.Length + 1))`` | $([math]::Round($_.Length / 1MB)) MB |" })
        $md = @("# $($d.Name)", '', $(if ($Uses.Contains($d.Name)) { $Uses[$d.Name] } else { '' }), '', "Moved here from $Source by stack\models.ps1 on $(Get-Date -Format 'yyyy-MM-dd'); undo with models.ps1 -Undo.", '', '| file | size |', '|---|---|') + $files
        $mdPath = Join-Path $d.FullName 'MODEL.md'
        Write-Utf8 $mdPath ($md -join "`r`n") $false
        $rec.modelMd += [ordered]@{ path = $mdPath; hash = (Get-FileHash -LiteralPath $mdPath).Hash }; & $save
    }
    "done: $(@($rec.moves).Count) moves, $(@($rec.files).Count) files rewritten; record $Record"
    exit 0
}

if ($Undo) {
    if (-not (Test-Path $Record)) { throw "No move record at $Record" }
    Assert-EngineStopped
    $rec = Get-Content $Record -Raw | ConvertFrom-Json
    # The MODEL.md files Apply wrote, unless someone changed them since (a record from before modelMd was kept: the
    # ones that still read as written by this script).
    $mds = if ($rec.PSObject.Properties['modelMd']) { @($rec.modelMd) } else {
        @(Get-ChildItem -LiteralPath $rec.target -Directory -ErrorAction SilentlyContinue | ForEach-Object { Join-Path $_.FullName 'MODEL.md' } |
          Where-Object { (Test-Path -LiteralPath $_) -and ((Get-Content -LiteralPath $_ -Raw) -match 'by stack\\models\.ps1 on \d{4}-\d\d-\d\d; undo with') } | ForEach-Object { [pscustomobject]@{ path = $_; hash = (Get-FileHash -LiteralPath $_).Hash } })
    }
    foreach ($md in $mds) { if ((Test-Path -LiteralPath $md.path) -and (Get-FileHash -LiteralPath $md.path).Hash -eq $md.hash) { Remove-Item -LiteralPath $md.path } elseif (Test-Path -LiteralPath $md.path) { "kept (changed since): $($md.path)" } }
    # In-tree rewrites first (their paths are in the new tree), then the moves back in reverse, then the outside files.
    # A file as Apply left it gets its copy back; a file changed since (Strata rewrites launch files on each start, the
    # operator edits stack.json; a record without hashes counts as changed) keeps the change and gets its paths mapped back.
    function Restore-File($f) {
        if (-not (Test-Path -LiteralPath $f.path)) { "missing, skipped: $($f.path)"; return }
        if ($f.hash -and (Get-FileHash -LiteralPath $f.path).Hash -eq $f.hash -and (Test-Path -LiteralPath $f.copy)) { Copy-Item -LiteralPath $f.copy $f.path -Force; "restored $($f.path)"; return }
        $bytes = [IO.File]::ReadAllBytes($f.path); $bom = $bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF
        $t = [IO.File]::ReadAllText($f.path); $n = Convert-Text $t $rec.target { param($p) Get-OldPath $p }
        if ($n -ne $t) { Write-Utf8 $f.path $n $bom }
        "changed since the move, so its paths were put back and its other changes kept: $($f.path)"
    }
    foreach ($f in @($rec.files) | Where-Object { $_.inTree }) { Restore-File $f }
    $back = @($rec.moves); [array]::Reverse($back)   # not $moves: names ignore case, and $Moves holds the rules
    foreach ($m in $back) {
        if (-not (Test-Path -LiteralPath $m.to)) { "missing, skipped: $($m.to)"; continue }
        New-Item -ItemType Directory -Force -Path (Split-Path $m.from) | Out-Null
        Move-Item -LiteralPath $m.to $m.from
        "moved back $($m.to)"
    }
    foreach ($f in @($rec.files) | Where-Object { -not $_.inTree }) { Restore-File $f }
    if ($rec.defender) { Add-MpPreference -ExclusionPath $rec.source; Remove-MpPreference -ExclusionPath $rec.target; "Defender: exclusion back on $($rec.source)" }
    Get-ChildItem -LiteralPath $rec.target -Recurse -Directory -Force -ErrorAction SilentlyContinue | Sort-Object { $_.FullName.Length } -Descending |
        Where-Object { -not (Get-ChildItem -LiteralPath $_.FullName -Force) } | ForEach-Object { Remove-Item -LiteralPath $_.FullName }
    Move-Item $Record ("$Record.undone-{0:yyyyMMdd-HHmmss}" -f (Get-Date))
    "undone"
    exit 0
}
"Use -Plan, -Apply or -Undo."
