"""Benchmark client for the local LLM stack on the Windows PC.

Talks to Unsloth's OpenAI-compatible API through an SSH tunnel (localhost:18888 ->
PC 127.0.0.1:8888). The API key comes from the UNSLOTH_KEY environment variable.

  python3 bench.py speed   --label <config-label>
  python3 bench.py quality --label <config-label> [--samples 2] [--tasks t1_duration,t2_lru]
  python3 bench.py report

Every result is appended to results/*.jsonl as soon as it is produced, and a rerun skips
what is already there (key: label + test + rep/sample), so an interrupted run resumes.
"""
import argparse
import json
import os
import random
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
RESULTS = os.environ.get("BENCH_RESULTS") or os.path.join(HERE, "results")   # bench/run.ps1 points it at data\bench\runs\<run>
BASE = os.environ.get("BENCH_BASE", "http://127.0.0.1:18888/v1")
KEY = os.environ.get("UNSLOTH_KEY", "")
os.makedirs(RESULTS, exist_ok=True)
sys.path.insert(0, HERE)
import tasks  # noqa: E402


def api(path, body=None, timeout=1800):
    req = urllib.request.Request(BASE + path, method="POST" if body is not None else "GET",
                                 headers={"Authorization": f"Bearer {KEY}", "Content-Type": "application/json"},
                                 data=json.dumps(body).encode() if body is not None else None)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())


def served_model():
    # Unsloth lists every cached model; the one serving requests has loaded: true.
    # Right after a load the API can lag llama-server by a few seconds, so wait for it.
    # Strata (and plain llama-server) list just the one model they serve, with no loaded flag.
    if os.environ.get("BENCH_MODEL"):
        return os.environ["BENCH_MODEL"]
    for _ in range(36):
        data = api("/models")["data"]
        loaded = [m["id"] for m in data if m.get("loaded") or (m.get("status") or {}).get("value") == "loaded"]
        if loaded:
            return loaded[0]
        if len(data) == 1 and "loaded" not in data[0] and "status" not in data[0]:
            return data[0]["id"]
        time.sleep(5)
    raise RuntimeError("no loaded model in /v1/models after 3 minutes")


def load_done(fname):
    done = set()
    p = os.path.join(RESULTS, fname)
    if os.path.exists(p):
        for line in open(p, encoding="utf-8"):
            try:
                done.add(json.loads(line)["key"])
            except Exception:
                pass
    return done


def append(fname, rec):
    with open(os.path.join(RESULTS, fname), "a", encoding="utf-8") as f:
        f.write(json.dumps(rec) + "\n")


def chat(model, messages, max_tokens, extra=None):
    body = {"model": model, "messages": messages, "max_tokens": max_tokens, "stream": False}
    # BENCH_EFFORT: send reasoning_effort per request (Strata uses it over the profile's default effort).
    if os.environ.get("BENCH_EFFORT"):
        body["reasoning_effort"] = os.environ["BENCH_EFFORT"]
    body.update(extra or {})
    t0 = time.time()
    r = api("/chat/completions", body)
    wall = time.time() - t0
    return r, wall


