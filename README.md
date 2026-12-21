# Plodder

Plodder runs coding jobs on a local model, slowly and steadily. You queue a request on its dashboard: a change
to a game, a bug list, a new page. Plodder runs it as a **chain** of agent steps, for example Planner, then
Coder, then Visual Review, then Coder again, then Judge. Each step is an OpenCode agent. Coders run on your own
GPU; planners, reviewers and judges can run on a cloud model you choose.

It is built for one kind of setup, and this README assumes it:

- **Windows 11** with a local GPU (it was developed on an AMD RX 7800 XT, 16 GB);
- **Strata** serving the local model;
- someone happy to edit one JSON settings file.

There is no Mac or Linux support. Setup is partly manual today (below).

| Part | What it is | Where |
|---|---|---|
| The model | Strata, serving one model at a time | settings in `stack.json`, model files wherever you keep them |
| OpenCode | the coding agents (port 4096; the tailnet too, if `tailscaleServe` is on) | config written from `stack.json` and `opencode\agents.json` |
| The dashboard and queue | the web page on port 4097: Now, Projects, Queue, Stats | `dashboard\` |
| Web search | the agents' search service on port 4098 (Brave Search API) | `serp\` |
| The tray | starts and stops everything, switches models | `stack\plodder.ps1`, built into `data\bin\Plodder.exe` |

Everything you tune is in one file, `stack.json`. Everything that changes while it runs (queue, logs, results,
secrets, speed checks, the settings history) is in `data\`. Git ignores both.

## What you need

- Git for Windows, and Node.js (for the screenshot runner).
- Bun at `%USERPROFILE%\.local\bin\bun.cmd`, and OpenCode 2.5.1 at `%USERPROFILE%\.local\bin\opencode.exe`.
- The Strata desktop app, and a model it can serve (see [Add a model](#add-a-model)).
- Optional:
  - A Brave Search API key: without one, the agents have no web search.
  - An Anthropic or OpenRouter key: the default chains run the Planner, Visual Review and Judge on Claude. Each key file goes in `data\secrets\` (`anthropic.key`, `openrouter.key`; see `cloud-models.json`).
  - Tailscale, to reach the dashboard from your phone.
  - cloudflared, for the dashboard's Share links.

## First run

In PowerShell, in the folder you cloned Plodder into:

1. Make your settings: run `powershell -File stack\stack.ps1 -Action List` once. That copies `stack.example.json` to
   `stack.json`. Then edit `stack.json`:
   - `projectsRoot`: the folder whose subfolders are your projects;
   - `models`: your Strata presets (see [Add a model](#add-a-model));
   - `defaultModel`.
2. Install the screenshot runner: `cd acceptance; npm ci; npx playwright install chromium; cd ..`
3. Write OpenCode's config: `powershell -File opencode\apply-config.ps1`
4. Install the tray app and its tasks: `powershell -File stack\install.ps1`
5. Start the model and OpenCode: `powershell -File stack\stack.ps1 -Action Start -AutoStartAtLogon`
6. Not scripted yet: the services the tray expects as scheduled tasks. Register each one to run at logon, not
   elevated, as `powershell -NoProfile -ExecutionPolicy Bypass -File <script>`:

   | Task | Script |
   |---|---|
   | `HarnessDashboard` | `dashboard\start.ps1` |
   | `PlodderQueue` | `dashboard\start-queue.ps1` |
   | `HarnessSerp` | `serp\start.ps1` (key: `BRAVE_API_KEY=...` in `data\.env`) |

7. Open http://127.0.0.1:4097, pick a project, and add a task.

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
   model's `name` (the label shown everywhere), `context`, `projectsRoot`, and the per-agent `agents` entries.
2. Save, then **Restart model** in the tray. Restart loads `defaultModel`, so a changed default goes live too. From a
   terminal in the Plodder folder: `powershell -File stack\stack.ps1 -Action Restart`

A mistake (a misspelt key, a bad value) changes nothing. The tray and the dashboard show one line per problem
(`stack.json has a problem: Edit settings`), and the running model keeps going. To check the file without
restarting anything: `powershell -File stack\stack.ps1 -Action List`

Other `stack.ps1` actions: `-Action Status`, `-Action Stop`, `-Action Start -Model <id>` (ids are in `stack.json`).

Restart the model only while the queue is idle. Pause the queue on the dashboard first.

A changed `projectsRoot` needs a dashboard restart: `Stop-ScheduledTask HarnessDashboard`, then
`Start-ScheduledTask HarnessDashboard`.

## Undo a setting

Each Start or Restart that finds `stack.json` changed records it in its own small git repo, `data\settings.git`,
with a message that names the changed keys. No git setup is needed. To go back, in the Plodder folder:

```
git --git-dir data\settings.git --work-tree . log --oneline
git --git-dir data\settings.git --work-tree . checkout <commit> -- stack.json
```

and **Restart model**.

## The model files

Keep models wherever you like: each entry in `stack.json` names its `folder`. On the development PC they live in
`D:\Models`, one folder per model, each with a `MODEL.md` that lists its files, and a Windows Defender path
exclusion keeps model reads from being scanned. Their move there from `D:\LLM Models` (2026-12-20) is recorded in
`data\models-moves.json`; `powershell -File stack\models.ps1 -Undo` puts it back (stop the model first).

## Add a model

Stop the model first (**Stop stack**). Strata's command is the desktop app's CLI (not the older one under
`%LOCALAPPDATA%\Strata\terminal`, which the app does not update):

```
. .\stack\Paths.ps1; $strata = Get-StrataCmd
```

1. Download it: `powershell -File stack\download_model.ps1 -Repo <org/repo> -Variant <quant>`.
   `download_model.ps1 -Status` shows progress. Once a model has an entry with a `folder`, `-Model <id>`
   downloads straight into that folder.
2. See what Strata makes of it (changes nothing): `& $strata scan <model folder>`
3. Let Strata set it up as a preset. Add it to `stack\presets.ps1`: an entry in its table and its `-Preset` list.
   `model` names the layout Strata knows that the files match; `& $strata launch --help` lists them.
   - Run `powershell -File stack\presets.ps1 -Preset <name> -Plan` to see what Strata would do, then run it again
     without `-Plan` to set it up.
   - Strata chooses the engine, drafting and memory plan. The script adds the development PC's tunings through
     Strata's own `--set` (VRAM reserve, RAM headroom; the script says why). Check them for your card.
   - Setting up also starts the model: stop it with `& $strata launch --stop --preset <name>`.
   - Never edit Strata's launch files by hand.
   - If Strata wants its own file names, make hard links under those names in a `strata-names\` folder and point
     the preset at that folder. Strata finds the picture reader (`mmproj-*.gguf`) in the same folder.
4. Add an entry to `models` in `stack.json`. Copy an existing one, set `id`, `name` and `folder`, and set
   `strataBase` to `launch-<preset name>`.
   After a Strata update, run `presets.ps1` again for each model, then Restart.
5. **Activate** it in the tray, then run a Speed check.

`& $strata models list` shows the models Strata knows and whether their files are present.

## Logs

**Open logs** in the tray opens `data\logs`:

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
powershell -File bench\run.ps1 -Suite speed -Label <name>
```

