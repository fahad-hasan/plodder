"""Speed at context depth: one long unique prompt (~N k tokens), then a short generated answer.

  ./run.sh-style env (BENCH_BASE, UNSLOTH_KEY), then:
  BENCH_SCRIPT=depth.py ./run.sh --label <label> [--ktokens 60] [--reps 2]

Appends to results/depth.jsonl (key label|depth<N>k|rep); a rerun skips what is there.
Reads prompt and generation speed from the server's own timings (llama.cpp / Strata).
"""
import argparse
import json
import os
import random
import sys

sys.argv, _args = sys.argv[:1], sys.argv[1:]   # bench.py parses nothing at import; keep our args
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import bench  # noqa: E402

p = argparse.ArgumentParser()
p.add_argument("--label", required=True)
p.add_argument("--ktokens", type=int, default=60)
p.add_argument("--reps", type=int, default=2)
a = p.parse_args(_args)

SRC = open(os.path.join(HERE, "tasks.py")).read() + open(os.path.join(HERE, "reference", "solutions.py")).read()
CHARS = a.ktokens * 1000 * 3   # ~3 characters per token, as bench.py's filler
model = bench.served_model()
done = bench.load_done("depth.jsonl")
for rep in range(a.reps):
    key = f"{a.label}|depth{a.ktokens}k|{rep}"
    if key in done:
        continue
    nonce = random.randrange(10**9)
    text = (SRC * (CHARS // len(SRC) + 1))[:CHARS]
    msgs = [{"role": "user", "content": f"[{nonce}]\n{text}\n\nIn about 300 words, describe what the code above does."}]
    rec = {"key": key, "label": a.label, "test": f"depth{a.ktokens}k", "rep": rep, "model": model}
    try:
        r, wall = bench.chat(model, msgs, 600)
        u, tm = r.get("usage", {}), r.get("timings") or {}
        rec.update(wall=wall, prompt_tokens=u.get("prompt_tokens"), completion_tokens=u.get("completion_tokens"),
                   pp_tps=tm.get("prompt_per_second"), tg_tps=tm.get("predicted_per_second"), timings=tm,
                   finish=r["choices"][0].get("finish_reason"))
    except Exception as e:
        rec["error"] = f"{type(e).__name__}: {e}"[:300]
    bench.append("depth.jsonl", rec)
    print(json.dumps({k: rec.get(k) for k in ("key", "prompt_tokens", "pp_tps", "tg_tps", "completion_tokens", "wall", "error")}), flush=True)
