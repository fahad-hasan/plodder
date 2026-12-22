# presets.ps1: sets up a model's Strata preset, the way both live presets were made (plan
# 2026-12-20-strata-standard-setup). Strata owns the result: its engine, drafting (DFlash2, its own window and
# confidence) and memory plan, saved as the preset NAME and run as the profile launch-NAME (stack.json strataBase).
# What this PC adds goes in through Strata's own --set, learned before the move to presets:
#   vram-reserve-mib                  IQ3 1280, Q6 1536 (the old configs' values)
#   STRATA_RESIDENT_HEADROOM_GIB=4    32 GB of RAM: with Strata's 8 GiB default the Q6's RAM copy of the experts
#                                     shrinks to 12.5 GiB and tg_code falls from 85 to 40 (plan 2026-12-08-strata-research)
#   STRATA_PLE_AUTO_RAM=0             keeps the n-gram table out of RAM (plan 2026-12-08-strata-research)
# The Q6 needs no --ple: Strata reads ThinkingCap's part 2, the Q8_0 n-gram table.
#
# Stop the model first (Stop model), then:
#   presets.ps1 -Preset tcap-q6-k -Plan      what Strata would do; changes nothing
#   presets.ps1 -Preset tcap-q6-k            set it up (or again, after a Strata update) and save the preset
# Any other model (setup.ps1 uses this): -Preset is the name to save it under, plus the model as Strata lists it:
#   presets.ps1 -Preset my-q4 -Family qwen4-35b-a3b -Model UD-Q4_K_XL [-ModelPath E:\Models\x.gguf]
# Strata then chooses everything else (context, drafting, effort, memory); this PC's tunings are not added.
# Setting a preset up also starts it (port 8890 unless -Port): stop it (strata launch --stop --preset NAME), then
# Restart the stack from the tray.
param(
    [Parameter(Mandatory)][string]$Preset,
    [string]$Family,
    [string]$Model,
    [string]$ModelPath,
    [int]$Port = 8890,
    [switch]$Plan,
    [string]$Strata   # the CLI; default: the desktop app's (Get-StrataCmd)
)
. (Join-Path $PSScriptRoot 'Paths.ps1')
# The operator's two, with what this PC learned (above).
$known = @{
    'tcap-iq3-xxs' = @{ model = 'GSQ-RCO-IQ3_XXS'; effort = 'high'; reserve = 1280
        path = 'D:\Models\Qwen4_ThinkingCap_IQ3_XXS\strata-names\Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf' }
    'tcap-q6-k'    = @{ model = 'UD-Q6_K_XL'; effort = 'xhigh'; reserve = 1536
        path = 'D:\Models\Qwen4_ThinkingCap_Q6_K\strata-names\Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf' }
}
if (-not $Strata) { $Strata = Get-StrataCmd }
if ($known.ContainsKey($Preset) -and -not $Model) {
    $m = $known[$Preset]
    $a = @('launch', '--family', 'qwen4-35b-a3b', '--model', $m.model, '--model-path', $m.path, '--custom-label', $Preset,
           '--data-dir', 'D:\Models\_strata', '--context', '256k', '--vision', 'on', '--drafting', 'dflash2', '--effort', $m.effort,
           '--access', 'local', '--port', '8890', '--tune', 'skip', '--save-preset', $Preset, '--no-tui', '--yes',
           '--set', "vram-reserve-mib=$($m.reserve)", '--set', 'STRATA_RESIDENT_HEADROOM_GIB=4', '--set', 'STRATA_PLE_AUTO_RAM=0')
} else {
    if (-not $Model) { throw "presets.ps1: '$Preset' is not one of $($known.Keys -join ', '); give -Model (and -Family) for another model" }
    $a = @('launch')
    if ($Family) { $a += @('--family', $Family) }
    $a += @('--model', $Model)
    if ($ModelPath) { $a += @('--model-path', $ModelPath, '--custom-label', $Preset) }
    $a += @('--access', 'local', '--port', "$Port", '--tune', 'skip', '--save-preset', $Preset, '--no-tui', '--yes')
}
if ($Plan) { $a += '--plan' }
$env:PYTHONIOENCODING = 'utf-8'
& $Strata @a 2>&1
exit $LASTEXITCODE
