# download_model.ps1
# Downloads a GGUF quant as plain files into the models folder:
#   D:\LLM Models\models\<repo name>\<variant>\*.gguf
# Point a model entry's "path" in llm-stack.json at the first .gguf file to run it.
# (Models fetched earlier through Unsloth live in its Hugging Face cache, D:\LLM Models\hub.)
# Resumable and idempotent: rerun it and finished files are skipped.
#
# Over SSH it runs itself as a non-elevated scheduled task (SSH is elevated, which breaks
# Unsloth's uv-based `hf` launcher, and SSH children die on disconnect) and follows the log.
#
#   download_model.ps1 -Repo unsloth/Qwen4-35B-A3B-GGUF -Variant UD-Q3_K_XL
#   download_model.ps1 -Repo unsloth/Qwen4-35B-A3B-GGUF -Include 'engram/*Q8_0*','UD-Q5_K_XL/*-00001-of-*.gguf'
#       (-Include: only these files, as hf --include patterns; -Variant is then optional)
#   download_model.ps1 -Status            show the last download log

param(
    [string]$Repo,
    [string]$Variant,
    [string]$ModelsDir = 'D:\LLM Models\models',
    [string[]]$Include,
    [switch]$Worker,
    [switch]$Status
)

$TaskName = 'LocalLLMDownload'
$LogDir   = Join-Path $PSScriptRoot 'logs'
$LogFile  = Join-Path $LogDir 'download.log'
$ReqFile  = Join-Path $LogDir 'download-request.txt'
$Hf       = Join-Path $env:USERPROFILE '.unsloth\studio\unsloth_studio\Scripts\hf.exe'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

if ($Status) { Get-Content $LogFile -Tail 15 -ErrorAction SilentlyContinue; exit 0 }

if ($Worker) {
    $req = Get-Content $ReqFile
    $Repo = $req[0]; $Variant = $req[1]; $ModelsDir = $req[2]
    $Include = @(if ($req.Count -gt 3 -and $req[3]) { $req[3] -split ';' })
    $LocalDir = Join-Path $ModelsDir ($Repo.Split('/')[-1])
    "==== download start {0:yyyy-MM-dd HH:mm:ss}: {1} {2} -> {3}" -f (Get-Date), $Repo, $(if ($Include) { $Include -join ' ' } else { $Variant }), $LocalDir | Add-Content $LogFile
    # Shards live in a folder named after the variant, or at the top level as <name>-<variant>*.gguf.
    $env:PYTHONIOENCODING = 'utf-8'
    $env:HF_HUB_DISABLE_PROGRESS_BARS = '1'
    # One pattern per --include: extra bare arguments would be read as filenames.
    $env:HF_HUB_DISABLE_SYMLINKS_WARNING = '1'
    # Xet's chunk cache defaults to ~\.cache\huggingface\xet on C:, which is nearly full. Keep it on D:.
    $env:HF_XET_CACHE = Join-Path (Split-Path $ModelsDir) 'xet-cache'
    $patterns = if ($Include) { $Include } else { @("$Variant/*", "*-$Variant.gguf", "*-$Variant-*.gguf") }
    $incArgs = @(foreach ($pat in $patterns) { '--include'; $pat })
    & $Hf download $Repo @incArgs --local-dir $LocalDir *>> $LogFile
    $code = $LASTEXITCODE
    "==== download end {0:yyyy-MM-dd HH:mm:ss}: exit {1}" -f (Get-Date), $code | Add-Content $LogFile
    exit $code
}

if (-not $Repo -or (-not $Variant -and -not $Include)) { throw 'Give -Repo and -Variant (or -Include)' }
# A download already running would make the new one a silent no-op (IgnoreNew): refuse instead.
if ((Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue).State -eq 'Running') { throw "A download is already running (task '$TaskName'); see -Status" }
Set-Content -Path $ReqFile -Value @($Repo, [string]$Variant, $ModelsDir, ($Include -join ';')) -Encoding ASCII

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
