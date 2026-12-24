# download_model.ps1
# Downloads a GGUF quant as plain files into a model folder under D:\Models (one folder per model, see MODEL.md
# in each): with -Model, the folder that model's entry in stack.json names ("folder"); without, D:\Models\<repo name>.
# Resumable and idempotent: rerun it and finished files are skipped.
#
# Over SSH it runs itself as a non-elevated scheduled task (SSH is elevated, which breaks
# uv's `hf` launcher, and SSH children die on disconnect) and follows the log.
#
# Needs Hugging Face's `hf` tool, once per PC: uv tool install huggingface_hub
#
#   download_model.ps1 -Repo unsloth/Qwen4-35B-A3B-GGUF -Variant UD-Q3_K_XL
#   download_model.ps1 -Repo unsloth/Qwen4-35B-A3B-GGUF -Include 'engram/*Q8_0*','UD-Q5_K_XL/*-00001-of-*.gguf'
#       (-Include: only these files, as hf --include patterns; -Variant is then optional)
#   download_model.ps1 -Repo unsloth/Qwen4-35B-A3B-GGUF -Variant Q6_K -Model qwen4-35b-a3b-strata-thinkingcap-q6
#   download_model.ps1 -Status            show the last download log

param(
    [string]$Repo,
    [string]$Variant,
    [string]$ModelsDir = 'D:\Models',
    [string]$Model,
    [string[]]$Include,
    [switch]$Worker,
    [switch]$Status
)

$TaskName = 'LocalLLMDownload'
. (Join-Path $PSScriptRoot 'Paths.ps1')
$LogDir   = Join-Path (Get-PlodderData) 'logs'
$LogFile  = Join-Path $LogDir 'download.log'
$ReqFile  = Join-Path $LogDir 'download-request.txt'
$Hf       = Join-Path $env:USERPROFILE '.local\bin\hf.exe'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

if ($Status) { Get-Content $LogFile -Tail 15 -ErrorAction SilentlyContinue; exit 0 }
$NoHf = "hf.exe not found at $Hf - install it with: uv tool install huggingface_hub (uv: https://docs.astral.sh/uv), or download the files by hand into the model's folder"

# A MODEL.md in a new model folder: where its files came from and what to do next. One that exists is kept.
function Write-DownloadNote([string]$dir, [string]$repo, [string]$what) {
    $md = Join-Path $dir 'MODEL.md'
    if (Test-Path -LiteralPath $md) { return }
    $text = @("# $(Split-Path $dir -Leaf)", '', "Source: https://huggingface.co/$repo ($what)", "Downloaded $(Get-Date -Format 'yyyy-MM-dd') by stack\download_model.ps1; rerun it to fetch missing files.", '',
        "To run it in Plodder, see the README's ""Add a model"" section (Strata scan, launch, then a stack.json entry).") -join "`r`n"
    [IO.File]::WriteAllText($md, $text + "`r`n", (New-Object Text.UTF8Encoding $false))
}

if ($Worker) {
    $req = Get-Content $ReqFile
    $Repo = $req[0]; $Variant = $req[1]; $LocalDir = $req[2]
    $Include = @(if ($req.Count -gt 3 -and $req[3]) { $req[3] -split ';' })
    "==== download start {0:yyyy-MM-dd HH:mm:ss}: {1} {2} -> {3}" -f (Get-Date), $Repo, $(if ($Include) { $Include -join ' ' } else { $Variant }), $LocalDir | Add-Content $LogFile
    if (-not (Test-Path -LiteralPath $Hf)) { "ERROR: $NoHf" | Add-Content $LogFile; exit 1 }
    # Shards live in a folder named after the variant, or at the top level as <name>-<variant>*.gguf.
    $env:PYTHONIOENCODING = 'utf-8'
    $env:HF_HUB_DISABLE_PROGRESS_BARS = '1'
    # One pattern per --include: extra bare arguments would be read as filenames.
    $env:HF_HUB_DISABLE_SYMLINKS_WARNING = '1'
    # Xet's chunk cache defaults to ~\.cache\huggingface\xet on C:, which is nearly full. Keep it on D:.
    $env:HF_XET_CACHE = Join-Path (Split-Path $LocalDir) '_cache\xet-cache'
    $patterns = if ($Include) { $Include } else { @("$Variant/*", "*-$Variant.gguf", "*-$Variant-*.gguf") }
    $incArgs = @(foreach ($pat in $patterns) { '--include'; $pat })
    & $Hf download $Repo @incArgs --local-dir $LocalDir *>> $LogFile
    $code = $LASTEXITCODE
    if ($code -eq 0) { Write-DownloadNote $LocalDir $Repo $(if ($Include) { $Include -join ', ' } else { $Variant }) }
    "==== download end {0:yyyy-MM-dd HH:mm:ss}: exit {1}" -f (Get-Date), $code | Add-Content $LogFile
    exit $code
}

if (-not $Repo -or (-not $Variant -and -not $Include)) { throw 'Give -Repo and -Variant (or -Include)' }
if (-not (Test-Path -LiteralPath $Hf)) { throw $NoHf }
# A download already running would make the new one a silent no-op (IgnoreNew): refuse instead.
if ((Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue).State -eq 'Running') { throw "A download is already running (task '$TaskName'); see -Status" }
$LocalDir = Join-Path $ModelsDir ($Repo.Split('/')[-1])
if ($Model) {
    $entry = @((Get-PlodderStackRaw).models | Where-Object { $_.id -eq $Model })
    if (-not $entry) { throw "No model '$Model' in stack.json" }
    if (-not $entry[0].folder) { throw "Model '$Model' has no ""folder"" in stack.json" }
    $LocalDir = $entry[0].folder
}
Set-Content -Path $ReqFile -Value @($Repo, [string]$Variant, $LocalDir, ($Include -join ';')) -Encoding UTF8

$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
# conhost --headless: no console window. Windows Terminal (the default terminal) otherwise opens one that -WindowStyle Hidden cannot hide, and closing it kills the job.
$action = New-ScheduledTaskAction -Execute 'conhost.exe' -WorkingDirectory $env:USERPROFILE `
    -Argument ('--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Worker' -f $PSCommandPath)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
                -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 12)
Register-ScheduledTask -TaskName $TaskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Host "Download started in the background (task '$TaskName'). Log: $LogFile"
Write-Host "Check progress with: download_model.ps1 -Status"
