#!/usr/bin/env python3
"""Thinking time per answer, from results/quality.jsonl (plan 2026-12-14-thinkingcap-trial).
Per label: answers, pass rate, mean output tokens, mean thinking chars, mean wall s, total wall min, and per task the
mean output tokens. Usage: python3 thinking_report.py LABEL [LABEL...]"""
import json, os, sys
from collections import defaultdict
here = os.path.dirname(os.path.abspath(__file__))
rows = [json.loads(l) for l in open(os.path.join(here, "results", "quality.jsonl")) if l.strip()]
labels = sys.argv[1:]
by = defaultdict(list)
for r in rows:
    if r.get("label") in labels: by[r["label"]].append(r)
mean = lambda xs: sum(xs) / len(xs) if xs else 0
print(f"{'label':22s} {'n':>3s} {'pass':>5s} {'out tok':>8s} {'think ch':>9s} {'wall s':>7s} {'total min':>9s} {'capped':>6s}")
for lab in labels:
    rs = by[lab]
    score = [r["score"] for r in rs if r.get("score") is not None]
    print(f"{lab:22s} {len(rs):3d} {mean(score):5.3f} {mean([r.get('completion_tokens') or 0 for r in rs]):8.0f} "
          f"{mean([r.get('reasoning_chars') or 0 for r in rs]):9.0f} {mean([r.get('wall') or 0 for r in rs]):7.1f} "
          f"{sum(r.get('wall') or 0 for r in rs)/60:9.1f} {sum(1 for r in rs if r.get('finish') == 'length'):6d}")
tasks = sorted({r["task"] for lab in labels for r in by[lab]})
print("\nmean output tokens per task")
print(f"{'task':18s} " + " ".join(f"{l[:16]:>16s}" for l in labels))
for t in tasks:
    print(f"{t:18s} " + " ".join(f"{mean([r.get('completion_tokens') or 0 for r in by[l] if r['task'] == t]):16.0f}" for l in labels))
