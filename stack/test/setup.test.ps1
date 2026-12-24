# Run on the PC: powershell -File stack\test\setup.test.ps1
# stack\Setup.ps1 (plan 2026-12-21-plodder-setup-plan): every outside call (commands, tasks, winget, Strata, GitHub,
# Read-Host) is faked by redefining its seam after the dot-source. Works in a temp folder whose name has a space;
# touches no live file, task or setting.
$ErrorActionPreference = 'Stop'
$fails = 0
function Check($name, $got, $want) { if ("$got" -eq "$want") { "OK   $name" } else { "FAIL $name : got '$got' want '$want'"; $script:fails++ } }
. (Join-Path $PSScriptRoot '..\Setup.ps1')
$tmp = Join-Path $env:TEMP ("setup test " + [guid]::NewGuid().ToString('N').Substring(0, 8)); New-Item -ItemType Directory $tmp | Out-Null
$root = Join-Path $tmp 'plod der'; New-Item -ItemType Directory $root | Out-Null
$script:LocalBin = Join-Path $tmp 'bin'; New-Item -ItemType Directory $script:LocalBin | Out-Null
$env:PLODDER_STRATA_LAUNCH = Join-Path $tmp 'launch'; New-Item -ItemType Directory $env:PLODDER_STRATA_LAUNCH | Out-Null
$repo = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
Copy-Item (Join-Path $repo 'stack.example.json') (Join-Path $root 'stack.example.json')
Copy-Item (Join-Path $repo 'stack.example.json') (Join-Path $root 'stack.json')
Copy-Item (Join-Path $repo 'cloud-models.json') (Join-Path $root 'cloud-models.json')
$secretKey = 'sk-test-' + [guid]::NewGuid().ToString('N')

# ---- 1. the inventory ----
$script:cmds = @{ git = 'C:\Git\git.exe'; node = 'C:\node\node.exe' }
function Get-SetupCommandPath([string]$Name) { $script:cmds[$Name] }
$script:tasks = @{}
function Get-SetupTask([string]$Name) { $script:tasks[$Name] }
function Get-SetupStrataCmd { $null }
function Get-SetupOpencodeVersion([string]$Exe) { '2.4.3' }
Set-Content (Join-Path $script:LocalBin 'opencode.exe') 'x'
New-Item -ItemType Directory (Join-Path $root 'data\secrets') -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $root 'data\secrets\anthropic.key'), $secretKey)
[IO.File]::WriteAllText((Join-Path $root 'data\.env'), "# keys`r`nBRAVE_API_KEY=$secretKey`r`n")
$items = Get-SetupItems $root
$by = @{}; foreach ($i in $items) { $by[$i.Id] = $i }
Check 'git found' $by.git.Found $true
Check 'python missing' $by.python.Found $false
Check 'opencode found, other version' $by.opencode.Found $true
Check 'opencode note' $by.opencode.Note 'version 2.4.3, Plodder is tested on 2.6.7'
Check 'bun shim missing' $by.bunshim.Found $false
Check 'strata missing' $by.strata.Found $false
Check 'strata says where' ($by.strata.Note -like '*github.com/Niko1221/Strata/releases*') $true
Check 'anthropic key present' $by.anthropic.Found $true
Check 'openrouter key absent' $by.openrouter.Found $false
Check 'brave key present' $by.brave.Found $true
Check 'no model set up' $by.model.Found $false
Check 'services missing' $by.services.Note ('missing: ' + ($script:ServiceTasks -join ', '))
$shown = (Show-SetupTable $items 6>&1 | Out-String) + ($items | Out-String)
Check 'the table never shows a key' ($shown.Contains($secretKey)) $false
Check 'the table lists every item' ($shown -match 'Screenshot runner') $true

foreach ($t in 'opencode v2.5.1', 'v2.5.1', '2.5.1') { Check "version from '$t'" (ConvertTo-OpencodeVersion $t) '2.5.1' }

# ---- 2. winget ----
$script:calls = @()
function Invoke-SetupNative([string]$Exe, [string[]]$Arguments, [string]$Dir) { $script:calls += , (@($Exe) + $Arguments); [pscustomobject]@{ Code = 0; Out = @() } }
Check 'no winget' (Install-WithWinget 'git') 'failed:winget not found, install it from https://git-scm.com/download/win'
$script:cmds.winget = 'C:\winget.exe'
Check 'winget install' (Install-WithWinget 'tailscale') 'installed'
Check 'winget arguments' ($script:calls[-1] -join ' ') 'C:\winget.exe install --id Tailscale.Tailscale --exact --accept-package-agreements --accept-source-agreements'

