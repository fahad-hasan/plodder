# Writes the cloud providers and models of cloud-models.json (repo root) into OpenCode's opencode.json
# (plan 2026-12-11-cloud-planner-openrouter). Only providers listed there are touched; start_llm_remote.ps1 owns the
# local "unsloth" and "strata" providers and apply-config.ps1 the agents, so the three coexist. A provider whose key
# file is empty or missing is removed from opencode.json (placeholder). Keys are referenced by file, never copied.
# -Target: another opencode.json (dry run). Never run while a build is running: OpenCode applies changes live.
param([string]$Target = "$env:USERPROFILE\.config\opencode\opencode.json", [string]$Models = (Join-Path (Split-Path $PSScriptRoot -Parent) 'cloud-models.json'))
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\stack\Paths.ps1')
$cm = Get-Content $Models -Raw | ConvertFrom-Json
$oc = Get-Content $Target -Raw | ConvertFrom-Json
function Set-Prop($o, $n, $v) { if ($o.PSObject.Properties[$n]) { $o.$n = $v } else { $o | Add-Member -NotePropertyName $n -NotePropertyValue $v } }
if (-not $oc.PSObject.Properties['provider']) { Set-Prop $oc 'provider' ([pscustomobject]@{}) }

$orList = $null   # OpenRouter's public model list (prices, context), fetched once when an OpenRouter model needs it
function OrModel($id) {
  if (-not $script:orList) { $script:orList = (Invoke-RestMethod https://openrouter.ai/api/v1/models -TimeoutSec 30).data }
  $script:orList | Where-Object { $_.id -eq $id } | Select-Object -First 1
}
$perM = { param($v) if ($null -eq $v -or "$v" -eq '') { $null } else { [math]::Round([double]$v * 1e6, 4) } }

foreach ($pp in $cm.providers.PSObject.Properties) {
  $pid_ = $pp.Name; $p = $pp.Value
  # keyFile: a file name in the secrets folder (stack.json secretsDir, default data\secrets), or a full path.
  $kf = if ([IO.Path]::IsPathRooted($p.keyFile)) { $p.keyFile } else { Join-Path (Get-PlodderSecrets) $p.keyFile }
  $key = if (Test-Path $kf) { (Get-Content $kf -Raw) } else { '' }
  if (-not "$key".Trim()) {
    if ($oc.provider.PSObject.Properties[$pid_]) { $oc.provider.PSObject.Properties.Remove($pid_) }
    "$($pid_): no key in $kf; left out"; continue
  }
  $opts = [ordered]@{ apiKey = "{file:$($kf -replace '\\', '/')}" }
  if ($p.baseURL) { $opts.baseURL = $p.baseURL }
  $block = [ordered]@{ name = $p.name; options = [pscustomobject]$opts; models = [ordered]@{} }
  if (-not $p.native) { $block.npm = '@ai-sdk/openai-compatible' }   # native: OpenCode's own client for that provider id
  foreach ($m in ($cm.models | Where-Object { $_.provider -eq $pid_ })) {
    $e = [ordered]@{ id = $m.id; name = $(if ($m.name) { $m.name } else { $m.id }); tool_call = $true; attachment = [bool]$m.images }   # images: OpenRouter models from its list below
    $mo = [ordered]@{}
    if ($pid_ -eq 'openrouter') {
      if ($m.reasoning) { $mo.reasoning = [pscustomobject]@{ effort = $m.reasoning }; $e.reasoning = $true }
      if ($m.verbosity) { $mo.verbosity = $m.verbosity }
      $mo.usage = [pscustomobject]@{ include = $true }
    }
    if ($m.options) { foreach ($o in $m.options.PSObject.Properties) { $mo[$o.Name] = $o.Value } }
    if ($mo.Count) { $e.options = [pscustomobject]$mo }
    $ctx = $m.context; $cost = $m.cost
    if ($pid_ -eq 'openrouter') {
      $r = OrModel $m.id
      if (-not $r) { throw "cloud-models.json: OpenRouter has no model '$($m.id)'" }
      if (-not $ctx) { $ctx = $r.context_length }
      if ($null -eq $m.images) { $e.attachment = [bool]($r.architecture.input_modalities -contains 'image') }
      if (-not $cost) {
        $pr = $r.pricing; $c = [ordered]@{ input = (& $perM $pr.prompt); output = (& $perM $pr.completion) }
        if ($null -ne (& $perM $pr.input_cache_read)) { $c.cache_read = (& $perM $pr.input_cache_read) }
        if ($null -ne (& $perM $pr.input_cache_write)) { $c.cache_write = (& $perM $pr.input_cache_write) }
        $cost = [pscustomobject]$c
      }
    }
    $out = if ($m.maxOutput) { [int]$m.maxOutput } else { 32768 }
    $e.limit = [pscustomobject][ordered]@{ context = $(if ($ctx) { [int]$ctx } else { 200000 }); output = $out }
    if ($cost) { $e.cost = $cost }
    $block.models[$m.key] = [pscustomobject]$e
    "$($pid_)/$($m.key): $($m.id), context $($e.limit.context), output cap $out, cost in $($cost.input) out $($cost.output) per M"
  }
  $block.models = [pscustomobject]$block.models
  Set-Prop $oc.provider $pid_ ([pscustomobject]$block)
}
$oc | ConvertTo-Json -Depth 30 | Set-Content $Target -Encoding UTF8
"written: $Target"
