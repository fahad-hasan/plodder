# Plodder on this PC

Plodder runs coding jobs on a local model. On this PC it is four things, all started from this folder,
`D:\Code\plodder`:

| Part | What it is | Where |
|---|---|---|
| The model | Strata serving one model at a time on port 8890 | files in `D:\Models` |
| OpenCode | the coding agents, on port 4096 (and the tailnet, if `tailscaleServe` is on) | config written from `stack.json` |
| The dashboard and queue | the web page on port 4097: Now, Projects, Queue, Stats | `dashboard\` |
| Web search | the agents' search service on port 4098 | `serp\` |

Everything you tune is in one file, `stack.json`. Everything that changes while it runs (queue, logs, results,
secrets, speed checks) is in `data\`, which git ignores.

## The tray and the dashboard

The Plodder icon in the tray starts at logon (scheduled task `Plodder`). Its menu:

- the models: the default is marked `(active)`, with a tick while it is loaded; **Activate** another makes it the
  default and loads it (if that load fails, the old default is put back)
- **Restart model**, **Stop stack**, **Start everything** (whatever is down of: model, OpenCode, web search, dashboard)
- **Open dashboard**, **Edit settings (stack.json)**, **Open README**, **Open logs**
- **Speed check** (below)

Double-click the icon to open the dashboard. Plodder also has a Start menu and a desktop shortcut.

## Change a setting

1. **Edit settings (stack.json)** in the tray. Every key is explained in the file's `_notes`. The usual ones are a
   model's `name` (the label shown everywhere), `effort` (`low`, `high`, `xhigh`), `context`, `drafter`, and the
   per-agent `agents` entries.
2. Save, then **Restart model** in the tray. Restart loads `defaultModel`, so a changed default goes live too. From a terminal:
   `powershell -File D:\Code\plodder\stack\stack.ps1 -Action Restart`

A mistake (a misspelt key, a bad value) changes nothing. The tray and the dashboard show one line per problem
(`stack.json has a problem: Edit settings`), and the running model keeps going. To check the file without
restarting anything: `powershell -File D:\Code\plodder\stack\stack.ps1 -Action List`

Other `stack.ps1` actions: `-Action Status`, `-Action Stop`, `-Action Start -Model <id>` (ids are in `stack.json`).

Restart the model only while the queue is idle. Pause the queue on the dashboard first.

## Undo a setting

Each Start or Restart that finds `stack.json` changed commits it in git, with a message that names the changed keys.
This needs a git identity in this folder. One isn't set yet, so set it once:

```
git -C D:\Code\plodder config user.name "<your name>"
git -C D:\Code\plodder config user.email "<your email>"
```

Then, to go back:

```
git -C D:\Code\plodder log --oneline -- stack.json
git -C D:\Code\plodder checkout <commit> -- stack.json
```

and **Restart model**.

## The model files

```
D:\Models\
  Qwen4_ThinkingCap_Q6_K\       the Q6_K's GGUF parts; strata-names\ holds the same files under Strata's names
  Qwen4_ThinkingCap_IQ3_XXS\    the IQ3_XXS; strata-names\ part 2 is the engram file under Strata's name
  Qwen4_Engram_Q8_0\            the engram table both models load
  Qwen4_Vision_F16\             mmproj (image input)
  Qwen4_MTP\                    MTP draft files from the Q5 era
  _strata\                      Strata's data folder: packs, prepared trunks, expert profiles, the DFlash2 drafter
  _cache\                       download caches; safe to empty