# ---- 3. OpenCode from the release zip ----
Check 'existing opencode kept' (Install-OpenCode) 'skipped:opencode.exe is there; kept'
$src = Join-Path $tmp 'zipsrc'; New-Item -ItemType Directory $src | Out-Null; Set-Content (Join-Path $src 'opencode.exe') 'new exe'
$script:testZip = Join-Path $tmp 'oc.zip'; Compress-Archive -Path (Join-Path $src 'opencode.exe') -DestinationPath $script:testZip
$hash = (Get-FileHash $script:testZip -Algorithm SHA256).Hash.ToLower()
$script:digest = "sha256:$hash"
function Get-SetupRelease([string]$Version) { [pscustomobject]@{ assets = @([pscustomobject]@{ name = 'opencode-windows-x64.zip'; digest = $script:digest; browser_download_url = 'https://example.invalid/oc.zip' }) } }
function Invoke-SetupDownload([string]$Url, [string]$File) { Copy-Item $script:testZip $File }
Check 'replace: installed' (Install-OpenCode -Replace) 'installed:v2.6.7'
Check 'replace: new exe in place' ((Get-Content (Join-Path $script:LocalBin 'opencode.exe') -Raw).Trim()) 'new exe'
Remove-Item (Join-Path $script:LocalBin 'opencode.exe')
$script:digest = 'sha256:' + ('0' * 64)
Check 'digest mismatch refused' ((Install-OpenCode) -like 'failed:download sha256*') $true
Check 'digest mismatch: nothing installed' (Test-Path (Join-Path $script:LocalBin 'opencode.exe')) $false
$script:digest = ''
Check 'no digest refused' (Install-OpenCode) 'failed:the release gives no sha256 digest to check the download against'

# ---- 4. the bun shim ----
Check 'shim written' (New-BunShim) 'installed'
$shim = Get-Content (Join-Path $script:LocalBin 'bun.cmd')
Check 'shim 6 lines' $shim.Count 6
Check 'shim sets BUN_BE_BUN' ($shim -contains 'set BUN_BE_BUN=1') $true
Check 'shim kept' (New-BunShim) 'skipped:bun.cmd is there'

# ---- 5. stack.json values ----
$sj = Join-Path $root 'stack.json'
$before = [IO.File]::ReadAllText($sj)
$folder = 'E:\My Code\o''neil "x"'
Check 'projectsRoot set' (Set-StackValue $sj 'projectsRoot' (ConvertTo-JsonText $folder)) 'changed'
Check 'projectsRoot reads back' ((Get-Content $sj -Raw | ConvertFrom-Json).projectsRoot) $folder
Check 'projectsRoot again: unchanged' (Set-StackValue $sj 'projectsRoot' (ConvertTo-JsonText $folder)) 'unchanged'
Check 'tailscaleServe off' (Set-StackValue $sj 'tailscaleServe' 'false') 'changed'
Check 'tailscaleServe reads back' ((Get-Content $sj -Raw | ConvertFrom-Json).tailscaleServe) $false
$after = [IO.File]::ReadAllText($sj)
Check 'only the two values changed (rest byte for byte)' ($after.Replace((ConvertTo-JsonText $folder), '"D:\\Code"').Replace('"tailscaleServe": false', '"tailscaleServe": true')) $before
Check 'no BOM' ([IO.File]::ReadAllBytes($sj)[0]) ([byte][char]'{')
Check 'missing key inserted' (Set-StackValue $sj 'newKey' '7') 'changed'
Check 'missing key reads back' ((Get-Content $sj -Raw | ConvertFrom-Json).newKey) 7

# ---- 6. .env and key files ----
$envf = Join-Path $tmp 'e\.env'
Set-EnvLine $envf 'BRAVE_API_KEY' 'one'
Set-EnvLine $envf 'OTHER' 'x'
Set-EnvLine $envf 'BRAVE_API_KEY' 'two'
Check '.env: replaced in place' ((Get-Content $envf) -join '|') 'BRAVE_API_KEY=two|OTHER=x'
Check '.env: no BOM' ([IO.File]::ReadAllBytes($envf)[0]) ([byte][char]'B')
$kf = Join-Path $tmp 'k\openrouter.key'
Check 'key saved' (Save-SecretFile $kf (ConvertTo-SecureString " $secretKey " -AsPlainText -Force)) $true
Check 'key file text' ([IO.File]::ReadAllText($kf)) $secretKey
Check 'key file no BOM' ([IO.File]::ReadAllBytes($kf)[0]) ([byte][char]'s')
Check 'nothing typed: nothing saved' (Save-SecretFile (Join-Path $tmp 'k\none.key') (New-Object Security.SecureString)) $false
Check 'nothing typed: no file' (Test-Path (Join-Path $tmp 'k\none.key')) $false

