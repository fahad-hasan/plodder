"""One JSON line per finished task replay: time split (same method as the run 4 breakdown), attempts, review
verdicts and quality. Args: key label outcome run.json events.jsonl quality-json"""
import json, sys, datetime as dt

key, label, outcome, run_file, ev_file, quality = sys.argv[1:7]
d = json.load(open(run_file))
ev = [json.loads(l) for l in open(ev_file) if l.strip().startswith("{")]
S = sorted(d.get("sessions") or [], key=lambda s: s["created"])
ts = lambda s: dt.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
st = d.get("state") or {}
start = ts(ev[0]["t"]) if ev else None
end = ts(st["finished"]) if st.get("finished") else (ts(ev[-1]["t"]) if ev else None)

phases, gen_s, prompt_s, think_s, gen_tok = {}, 0.0, 0.0, 0.0, 0
for s in S:
    x = s.get("stats") or {}
    g = x.get("generated", 0) / x["genTps"] if x.get("genTps") else 0
    p = x.get("ttftAvg", 0) * x.get("steps", 0) / 1000
    w = (s["updated"] - s["created"]) / 1000
    ph = phases.setdefault(s["phase"], {"n": 0, "min": 0.0})
    ph["n"] += 1; ph["min"] = round(ph["min"] + w / 60, 1)
    gen_s += g; prompt_s += p; think_s += g * x.get("thinking", 0); gen_tok += s.get("generated", 0)

verdicts = [f"{e['kind']}:{e.get('verdict') or ('ok' if e.get('ok') else 'fail')}" for e in ev if e["kind"] in ("test_phase", "test_review", "implement_phase", "code_review")]
problems = [e.get("problems", "")[:400] for e in ev if e.get("verdict") == "fix"]
other = sorted({e["kind"] for e in ev} - {"say", "test_phase", "test_review", "implement_phase", "code_review"})
rs = d.get("runStats") or {}
try: q = json.loads(quality)
except Exception: q = {"error": quality[:200]}
print(json.dumps({
    "key": key, "label": label, "outcome": outcome, "at": dt.datetime.now().isoformat(timespec="seconds"),
    "wall_min": round((end - start) / 60, 1) if start and end else None,
    "sessions": len(S), "phases": phases,
    "gen_min": round(gen_s / 60, 1), "think_min": round(think_s / 60, 1), "prompt_min": round(prompt_s / 60, 1),
    "generated_tok": gen_tok, "thinking_share": round(rs.get("thinking", 0), 3), "gen_tps": round(rs.get("genTps", 0), 1),
    "ctx_peak": rs.get("ctxPeak"), "cache_rate": round(rs.get("cacheRate", 0), 3),
    "steps": verdicts, "fix_problems": problems, "other_events": other, "quality": q,
}))
