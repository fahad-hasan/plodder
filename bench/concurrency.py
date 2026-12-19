"""Agent-loop concurrency test: does serving several agents at once get more work done per hour?

Simulates K agents. Each has its own large context (a code file, ~CTX_CHARS), and takes TURNS turns of:
send the whole conversation, get a reply (capped at GEN_TOKENS), then "run a tool" for TOOL_S seconds
(append a fake tool result). While one agent runs its tool, another can use the model.

  ./run.sh (with BENCH_SCRIPT=concurrency.py) --label <config> [--agents 1,2,3]

Per request it records wall time, tokens generated, and how much of the prompt the server had cached
(timings.cache_n / prompt_n, or usage.prompt_tokens_details.cached_tokens). Per scenario: total wall,
generated tokens per second of wall (the throughput that matters), and prompt tokens re-read.
Results: results/concurrency.jsonl, one line per scenario (resumable by label + agents).
"""
import argparse
import json
import os
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bench  # noqa: E402

TURNS = int(os.environ.get("CC_TURNS", 6))
TOOL_S = float(os.environ.get("CC_TOOL_S", 8))
GEN_TOKENS = int(os.environ.get("CC_GEN", 500))
CTX_CHARS = int(os.environ.get("CC_CTX_CHARS", 45000))   # ~15k tokens of context per agent
# Thinking off keeps every turn's output the same size, so configs compare on serving, not on reasoning length.
EXTRA = {"chat_template_kwargs": {"reasoning_effort": "off"}}   # Qwen4 template: enable_thinking=False conflicts with effort high (HTTP 500)


def agent(idx, model, out, t0):
    src = (bench._SRC * (CTX_CHARS // len(bench._SRC) + 1))[:CTX_CHARS]
    msgs = [{"role": "system", "content": f"You are coding agent #{idx} (session {t0:.0f}-{idx}). Be concise."},
            {"role": "user", "content": "Here is the module you are working on:\n```python\n" + src + "\n```\n"
             "Review it one function at a time. Each turn, pick the next function, name one concrete improvement, and show the changed code."}]
    for turn in range(TURNS):
        rec = {"agent": idx, "turn": turn, "start": time.time() - t0}
        try:
            r, wall = bench.chat(model, msgs, GEN_TOKENS, EXTRA)
            m = r["choices"][0]["message"]
            u = r.get("usage", {}) or {}
            tm = r.get("timings") or {}
            cached = tm.get("cache_n")
            if cached is None:
                cached = ((u.get("prompt_tokens_details") or {}).get("cached_tokens"))
            rec.update(wall=round(wall, 2), prompt_tokens=u.get("prompt_tokens"), completion_tokens=u.get("completion_tokens"),
                       cached=cached, prompt_n=tm.get("prompt_n"), prompt_ms=tm.get("prompt_ms"), finish=r["choices"][0].get("finish_reason"))
            msgs.append({"role": "assistant", "content": m.get("content") or "(no content)"})
        except Exception as e:
            rec["error"] = f"{type(e).__name__}: {e}"[:200]
            msgs.append({"role": "assistant", "content": "(error)"})
        out.append(rec)
        if turn < TURNS - 1:
            time.sleep(TOOL_S)   # the tool runs; the model is free for other agents
            msgs.append({"role": "user", "content": f"Tool result (turn {turn}): tests passed, 0 failures. Continue with the next function."})


def scenario(label, k, model):
    out, t0 = [], time.time()
    ths = [threading.Thread(target=agent, args=(i, model, out, t0)) for i in range(k)]
    for t in ths:
        t.start()
    for t in ths:
        t.join()
    wall = time.time() - t0
    gen = sum(r.get("completion_tokens") or 0 for r in out)
    reread = sum((r.get("prompt_tokens") or 0) - (r.get("cached") or 0) for r in out if r.get("cached") is not None)
    return {"key": f"{label}|agents{k}", "label": label, "agents": k, "turns": TURNS, "tool_s": TOOL_S, "gen_tokens_cap": GEN_TOKENS,
            "wall": round(wall, 1), "generated": gen, "gen_per_wall_s": round(gen / wall, 2),
            "prompt_reread_tokens": reread if any(r.get("cached") is not None for r in out) else None,
            "errors": sum(1 for r in out if r.get("error")),
            "mean_request_wall": round(sum(r.get("wall") or 0 for r in out) / max(1, len(out)), 2),
            "requests": sorted(out, key=lambda r: r["start"]), "ts": time.time()}


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--label", required=True)
    ap.add_argument("--agents", default="1,2,3")
    a = ap.parse_args()
    model = bench.served_model()
    done = bench.load_done("concurrency.jsonl")
    for k in [int(x) for x in a.agents.split(",")]:
        key = f"{a.label}|agents{k}"
        if key in done:
            continue
        rec = scenario(a.label, k, model)
        bench.append("concurrency.jsonl", rec)
        print(json.dumps({x: rec[x] for x in ("key", "wall", "generated", "gen_per_wall_s", "prompt_reread_tokens", "mean_request_wall", "errors")}), flush=True)