# ---- 7. questions ----
$script:answers = New-Object Collections.Queue
function Read-SetupLine([string]$Prompt) { $script:asked += , $Prompt; if ($script:answers.Count) { $script:answers.Dequeue() } else { '' } }
$script:asked = @()
Check 'Enter takes the default' (Read-Choice 'Folder' 'D:\Code') 'D:\Code'
$script:answers.Enqueue('E:\Work')
Check 'an answer replaces it' (Read-Choice 'Folder' 'D:\Code') 'E:\Work'
Check 'the default is shown' $script:asked[0] 'Folder [D:\Code]'
Check 'yes/no default no' (Read-YesNo 'Install?' $false) $false
$script:answers.Enqueue('Y')
Check 'yes/no answered y' (Read-YesNo 'Install?' $false) $true
$script:SetupYes = $true; $script:asked = @()
Check '-Yes: default' (Read-Choice 'Folder' 'D:\Code') 'D:\Code'
Check '-Yes: yes/no default' (Read-YesNo 'Install?' $true) $true
Check '-Yes: nothing asked' $script:asked.Count 0
$script:SetupYes = $false

# ---- 8. the model entry in stack.json ----
Copy-Item (Join-Path $root 'stack.example.json') $sj -Force
$entry = New-ModelEntry ([pscustomobject]@{ Label = 'My "Q4"'; Context = 131072; Vision = $false; Port = 8080 }) 'my-q4'
Check 'entry id' $entry.id 'strata-my-q4'
Check 'entry outputLimit' $entry.outputLimit 32768
Check 'example models replaced' (Add-StackModel $sj (Join-Path $root 'stack.example.json') $entry) 'replaced'
$s = Get-Content $sj -Raw | ConvertFrom-Json
Check 'one model now' (@($s.models).Count) 1
Check 'its name' $s.models[0].name 'My "Q4"'
Check 'its strataBase' $s.models[0].strataBase 'launch-my-q4'
Check 'its vision' $s.models[0].vision $false
Check 'same id again: unchanged' (Add-StackModel $sj (Join-Path $root 'stack.example.json') $entry) 'unchanged'
$e2 = New-ModelEntry ([pscustomobject]@{ Label = 'Other'; Context = $null; Vision = $true; Port = $null }) 'other'
Check 'user models: added' (Add-StackModel $sj (Join-Path $root 'stack.example.json') $e2) 'added'
Check 'both kept' ((@((Get-Content $sj -Raw | ConvertFrom-Json).models) | ForEach-Object { $_.id }) -join ',') 'strata-other,strata-my-q4'
Check 'the rest of the file kept' ((Get-Content $sj -Raw | ConvertFrom-Json).agents.'harness-judge'.effort) 'xhigh'

# ---- 9. the launch file a preset made ----
$t0 = (Get-Date).AddSeconds(-2)
Set-Content (Join-Path $env:PLODDER_STRATA_LAUNCH 'iq1_m-128k.choices.json') '{}'
Set-Content (Join-Path $env:PLODDER_STRATA_LAUNCH 'iq1_m-128k.json') '{"model_name":"x"}'
Check 'the new launch file' (Find-LaunchSlug 'IQ1_M 128K' $t0) 'iq1_m-128k'
Check 'by name when nothing is new' (Find-LaunchSlug 'IQ1_M 128K' (Get-Date).AddMinutes(5)) 'iq1_m-128k'
Check 'none' (Find-LaunchSlug 'Nope' (Get-Date).AddMinutes(5)) ''

# ---- 10. what Strata offers ----
$cfg = Join-Path $tmp 'custom.json'; Set-Content $cfg '{"custom_source":"E:\\M\\a.gguf"}'
$script:strataOut = @{
    'launch' = '{"presets":[{"name":"tcap-q6-k","custom_id":"fam-custom-q6","family":"fam","model":"Q6","context":262144,"vision":"on","port":8890}]}'
    'models' = ('{"models":[{"id":"fam-custom-q6","component_status":"present","custom":true,"base_family":"fam","base_model":"Q6","name":"q6"},' +
                '{"id":"fam-custom-q4","component_status":"present","custom":true,"base_family":"fam","base_model":"Q4","display_name":"my-q4","context_tokens":65536,"source_config":"' + ($cfg -replace '\\', '\\') + '"},' +
                '{"id":"fam-q5","component_status":"missing_or_invalid","base_family":"fam","base_model":"Q5"}]}')
}
function Invoke-SetupNative([string]$Exe, [string[]]$Arguments, [string]$Dir) { [pscustomobject]@{ Code = 0; Out = @('note line', $script:strataOut[$Arguments[0]]) } }
$ch = @(Get-ModelChoices 'strata.cmd')
Check 'two choices' $ch.Count 2
Check 'the preset first' "$($ch[0].Kind) $($ch[0].Preset) $($ch[0].Vision)" 'preset tcap-q6-k True'
Check 'then the unused model' "$($ch[1].Kind) $($ch[1].Label) $($ch[1].Family) $($ch[1].Model) $($ch[1].Context)" 'model my-q4 fam Q4 65536'
Check 'its file' $ch[1].ModelPath 'E:\M\a.gguf'

