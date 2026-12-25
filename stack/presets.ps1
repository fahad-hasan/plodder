# presets.ps1: sets up a model's Strata preset, the way both live presets were made (plan
# 2026-12-20-strata-standard-setup). Strata owns the result: its engine, drafting (DFlash2, its own window and
# confidence) and memory plan, saved as the preset NAME and run as the profile launch-NAME (stack.json strataBase).
# What this PC adds goes in through Strata's own --set, learned before the move to presets:
#   vram-reserve-mib                  IQ3 1280, Q6 1536 (the old configs' values)
#   STRATA_RESIDENT_HEADROOM_GIB=4    32 GB of RAM: with Strata's 8 GiB default the Q6's RAM copy of the experts
#                                     shrinks to 12.5 GiB and tg_code falls from 85 to 40 (plan 2026-12-08-strata-research)
#   STRATA_PLE_AUTO_RAM=0             keeps the n-gram table out of RAM (plan 2026-12-08-strata-research)
#   STRATA_RESIDENT_PIN=0             Q6 only: its RAM copy in ordinary memory. Since 0.2.39 Strata caps a page-locked copy
#                                     on a one-card Windows PC (its #10654): 9.7 GiB instead of 18, the rest read from the
#                                     SSD, and writing fell from about 80 to 25-30 tok/s (2026-12-24)
# NemoChonk (its own engine; plan 2026-12-22-nemochonk-nano-trial, 23 -> 34 tok/s writing on this PC):
#   NCX_CPU_EXPERTS=6, NCX_CPU_ADMIT=2             the CPU's 6 cores work on the experts that are not on the card
#   NCX_KV_TYPE=q8                                 a smaller context cache, so more experts fit on the card
#   STRATA_RAM_KEEP_GIB=6.3, NCX_RAM_KEEP_GIB=6    how much RAM stays free for Windows and the tests
#   vram-reserve-mib 2048                          room for test browsers on the card: with less, Windows moved 0.8 GiB of
#                                                  the model to RAM in two jobs and writing halved
#   NCX_TMAX=256, NCX_SCRATCH_MAX=16               less working space, more experts on the card: reads about 8 % faster
#   spec=1, NCX_SPEC_MTP=1, NCX_SPEC_SAMPLED=1     drafting, on although only 18 % of the experts are on the card (Strata
#                                                  waits for 40 %) and at any temperature: 32 -> 39 tok/s (2026-12-24)
# Effort: NemoChonk low, because max took 4 times as long on a real job. Q6 high: xhigh passed no more of the bench and
# took a little longer (0.945 against 0.888 and 0.919; plan 2026-12-15-stack-speed-tests).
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
# The operator's three, with what this PC learned (above).
$known = @{
    'tcap-iq3-xxs' = @{ model = 'GSQ-RCO-IQ3_XXS'; effort = 'high'; reserve = 1280
        path = 'D:\Models\Qwen4_ThinkingCap_IQ3_XXS\strata-names\Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf' }
    'tcap-q6-k'    = @{ model = 'UD-Q6_K_XL'; effort = 'high'; reserve = 1536; extra = @('STRATA_RESIDENT_PIN=0')
        path = 'D:\Models\Qwen4_ThinkingCap_Q6_K\strata-names\Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf' }
    # Strata's own download, so no path; no picture reader.
    'nemochonk-compact' = @{ model = 'Compact'; effort = 'low'; family = 'nemochonk'; vision = 'off'; drafting = 'mtp'
        set = @('vram-reserve-mib=2048', 'NCX_CPU_EXPERTS=6', 'NCX_CPU_ADMIT=2', 'NCX_KV_TYPE=q8', 'STRATA_RAM_KEEP_GIB=6.3', 'NCX_RAM_KEEP_GIB=6',
                'NCX_TMAX=256', 'NCX_SCRATCH_MAX=16', 'spec=1', 'NCX_SPEC_MTP=1', 'NCX_SPEC_SAMPLED=1') }
}
if (-not $Strata) { $Strata = Get-StrataCmd }
if ($known.ContainsKey($Preset) -and -not $Model) {
    $m = $known[$Preset]
    $family, $vision, $drafting = if ($m.family) { $m.family, $m.vision, $m.drafting } else { 'qwen4-35b-a3b', 'on', 'dflash2' }
    $set = if ($m.set) { $m.set } else { "vram-reserve-mib=$($m.reserve)", 'STRATA_RESIDENT_HEADROOM_GIB=4', 'STRATA_PLE_AUTO_RAM=0' }
    if ($m.extra) { $set += $m.extra }
    $a = @('launch', '--family', $family, '--model', $m.model)
    if ($m.path) { $a += @('--model-path', $m.path, '--custom-label', $Preset) }
    $a += @('--data-dir', 'D:\Models\_strata', '--context', '256k', '--vision', $vision, '--drafting', $drafting, '--effort', $m.effort,
            '--access', 'local', '--port', '8890', '--tune', 'skip', '--save-preset', $Preset, '--no-tui', '--yes')
    foreach ($v in $set) { $a += @('--set', $v) }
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
