# Facts about the PC on 2026-12-19 (plan 2026-12-19-plodder-takeover-plan, Task 1)

Read-only captures from the PC. Windows user name replaced with USER in the fixtures.

## Live engines
- `engine-tcap-q6-256k.txt`, `engine-gsq-rco-iq3_xxs-256k.txt`: the last `engine started:` line of each Strata engine log
  (Q6 started 2026-12-19 19:55, IQ3 the live one).
- `strata-*.json`: the two live Strata launch files. Q6: `drafting: manual`, its knobs in `user_args`
  (`--ple-gguf`, `--vram-reserve-mib 1536`, `--spec 5 --draft dflash2 --draft-model ... --draft-fallback none
  --mtp-draft-vocab ... --draft-conf 0.65`) and `env` (`STRATA_PLE_AUTO_RAM=0`, `STRATA_RESIDENT_HEADROOM_GIB=4`).
  IQ3: `drafting: dflash2` (Strata derives the args), no user_args.

## Model files (over 300 MB, under D:\LLM Models), by file id (same id = one file, several names)
| id | size | names | what it is (GGUF header) | used by |
|---|---|---|---|---|
| 19b5e, 19b5f | 27.52 + 20.27 GB | `tcap-data\models\qwen4-35b-a3b\ThinkingCap-Qwen4-35B-A3B-Q6_K-0000{1,2}-of-00002.gguf` = `...\Qwen4-35B-A3B-UD-Q6_K_XL-0000{1,2}-of-00002.gguf` | ThinkingCap Qwen4 35B-A3B, file_type 18 (Q6_K) | source of the Q6 trunk (size 29548268288 matches its prepared.json) |
| 19c31 | 26.86 GB | `tcap-data\...\prepared\UD-Q6_K_XL\trunk40-UD-Q6_K_XL.gguf` | ThinkingCap, Q6_K, Strata's prepared trunk | Q6 (`--native`) |
| 1d24d | 14.47 GB | `models\ThinkingCap-Qwen4-35B-A3B-RCO-GGUF\ThinkingCap-Qwen4-35B-A3B-RCO-IQ3_XXS-00001-of-00002.gguf` = `...\strata-names\Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf` | ThinkingCap, file_type 23 (IQ3_XXS) | IQ3 source |
| 7f46 | 20.27 GB | `models\Qwen4-35B-A3B-GGUF\engram\Qwen4-35B-A3B-engram-Q8_0.gguf_file` = `...\strata-names\Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00002-of-00002.gguf` | engram table (split 0 of 1) | Q6 (`--ple-gguf`), IQ3 (as its part 2) |
| 1d259 | 14.02 GB | `tcap-data\...\prepared\GSQ-RCO-IQ3_XXS\trunk40-GSQ-RCO-IQ3_XXS.gguf` | ThinkingCap IQ3_XXS trunk | IQ3 |
| 19b27 | 0.84 GB | `models\ThinkingCap-Qwen4-35B-A3B-GGUF\mmproj-ThinkingCap-Qwen4-35B-A3B-f16.gguf` = `tcap-data\models\qwen4-35b-a3b\mmproj-BF16.gguf` | vision (clip, f16) | both |
| 19c35, 1d25c | 0.75, 1.74 GB | `tcap-data\packs\...-q6-k\dense.bin`, `...-rco-iq3-xxs\dense.bin` | Strata packs | Q6, IQ3 |
| 1d26b | 0.42 GB | `tcap-data\...\GSQ-RCO-IQ3_XXS\mtp-rt-blk40\experts.bin` | MTP draft layer | IQ3 launch file |
| 36652, 32cb2 | 0.80, 0.35 GB | `models\qwen4-35b-a3b\mtp-rt\experts.bin`, `Qwen4-35B-A3B-MTP.strata` | MTP (from the Q5 era) | Q6 launch file names `mtp-rt` |

Findings:
- The Q6 really is ThinkingCap Q6_K: the `UD-Q6_K_XL` names are a second name for the same files (Strata named its
  trunk after the name it expected). There is no separate 47.8 GB base model.
- The second 20.27 GB part of the Q6 (19b5f) and the engram file (7f46) are different files of the same size;
  whether they are identical is not checked (a hash would tell; possible 20 GB saving).
- `models\qwen4-35b-a3b\trunk40-UD-Q5_K_XL.gguf.prepared.json` is left from the deleted Q5.
- Stored paths: `packs\*\compat-bf16.json` name the trunk by absolute path; `conversions.json` by shard name only;
  `*.prepared.json` hold a size and digest, no path.

## Repo against the PC
All code files on the PC equal the repo (branch servers @ 3fbdfa6). The PC lacks newer test files (deploys do not copy
tests). Added from the PC: icons, serp, samples, skills, retired agents and modes, acceptance package files, and the
stack scripts from D:\Code\_utils (now `stack/`). Work on the repo that is not live: none found beyond tests
(`opencode/apply-config.next.ps1` is on the PC too).
