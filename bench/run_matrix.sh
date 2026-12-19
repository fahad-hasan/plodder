#!/bin/zsh
# Loads each benchmark config on the PC and runs a benchmark mode against it.
#   ./run_matrix.sh speed   q38-base q38-ngram ...
#   ./run_matrix.sh quality q38-base qwen4-best ...
#   ./run_matrix.sh concurrency cc-np1 cc-np2 ...   (concurrency.py: K simulated agents)
# Resumable: bench.py skips results already in results/*.jsonl, and a config whose
# results are all present is not even loaded. After each config, Unsloth's placement
# notes and any crash markers are appended to results/events.jsonl.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
MODE="$1"; shift
failed=0
for label in "$@"; do
  cfg="$HERE/configs/$label.json"
  [[ -f "$cfg" ]] || { echo "no config $cfg"; continue; }
  model=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['defaultModel'])" "$cfg")
  # Strata models serve on their own port; run.sh tunnels to it.
  export BENCH_PC_PORT=$(python3 -c "import json,sys; c=json.load(open(sys.argv[1])); m=[x for x in c['models'] if x['id']==c['defaultModel']][0]; print(m.get('port', 8888) if m.get('backend')=='strata' else 8888)" "$cfg")
  if [[ "$MODE" == concurrency ]]; then need=3; f="$HERE/results/concurrency.jsonl"
  elif [[ "$MODE" == speed ]]; then need=8; f="$HERE/results/speed.jsonl"; else need=$(( 2 * $(python3 -c "import sys; sys.path.insert(0, sys.argv[1]); import tasks; print(len(tasks.TASKS))" "$HERE") )); f="$HERE/results/quality.jsonl"; fi
  have=0; [[ -f "$f" ]] && have=$(grep -c "\"key\": \"$label|" "$f" 2>/dev/null || true)
  if (( have >= need )); then echo "== $label: $MODE already complete ($have)"; continue; fi

  echo "== $label: loading $model ($(date +%H:%M:%S))"
  scp -q "$cfg" "pc:D:/Code/_utils/bench/$label.json"
  # Reuse the loaded model when the same config is already running (quality after speed).
  running=$(ssh -o BatchMode=yes pc 'Get-Content D:\Code\_utils\logs\bench-current.txt -ErrorAction SilentlyContinue' | tr -d '\r\n')
  if [[ "$running" != "$label" ]]; then
    ssh -o BatchMode=yes pc "& D:\\Code\\_utils\\start_llm_remote.ps1 -ConfigPath D:\\Code\\_utils\\bench\\$label.json -Model $model -Restart *> \$null; \$c=\$LASTEXITCODE; if (\$c -eq 0) { Set-Content D:\\Code\\_utils\\logs\\bench-current.txt '$label' } else { Remove-Item D:\\Code\\_utils\\logs\\bench-current.txt -ErrorAction SilentlyContinue }; exit \$c"
    rc=$?
    if (( rc != 0 )); then
      echo "== $label: LOAD FAILED (exit $rc)"
      python3 -c "import json,sys,time; print(json.dumps({'label':sys.argv[1],'event':'load_failed','ts':time.time()}))" "$label" >> "$HERE/results/events.jsonl"
      failed=1
      continue
    fi
  fi

  # Each model's own reply limit (outputLimit), so tuned configs (named -tuned, or setting a thinking budget) are measured as deployed.
  export BENCH_MAX_TOKENS=$(python3 -c "import json,sys; c=json.load(open(sys.argv[1])); m=[x for x in c['models'] if x['id']==c['defaultModel']][0]; print(m.get('outputLimit', '') if ('-tuned' in sys.argv[2] or '--reasoning-budget' in m.get('extraArgs', [])) else '')" "$cfg" "$label")
  if [[ "$MODE" == concurrency ]]; then BENCH_SCRIPT=concurrency.py "$HERE/run.sh" --label "$label"
  else "$HERE/run.sh" "$MODE" --label "$label"; fi

  # Placement notes and crash markers from Unsloth's log for this load.
  ssh -o BatchMode=yes pc 'Get-Content D:\Code\_utils\logs\unsloth.out.log | ForEach-Object { try { ($_ | ConvertFrom-Json).event } catch { } } | Where-Object { $_ -match "crash|Reloaded without|offloaded|fits|GPU fit|est\. KV|does not fit|Load mode|experts|n-cpu-moe|layers" -and $_ -notmatch "unused tensor" } | Select-Object -First 25' 2>/dev/null \
    | LC_ALL=C tr -cd '\11\12\15\40-\176' \
    | python3 -c "import json,sys,time; L=[l.strip()[:300] for l in sys.stdin if l.strip()]; print(json.dumps({'label':sys.argv[1],'mode':sys.argv[2],'event':'unsloth_notes','crash':any(('crash' in l.lower()) or ('Reloaded without' in l) for l in L),'notes':L,'ts':time.time()}))" "$label" "$MODE" >> "$HERE/results/events.jsonl"
  tail -1 "$HERE/results/events.jsonl" | python3 -c "import json,sys; d=json.load(sys.stdin); print('   crash:', d['crash']); [print('   note:', n[:160]) for n in d['notes'][:8]]"
done
exit $failed
