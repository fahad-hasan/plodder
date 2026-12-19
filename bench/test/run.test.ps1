# Run on the PC: powershell -File bench\test\run.test.ps1
# run.ps1 labels results with the model Strata is serving, not stack.json's default (final review M13,
# plan 2026-12-20-takeover-minors-plan).
$ErrorActionPreference = 'Stop'
$Script = Join-Path $PSScriptRoot '..\run.ps1'
$fails = 0
function Check($name, $got, $want) { if ("$got" -eq "$want") { "OK   $name" } else { "FAIL $name : got '$got' want '$want'"; $script:fails++ } }
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $Script), [ref]$null, [ref]$null)
$fn = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-ServedModel' }, $false) | Select-Object -First 1
Check 'Get-ServedModel exists' ([bool]$fn) $true
if ($fn) {
    . ([scriptblock]::Create($fn.Extent.Text))
    $stack = [pscustomobject]@{ defaultModel = 'iq3'; models = @(
        [pscustomobject]@{ id = 'iq3'; name = 'Qwen4 TC IQ3_XXS'; port = 8890 },
        [pscustomobject]@{ id = 'q6'; name = 'Qwen4 TC Q6_K'; port = 8890 }) }
    $status = @('', '=== Status ===', 'Model            : RUNNING  Qwen4 TC Q6_K  (127.0.0.1:8890, Strata)', 'OpenCode service : RUNNING  (http://127.0.0.1:4096)  [PID 1]')
    Check 'the served model, not the default' (Get-ServedModel $stack $status).id 'q6'
    Check 'nothing running: none' ([bool](Get-ServedModel $stack @('Model            : NOT RUNNING'))) $false
}
$body = Get-Content $Script -Raw
Check 'run.ps1 labels with the served model' ([bool]($body -match '\$model = Get-ServedModel')) $true
if ($fails) { "$fails FAILED"; exit 1 } else { 'ALL OK'; exit 0 }
