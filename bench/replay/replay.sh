#!/bin/zsh
# Task replay benchmark driver (plans/local-harness.md "Task replay benchmark"). For each bench config label:
# load it on the PC, rebuild racer run 4 just before t8, build t8 with the harness, collect time and quality.
#   bench/replay/replay.sh vk-live vk-eff-low vk-eff-xhigh      (REPLAY_N=2 for a second sample)
# Resumable: a label whose result is in results/replay.jsonl is skipped; a replay that is already running or
# finished is picked up rather than started again. Restores the deployed coder at the end.
set -u
B="$(cd "$(dirname "$0")/.." && pwd)"; HERE="$B/replay"
N=${REPLAY_N:-1}; OUT="$B/results/replay.jsonl"; mkdir -p "$B/results/replay"
pcs() { ssh -o BatchMode=yes -o ServerAliveInterval=30 pc "$@" 2>&1 | LC_ALL=C tr -cd '\11\12\15\40-\176'; }
scp -q "$HERE/replay.ps1" pc:D:/Code/_utils/replay/replay.ps1 || exit 1
rc=0
for label in "$@"; do
  key="t8|$label|$N"
  if [[ -f "$OUT" ]] && grep -q "\"key\": \"$key\"" "$OUT"; then echo "== $key: done already"; continue; fi
  st=$(pcs "powershell -File D:\\Code\\_utils\\replay\\replay.ps1 -State -Label $label -N $N" | tr -d '\r')
  if [[ "$st" != *"|done" && "$st" != *"|failed" && "$st" != Running* ]]; then
    if [[ -n "$(echo "$st" | cut -d'|' -f2)" ]]; then echo "== $key: an unfinished replay folder exists ($st); not starting over it"; rc=1; continue; fi
    cfg="$B/configs/$label.json"; [[ -f "$cfg" ]] || { echo "no config $cfg"; rc=1; continue; }
    running=$(pcs 'Get-Content D:\Code\_utils\logs\bench-current.txt -ErrorAction SilentlyContinue' | tr -d '\r\n')
    if [[ "$running" != "$label" ]]; then
      echo "== $key: loading $label ($(date +%H:%M:%S))"
      scp -q "$cfg" "pc:D:/Code/_utils/bench/$label.json"
      pcs "& D:\\Code\\_utils\\start_llm_remote.ps1 -ConfigPath D:\\Code\\_utils\\bench\\$label.json -Model qwen4-35b-a3b -Restart *> \$null; \$c=\$LASTEXITCODE; if (\$c -eq 0) { Set-Content D:\\Code\\_utils\\logs\\bench-current.txt $label }; exit \$c" || { echo "== $key: LOAD FAILED"; rc=1; continue; }
    fi
    echo "== $key: starting ($(date +%H:%M:%S))"
    pcs "powershell -File D:\\Code\\_utils\\replay\\replay.ps1 -Start -Label $label -N $N" || { rc=1; continue; }
    sleep 20
  fi
  t0=$(date +%s)
  while true; do
    st=$(pcs "powershell -File D:\\Code\\_utils\\replay\\replay.ps1 -State -Label $label -N $N" | tr -d '\r')
    [[ "$st" == Running* ]] || break
    (( $(date +%s) - t0 > 4 * 3600 )) && { echo "== $key: still running after 4 h, stopping"; pcs 'Stop-ScheduledTask HarnessReplay'; break; }
    sleep 60
  done
  run=$(echo "$st" | cut -d'|' -f2); outcome=$(echo "$st" | cut -d'|' -f3)
  echo "== $key: finished ($outcome, run $run) $(date +%H:%M:%S)"
  q=$(pcs "powershell -File D:\\Code\\_utils\\replay\\replay.ps1 -Collect -Label $label -N $N" | tr -d '\r' | grep '^{' | tail -1)
  proj="replay-t8-$label-$N"
  pcs "curl.exe -s \"http://127.0.0.1:4097/api/run?project=$proj&id=$run\"" > "$B/results/replay/$label-$N-run.json"
  pcs "Get-Content D:\\Code\\$proj\\.harness\\runs\\$run\\events.jsonl" > "$B/results/replay/$label-$N-events.jsonl"
  python3 "$HERE/summarize.py" "$key" "$label" "$outcome" "$B/results/replay/$label-$N-run.json" "$B/results/replay/$label-$N-events.jsonl" "${q:-{\}}" | tee -a "$OUT" || rc=1
done
echo "== restoring the deployed coder $(date +%H:%M:%S)"
pcs '& D:\Code\_utils\start_llm_remote.ps1 -Model qwen4-35b-a3b -Restart *> $null; $c = $LASTEXITCODE; Remove-Item D:\Code\_utils\logs\bench-current.txt -ErrorAction SilentlyContinue; "restore exit $c"; exit $c'
echo "== done $(date +%H:%M:%S) rc=$rc"
exit $rc
