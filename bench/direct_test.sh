#!/bin/zsh
# Restart the direct llama-server on the PC with extra flags, then run 3 x 1500-token generations.
EXTRA="$1"; ENVSPEC="${2:-}"
ssh -o BatchMode=yes pc "powershell -NoProfile -ExecutionPolicy Bypass -File D:\\Code\\_utils\\logs\\run-direct-task.ps1 -Extra '$EXTRA' -EnvSpec '$ENVSPEC'" 2>&1 | LC_ALL=C tr -cd '\11\12\15\40-\176'
python3 -B - "$EXTRA $ENVSPEC" <<'PY'
import json, sys, time, urllib.request
ok = 0
for i in range(3):
    body = {"model": "qwen4-direct", "max_tokens": 1500, "messages": [{"role": "user", "content": f"[{time.time()}] Write a detailed Python implementation of a binary search tree with insert, delete, search, in-order traversal and docstrings."}]}
    req = urllib.request.Request("http://127.0.0.1:18890/v1/chat/completions", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    t = time.time()
    try:
        d = json.loads(urllib.request.urlopen(req, timeout=900).read()); ok += 1
        print(f"  {i} ok {d['usage']['completion_tokens']} tok {time.time()-t:.0f}s tg={d.get('timings',{}).get('predicted_per_second',0):.1f}", flush=True)
    except Exception as e:
        print(f"  {i} FAIL {str(e)[:80]} {time.time()-t:.0f}s", flush=True); break
rec = {"extra": sys.argv[1], "ok": ok, "stable": ok == 3, "ts": time.time()}
open(__import__("os").environ.get("BENCH_RESULTS", "results") + "/direct.jsonl", "a").write(json.dumps(rec) + "\n")
print("  =>", "STABLE" if ok == 3 else "CRASH")
PY