It measures the running model and names it in the results. Run it only when no queue job is working; the tray
asks first if one is. It prints `pp8k <n> tg_edit <n>` (prompt and generation tokens per second), and results go
in `data\bench\`. On the development PC (RX 7800 XT 16 GB, 2026-12-20, Strata presets, app 0.2.35):

| Model | pp8k | pp24k | tg_code | tg_edit |
|---|---|---|---|---|
| Qwen4 TC IQ3_XXS | about 1500 | about 1520 | about 140 | about 240 |
| Qwen4 TC Q6_K | about 1300-1540 | about 1560 | about 85-94 | about 140 |

The first run after a model starts is slower. Long prompts depend on free RAM: Strata sizes its RAM copy of the
experts from the RAM Windows reports free at start. So every model start first empties programs' working sets
(`stack\trim.ps1`, through the task `PlodderTrim`), and the stack log shows
`RAM: working sets emptied, available X -> Y GB`. If it says `RAM: trim skipped`, run `stack\install.ps1` again.

`-Suite full` also runs the quality suite (11 tasks x 2, about 13 minutes on the IQ3). It runs the model's
answers against hidden tests as plain Python. Its tests: `py -3 -B bench\test\test_grade.py`.

## Agents and Plodder's own files

Agents work inside the project folder; Plodder's own folder is not theirs. Around every coder, reviewer and judge
turn (and the shot taker's), the chain notes the state of the Plodder checkout, and afterwards:

- **put back:** tracked files changed, deleted, renamed or staged during the turn, and the generated agent prompts
  (`opencode\generated\`, `opencode\local-effort.json`). The changed versions are kept in the chain's folder,
  `<project>\.harness\chains\<task>\`.
- **only reported:** new files (unstaged if staged, never deleted), commits, `stack.json` (you may edit it from the
  tray while a job runs), and anything under `data\`.

The queue log names what changed. The put-back also undoes your own edits to tracked Plodder files made during a
turn, so edit Plodder while the queue is idle or paused. The Planner step is not checked.

## Updating

`git pull` in the Plodder folder, with the queue idle. Then run `opencode\apply-config.ps1` and **Restart model**
if `opencode\` changed, and restart `HarnessDashboard` if `dashboard\` changed. A pull never touches your
`stack.json`. If you change a tracked file yourself, commit it, or the pull stops rather than overwrite it.

## License

MIT, see [LICENSE](LICENSE).
