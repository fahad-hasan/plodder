#!/bin/zsh
# For each config: load it on the PC, run 3 x 1500-token generations, record pass/fail.
HERE="$(cd "$(dirname "$0")" && pwd)"
export UNSLOTH_KEY="$(ssh -o BatchMode=yes pc '(Get-Content (Get-ChildItem $env:USERPROFILE\.unsloth\studio\auth -Force -Filter ".cli_api_key_cli*" | Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName -Raw).Trim()' | tr -d '\r\n')"
for label in "$@"; do
  grep -q "\"label\": \"$label\"" "$HERE/results/stability.jsonl" 2>/dev/null && { echo "== $label already tested"; continue; }
  model=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['defaultModel'])" "$HERE/configs/$label.json")
  scp -q "$HERE/configs/$label.json" "pc:D:/Code/_utils/bench/$label.json"
  echo "== $label: loading ($(date +%H:%M:%S))"
  ssh -o BatchMode=yes pc "& D:\\Code\\_utils\\start_llm_remote.ps1 -ConfigPath D:\\Code\\_utils\\bench\\$label.json -Model $model -Restart *> \$null; if (\$LASTEXITCODE -eq 0) { Set-Content D:\\Code\\_utils\\logs\\bench-current.txt '$label' }; exit \$LASTEXITCODE" || { echo "   load failed"; echo "{\"label\": \"$label\", \"load_failed\": true}" >> "$HERE/results/stability.jsonl"; continue; }
  out=$(python3 -B "$HERE/repro.py" 3 1500 2>&1); echo "$out" | sed 's/^/   /'
  python3 -c "import json,sys; L=[l for l in sys.argv[2].splitlines() if l[:1].isdigit()]; ok=sum('\"ok\": true' in l for l in L); print(json.dumps({'label':sys.argv[1],'ok':ok,'runs':len(L),'stable':ok==3,'lines':L}))" "$label" "$out" >> "$HERE/results/stability.jsonl"
done