# ------------------------------------------------------------------ speed
# Filler text for the prompt tests, cut to a fixed length so the prompt size does not move when
# tasks.py grows (it tripled on 12-05 and pushed "pp24k" to 67k tokens, past a 64k context).
# ~3 characters per token: PP8K_CHARS ~8k tokens, PP24K_CHARS ~24k tokens.
_SRC = open(os.path.join(HERE, "tasks.py"), encoding="utf-8").read()
PP8K_CHARS, PP24K_CHARS = 24000, 72000
FILLER = (_SRC * (PP24K_CHARS // len(_SRC) + 1))[:PP24K_CHARS]
EDIT_SRC = open(os.path.join(HERE, "reference", "solutions.py"), encoding="utf-8").read()


def speed(label, reps):
    model = served_model()
    done = load_done("speed.jsonl")
    tests = [
        # prompt processing: a long unique prompt, 1 output token
        ("pp8k", lambda nonce: ([{"role": "user", "content": f"[{nonce}]\n" + FILLER[:PP8K_CHARS] + "\nSay OK."}], 1)),
        ("pp24k", lambda nonce: ([{"role": "user", "content": f"[{nonce}]\n" + FILLER + "\nSay OK."}], 1)),
        # generation: short prompt, long code answer
        # repetitive generation, like an agent rewriting a file: where speculative decoding helps most
        ("tg_edit", lambda nonce: ([{"role": "user", "content": f"[{nonce}] Return this Python file in full, unchanged except that the function "
                                       "`evaluate` is renamed to `eval_expr` (definition and every use). Output only the code in one block.\n\n```python\n"
                                       + EDIT_SRC + "\n```"}], 2600)),
        ("tg_code", lambda nonce: ([{"role": "user", "content": f"[{nonce}] Write a complete Python module for a command-line todo app "
                                       "with add, list, done and delete commands, JSON file storage, argparse, docstrings and type hints."}], 700)),
    ]
    for name, mk in tests:
        for rep in range(reps):
            key = f"{label}|{name}|{rep}"
            if key in done:
                continue
            msgs, mt = mk(random.randrange(10**9))
            rec = {"key": key, "label": label, "test": name, "rep": rep, "model": model, "ts": time.time()}
            try:
                r, wall = chat(model, msgs, mt)
                u = r.get("usage", {})
                tm = r.get("timings") or {}
                rec.update(wall=wall, prompt_tokens=u.get("prompt_tokens"), completion_tokens=u.get("completion_tokens"),
                           timings=tm, finish=r["choices"][0].get("finish_reason"))
                if name.startswith("pp"):
                    rec["pp_tps"] = tm.get("prompt_per_second") or (u.get("prompt_tokens", 0) / wall)
                else:
                    rec["tg_tps"] = tm.get("predicted_per_second") or (u.get("completion_tokens", 0) / wall)
            except Exception as e:
                rec["error"] = f"{type(e).__name__}: {e}"[:300]
            append("speed.jsonl", rec)
            print(json.dumps({k: rec.get(k) for k in ("key", "pp_tps", "tg_tps", "wall", "prompt_tokens", "completion_tokens", "error")}), flush=True)


# ------------------------------------------------------------------ quality
SANDBOX = """(version 1)
(allow default)
(deny network*)
(deny file-write*)
(allow file-write* (subpath "{d}") (literal "/dev/null") (literal "/dev/tty"))
"""


def extract_code(text):
    blocks = re.findall(r"```(?:python|py)?[^\n]*\n(.*?)```", text or "", re.S)
    if blocks:
        return max(blocks, key=len)
    return text or ""


def grade(task_id, code):
    d = tempfile.mkdtemp(prefix="bench-")
    d = os.path.realpath(d)
    with open(os.path.join(d, "solution.py"), "w", encoding="utf-8") as f:
        f.write(code)
    # -X utf8: an answer that prints or writes non-ASCII must score the same on the PC (cp1252) as on the Mac.
    cmd = [sys.executable, "-X", "utf8", "-I", "-B", os.path.join(HERE, "grade_runner.py"), HERE, d, task_id]
    if sys.platform == "darwin":   # sandboxed on the Mac; the PC runs it as is (plan 2026-12-20-bench-grader-windows)
        prof = os.path.join(d, "sandbox.sb")
        with open(prof, "w", encoding="utf-8") as f:
            f.write(SANDBOX.format(d=d))
        cmd = ["/usr/bin/sandbox-exec", "-f", prof] + cmd
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180, cwd=d)
        return json.loads(p.stdout.strip().splitlines()[-1])
    except Exception as e:
        return {"passed": 0, "total": None, "errors": [f"grader: {type(e).__name__}: {e}"[:300]]}


def save_reasoning(key, reasoning, content):
    os.makedirs(os.path.join(RESULTS, "reasoning"), exist_ok=True)
    p = os.path.join(RESULTS, "reasoning", key.replace("|", "_") + ".txt")
    with open(p, "w", encoding="utf-8") as f:
        f.write(reasoning + "\n\n===== ANSWER =====\n\n" + content)
    return p


def quality(label, samples, only):
    model = served_model()
    done = load_done("quality.jsonl")
    for t in tasks.TASKS:
        if only and t["id"] not in only:
            continue
        for s in range(samples):
            key = f"{label}|{t['id']}|{s}"
            if key in done:
                continue
            rec = {"key": key, "label": label, "task": t["id"], "sample": s, "model": model, "ts": time.time()}
            try:
                # The hard suite (h*, w*) gets more room: answers plus reasoning can pass 10k tokens.
                # BENCH_MAX_TOKENS: the model's own reply limit (its outputLimit), set by run_matrix.sh.
                cap = int(os.environ["BENCH_MAX_TOKENS"]) if os.environ.get("BENCH_MAX_TOKENS") else (16000 if t["id"][0] in "hw" else 12000)
                r, wall = chat(model, [{"role": "user", "content": t["prompt"]}], cap)
                msg = r["choices"][0]["message"]
                content = msg.get("content") or ""
                reasoning = msg.get("reasoning_content") or ""
                u = r.get("usage", {})
                rec.update(wall=wall, prompt_tokens=u.get("prompt_tokens"), completion_tokens=u.get("completion_tokens"),
                           reasoning_chars=len(reasoning), finish=r["choices"][0].get("finish_reason"),
                           tg_tps=(r.get("timings") or {}).get("predicted_per_second"))
                if t["id"][0] in "hw":
                    # Keep hard-task reasoning so a cap hit can be told apart: a loop or long, real work.
                    save_reasoning(key, reasoning, content)
                    sents = [s.strip() for s in re.split(r"(?<=[.!?])\s+|\n+", reasoning) if len(s.strip()) > 30]
                    rec["dup_sentence_frac"] = round(1 - len(set(sents)) / len(sents), 3) if sents else 0.0
                    rec["budget_hit"] = "Time to stop thinking" in reasoning
                code = extract_code(content)
                rec["code"] = code
                g = grade(t["id"], code)
                rec.update(passed=g["passed"], total=g["total"], errors=g["errors"][:5])
                rec["score"] = (g["passed"] / g["total"]) if g["total"] else 0.0
            except Exception as e:
                rec["error"] = f"{type(e).__name__}: {e}"[:300]
                rec["score"] = 0.0
            append("quality.jsonl", rec)
            print(json.dumps({k: rec.get(k) for k in ("key", "passed", "total", "score", "wall", "completion_tokens", "finish", "dup_sentence_frac", "budget_hit", "error")}), flush=True)


# ------------------------------------------------------------------ report
def report():
    import collections
    sp = [json.loads(l) for l in open(os.path.join(RESULTS, "speed.jsonl"), encoding="utf-8")] if os.path.exists(os.path.join(RESULTS, "speed.jsonl")) else []
    agg = collections.defaultdict(lambda: collections.defaultdict(list))
    for r in sp:
        v = r.get("pp_tps") or r.get("tg_tps")
        if v and not r.get("error"):
            agg[r["label"]][r["test"]].append(v)
        elif r.get("error"):
            agg[r["label"]][r["test"] + "_errors"].append(1)
    print("SPEED (tokens/s, mean of reps)")
    for lab, d in agg.items():
        cells = []
        for k in ("pp8k", "pp24k", "tg_code", "tg_edit"):
            cells.append(f"{k}={sum(d[k])/len(d[k]):.1f}" if d.get(k) else f"{k}=n/a")
        errs = sum(len(v) for k, v in d.items() if k.endswith("_errors"))
        print(f"  {lab:40s} " + "  ".join(cells) + (f"  errors={errs}" if errs else ""))
    qp = os.path.join(RESULTS, "quality.jsonl")
    q = [json.loads(l) for l in open(qp, encoding="utf-8")] if os.path.exists(qp) else []
    by = collections.defaultdict(list)
    for r in q:
        by[r["label"]].append(r)
    print("QUALITY (fraction of hidden tests passed)")
    for lab, rs in by.items():
        per = collections.defaultdict(list)
        for r in rs:
            per[r["task"]].append(r.get("score", 0))
        # Core suite (t*) and hard suite (h*, w*) are reported separately so old and new runs stay comparable.
        for suite, keep in (("core", lambda r: r["task"].startswith("t")), ("hard", lambda r: r["task"][0] in "hw")):
            sr = [r for r in rs if keep(r)]
            if not sr:
                continue
            mean = sum(r.get("score", 0) for r in sr) / len(sr)
            perfect = sum(r.get("score", 0) == 1 for r in sr)
            walls = [r["wall"] for r in sr if r.get("wall")]
            print(f"  {lab:28s} {suite:4s} mean={mean:.2f}  perfect={perfect}/{len(sr)}  avg_wall={sum(walls)/max(1,len(walls)):.0f}s  "
                  + "  ".join(f"{k}={sum(v)/len(v):.2f}" for k, v in sorted(per.items()) if keep({"task": k})))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=["speed", "quality", "report"])
    ap.add_argument("--label", default="")
    ap.add_argument("--reps", type=int, default=2)
    ap.add_argument("--samples", type=int, default=2)
    ap.add_argument("--tasks", default="")
    a = ap.parse_args()
    if a.mode == "speed":
        speed(a.label, a.reps)
    elif a.mode == "quality":
        quality(a.label, a.samples, set(filter(None, a.tasks.split(","))))
    else:
        report()
