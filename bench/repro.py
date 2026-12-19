"""Sends generation requests and reports success / failure, to reproduce a llama-server crash."""
import json, os, sys, time, urllib.request, urllib.error
KEY = os.environ["UNSLOTH_KEY"]; BASE = "http://127.0.0.1:18888/v1"
def post(body, timeout=900):
    req = urllib.request.Request(BASE + "/chat/completions", data=json.dumps(body).encode(),
        headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json"})
    t = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            d = json.loads(r.read())
            return {"ok": True, "tokens": d["usage"]["completion_tokens"], "s": round(time.time() - t, 1), "finish": d["choices"][0]["finish_reason"]}
    except urllib.error.HTTPError as e:
        return {"ok": False, "code": e.code, "body": e.read().decode()[:160], "s": round(time.time() - t, 1)}
    except Exception as e:
        return {"ok": False, "err": str(e)[:160]}
model = json.loads(urllib.request.urlopen(urllib.request.Request(BASE + "/models", headers={"Authorization": "Bearer " + KEY}), timeout=30).read())["data"]
model = next(m["id"] for m in model if m.get("loaded"))
n = int(sys.argv[1]) if len(sys.argv) > 1 else 3
mt = int(sys.argv[2]) if len(sys.argv) > 2 else 1500
for i in range(n):
    r = post({"model": model, "messages": [{"role": "user", "content": f"[{i}] Write a detailed Python implementation of a binary search tree with insert, delete, search, in-order traversal and docstrings."}], "max_tokens": mt})
    print(i, json.dumps(r), flush=True)
    if not r["ok"]:
        break
