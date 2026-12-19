"""Why do hard tasks run out of output room? Reruns the tasks that hit the cap with different
reasoning settings, keeps the full reasoning text, and measures how repetitive it is (a loop shows
up as many repeated sentences, and the same chunk recurring at the end).
  ./run.sh (with BENCH_SCRIPT=think_test.py) probe            does the API honour the settings?
  ./run.sh (with BENCH_SCRIPT=think_test.py) run <variant> [task,task]
Results: results/think.jsonl (one line per run, resumable) and results/think/<key>.txt (reasoning).
"""
import json
import os
import re
import sys
import time
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bench  # noqa: E402
import tasks  # noqa: E402

REC = {"temperature": 1.0, "top_p": 0.95, "top_k": 20, "min_p": 0.0, "presence_penalty": 0.0}
VARIANTS = {
    # name: (request extras, max_tokens)
    "base32k": ({}, 32000),                                   # current settings, twice the room
    "rec32k": (REC, 32000),                                   # Qwen's recommended thinking sampling
    "low16k": (dict(REC, chat_template_kwargs={"reasoning_effort": "low"}), 16000),
    "budget16k": (REC, 16000),                                # run with --reasoning-budget set on the server
}
DEFAULT_TASKS = ["h2_template", "w1_bookmarks_api"]
LABEL = os.environ.get("THINK_LABEL", "q4e")


def repetition(text):
    sents = [s.strip() for s in re.split(r"(?<=[.!?])\s+|\n+", text) if len(s.strip()) > 30]
    c = Counter(sents)
    dup = sum(n - 1 for n in c.values() if n > 1)
    tail = text[-3000:]
    chunk = tail[-200:]
    return {"sentences": len(sents), "dup_sentence_frac": round(dup / len(sents), 3) if sents else 0.0,
            "top_repeat": c.most_common(1)[0][1] if c else 0, "tail_chunk_repeats": tail.count(chunk) if len(chunk) == 200 else 0}


def probe():
    model = bench.served_model()
    print("model:", model)
    q = [{"role": "user", "content": "Pick a random 12-digit number. Reply with the number only."}]
    outs = []
    for _ in range(3):
        r, _ = bench.chat(model, q, 2000, {"temperature": 0.0, "top_k": 1})
        outs.append((r["choices"][0]["message"].get("content") or "").strip())
    print("temperature 0, three answers:", outs, "-> honoured" if len(set(outs)) == 1 else "-> NOT honoured (answers differ)")
    q = [{"role": "user", "content": "A train leaves at 09:40 and arrives at 13:05. How long is the trip? Answer briefly."}]
    for name, extra in [("default", {}), ("low", {"chat_template_kwargs": {"reasoning_effort": "low"}}),
                        ("xhigh", {"chat_template_kwargs": {"reasoning_effort": "xhigh"}})]:
        r, w = bench.chat(model, q, 8000, extra)
        m = r["choices"][0]["message"]
        print(f"effort {name:8} reasoning {len(m.get('reasoning_content') or ''):6} chars, {r['usage']['completion_tokens']:5} tokens, {w:5.1f}s")


def run(variant, only):
    extra, max_tokens = VARIANTS[variant]
    model = bench.served_model()
    done = bench.load_done("think.jsonl")
    os.makedirs(os.path.join(bench.RESULTS, "think"), exist_ok=True)
    for t in tasks.TASKS:
        if t["id"] not in only:
            continue
        key = f"{LABEL}|{variant}|{t['id']}|0"
        if key in done:
            continue
        rec = {"key": key, "variant": variant, "task": t["id"], "model": model, "max_tokens": max_tokens, "extra": extra, "ts": time.time()}
        try:
            r, wall = bench.chat(model, [{"role": "user", "content": t["prompt"]}], max_tokens, extra)
            msg = r["choices"][0]["message"]
            content, reasoning = msg.get("content") or "", msg.get("reasoning_content") or ""
            with open(os.path.join(bench.RESULTS, "think", key.replace("|", "_") + ".txt"), "w") as f:
                f.write(reasoning + "\n\n===== ANSWER =====\n\n" + content)
            code = bench.extract_code(content)
            g = bench.grade(t["id"], code)
            rec.update(wall=round(wall), completion_tokens=r["usage"]["completion_tokens"], finish=r["choices"][0].get("finish_reason"),
                       reasoning_chars=len(reasoning), code_chars=len(code or ""), passed=g["passed"], total=g["total"],
                       score=(g["passed"] / g["total"]) if g["total"] else 0.0, **repetition(reasoning))
        except Exception as e:
            rec.update(error=f"{type(e).__name__}: {e}"[:300], score=0.0)
        bench.append("think.jsonl", rec)
        print(json.dumps({k: rec.get(k) for k in ("key", "score", "wall", "completion_tokens", "finish", "reasoning_chars", "dup_sentence_frac", "top_repeat", "tail_chunk_repeats", "error")}), flush=True)


if __name__ == "__main__":
    if sys.argv[1] == "probe":
        probe()
    else:
        run(sys.argv[2], set(sys.argv[3].split(",")) if len(sys.argv) > 3 else set(DEFAULT_TASKS))