# ---- 11. services ----
$script:registered = @()
function Register-SetupTask([string]$Name, [string]$Exe, [string]$Arguments) { $script:registered += "$Name|$Exe|$Arguments" }
$specs = Get-ServiceSpecs $root
$script:tasks = @{ HarnessDashboard = [pscustomobject]@{ Actions = @([pscustomobject]@{ Arguments = $specs[0].Args }) }
                   HarnessSerp = [pscustomobject]@{ Actions = @([pscustomobject]@{ Arguments = '-File "C:\elsewhere\start.ps1"' }) } }
$r = Register-PlodderServices $root
Check 'same action: left' $r.HarnessDashboard 'ok'
Check 'missing: registered' $r.PlodderQueue 'registered'
Check 'other action: reported, not replaced' $r.HarnessSerp 'different:-File "C:\elsewhere\start.ps1"'
Check 'one registration' $script:registered.Count 1
Check 'the path with a space is quoted' ($script:registered[0] -like "PlodderQueue|*conhost.exe|--headless powershell.exe *-File `"$root\dashboard\start-queue.ps1`"") $true

# ---- 12. review fixes (Fable 2026-12-21) ----
# A number from a list: asks again until it is one of them; -Yes takes 1.
$script:answers = New-Object Collections.Queue; foreach ($x in 'abc', '3', '0', '2') { $script:answers.Enqueue($x) }
Check 'a bad number is asked again' (Read-Index 'Which?' 2) 2
$script:SetupYes = $true; Check '-Yes: the first' (Read-Index 'Which?' 2) 1; $script:SetupYes = $false
# A running queue job: setup leaves OpenCode and the model alone.
function Get-SetupQueue([int]$Port) { [pscustomobject]@{ tasks = @([pscustomobject]@{ state = 'done'; title = 'a' }, [pscustomobject]@{ state = 'running'; title = 'Add dark mode' }) } }
Check 'a running job is seen' (Get-RunningJobs 4097) 'Add dark mode'
function Get-SetupQueue([int]$Port) { throw 'no dashboard' }
Check 'no dashboard: no job' (@(Get-RunningJobs 4097).Count) 0
# Cloud providers to write: a key and no provider in opencode.json yet (the key may predate this run).
$oc = Join-Path $tmp 'opencode.json'
[IO.File]::WriteAllText($oc, '{ "$schema": "https://opencode.ai/config.json" }')
[IO.File]::WriteAllText((Join-Path $root 'data\secrets\anthropic.key'), $secretKey)
Remove-Item (Join-Path $root 'data\secrets\openrouter.key') -ErrorAction SilentlyContinue
Check 'stub: the keyed provider is missing' ((Get-CloudToApply $root $oc) -join ',') 'anthropic'
[IO.File]::WriteAllText($oc, '{ "provider": { "anthropic": { "name": "x" } } }')
Check 'provider there: nothing to apply' (@(Get-CloudToApply $root $oc).Count) 0
# One ready model is counted as one (5.1 unrolls a single object).
Set-Content (Join-Path $env:PLODDER_STRATA_LAUNCH 'my-q4.json') '{"model_name":"m"}'
Copy-Item (Join-Path $root 'stack.example.json') $sj -Force
[void](Add-StackModel $sj (Join-Path $root 'stack.example.json') $entry)
Check 'one ready model' (@(Get-ReadyModels $root).Count) 1
$by = @{}; foreach ($i in (Get-SetupItems $root)) { $by[$i.Id] = $i }
Check 'model note with one ready model' $by.model.Note "defaultModel 'qwen4-35b-a3b-strata-thinkingcap-iq3' is not set up in Strata"

Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item Env:\PLODDER_STRATA_LAUNCH -ErrorAction SilentlyContinue
if ($fails) { "$fails FAILED"; exit 1 } else { 'ALL OK'; exit 0 }