```

Each folder has a `MODEL.md` that lists its files and what uses them. Several large files have two names (hard links),
so they take their space once. Windows Defender skips `D:\Models` (a path exclusion), so model reads aren't
scanned.

The move from `D:\LLM Models` (2026-12-20) is recorded in `data\models-moves.json`.
`powershell -File D:\Code\plodder\stack\models.ps1 -Undo` puts every file and the Defender exclusion back, and puts
the old paths back into every setting it rewrote; a setting changed since the move keeps that change. The files no
model used were deleted on 2026-12-20 (`_unused`). Stop the model first.

## Add a model

Stop the model first (**Stop stack**). Strata's command is the desktop app's CLI (not the older one under
`%LOCALAPPDATA%\Strata\terminal`, which the app does not update):

```
. D:\Code\plodder\stack\Paths.ps1; $strata = Get-StrataCmd
```

1. Download into `D:\Models`:
   `powershell -File D:\Code\plodder\stack\download_model.ps1 -Repo <org/repo> -Variant <quant>`.
   The files land in `D:\Models\<repo name>`; rename the folder to say what the model is
   (`Qwen4_<Name>_<Quant>`). `download_model.ps1 -Status` shows progress. Once a model has an entry with a
   `folder`, `-Model <id>` downloads straight into that folder.
2. See what Strata makes of it (changes nothing): `& $strata scan D:\Models\<folder>`
3. Let Strata set it up as a preset: add it to `stack\presets.ps1` (an entry in its table and its `-Preset` list; `model` names the layout
   Strata knows that the files match, `& $strata launch --help` lists them) and run
   `powershell -File D:\Code\plodder\stack\presets.ps1 -Preset <name> -Plan` to see what Strata would do, then
   without `-Plan` to set it up. Strata chooses the engine, drafting and memory plan; the script adds this PC's
   tunings through Strata's own `--set` (VRAM reserve, RAM headroom; why is in the script). Setting up also starts
   it: stop it with `& $strata launch --stop --preset <name>`. Never edit Strata's launch files by hand.
   If Strata wants its own file names, make hard links under those names in a `strata-names\` folder (both
   models' folders do this) and point the preset at that folder. Strata finds the picture reader (`mmproj-*.gguf`)
   in the same folder.
4. Add an entry to `models` in `stack.json`. Copy an existing one, set `id`, `name` and `folder`, and set
   `strataBase` to `launch-<preset name>`.
   After a Strata update, run `presets.ps1` again for each model, then Restart.
5. **Activate** it in the tray, then run a Speed check.

`& $strata models list` shows the models Strata knows and whether their files are present.

## Logs

**Open logs** in the tray opens `D:\Code\plodder\data\logs`:

| File | What writes it |
|---|---|
| `llm-stack.log` | every Start, Restart and Stop of the model, OpenCode and Tailscale serve |
| `tray-last-action.log` | the tray's last action, in full |
| `dashboard.log`, `queue.log`, `serp.log` | the dashboard, the queue runner, web search |
| `download.log` | `download_model.ps1` |

Strata's own engine log for a model: `%LOCALAPPDATA%\Strata\launch\<launch file name>.engine.log`.

## Speed check

**Speed check** in the tray, or:

```
powershell -File D:\Code\plodder\bench\run.ps1 -Suite speed -Label <name>
```

It measures the model that is running and names it in the results (run it only when no queue job is working; the tray asks first if one is) and prints `pp8k <n> tg_edit <n>` (prompt and generation tokens per second). Results
go in `data\bench\`. What to expect (2026-12-20, Strata presets, app 0.2.35):

| Model | pp8k | pp24k | tg_code | tg_edit |
|---|---|---|---|---|
| Qwen4 TC IQ3_XXS | about 1500 | about 1520 | about 140 | about 240 |
| Qwen4 TC Q6_K | about 1300-1540 | about 1560 | about 85-94 | about 140 |

The first run after a model starts is slower. The Q6's long prompts depend on RAM: Strata sizes its RAM copy of the
experts from the RAM Windows reports free at start, and programs' working sets grow the longer the PC stays up. So
every model start first empties them (`stack\trim.ps1`, through the task `PlodderTrim`; the stack log shows
`RAM: working sets emptied, available X -> Y GB`). Without it, after a week of uptime, the Q6 read 24k prompts at
800-900. If the log says `RAM: trim skipped`, run `stack\install.ps1` again. `-Suite full` also runs the quality suite (11 tasks x 2, about 13 minutes on the IQ3) and takes much longer. It runs
the model's answers against hidden tests: on the PC as plain Python, as every queue job already runs the model's code
there (on a Mac inside `sandbox-exec`). Its tests: `py -3 -B bench\test\test_grade.py`.

## How changes arrive

The assistant works on the Mac. It sends its commits to this folder as a git bundle, fast-forwards the branch
(`git merge --ff-only`), and restarts only what changed, with the queue idle. If you change a file here, commit it.
An uncommitted change to a file the assistant also changed stops the fast-forward, and nothing is overwritten.
`git -C D:\Code\plodder log` shows what arrived and when.

---
Checked on the PC against commit b92e1d9, 2026-12-20.
