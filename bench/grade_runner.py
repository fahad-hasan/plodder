"""Runs one task's hidden tests against a model's solution. Invoked by bench.py: inside sandbox-exec on the Mac (no
network, writes only in the solution's folder); on the PC without one (plan 2026-12-20-bench-grader-windows: model code
already runs unconfined there in every queue job).

usage: python3 -I -B grade_runner.py <bench_dir> <solution_dir> <task_id>
Prints one JSON line: {"passed": n, "total": n, "errors": [...]}.
"""
import importlib.util
import json
import os
import signal
import sys
import threading

bench_dir, sol_dir, task_id = sys.argv[1:4]
sys.path.insert(0, bench_dir)
import tasks  # noqa: E402  (trusted, ours)


class TestTimeout(Exception):
    pass


def on_alarm(signum, frame):
    raise TestTimeout()


def limited(fn, seconds=10):
    """fn() within `seconds`, else TestTimeout. SIGALRM where there is one; Windows has none, so a watchdog thread:
    a runaway test keeps running in the background until the process ends (bench.py kills it after 180 s)."""
    if hasattr(signal, "SIGALRM"):
        signal.alarm(seconds)
        try:
            return fn()
        finally:
            signal.alarm(0)
    out = {}

    def work():
        try:
            out["value"] = fn()
        except BaseException as e:
            out["error"] = e

    th = threading.Thread(target=work, daemon=True)
    th.start()
    th.join(seconds)
    if th.is_alive():
        raise TestTimeout()
    if "error" in out:
        raise out["error"]
    return out.get("value")


if hasattr(signal, "SIGALRM"):
    signal.signal(signal.SIGALRM, on_alarm)
task = next(t for t in tasks.TASKS if t["id"] == task_id)
tests = task["tests"]()
result = {"passed": 0, "total": len(tests), "errors": []}
try:
    spec = importlib.util.spec_from_file_location("solution", f"{sol_dir}/solution.py")
    mod = importlib.util.module_from_spec(spec)
    limited(lambda: spec.loader.exec_module(mod))
except BaseException as e:  # a solution that fails to import scores 0
    result["errors"].append(f"import: {type(e).__name__}: {e}"[:300])
    print(json.dumps(result), flush=True)
    os._exit(0)

for i, t in enumerate(tests):
    try:
        ok = bool(limited(lambda: t(mod)))
    except BaseException as e:
        ok = False
        result["errors"].append(f"test {i}: {type(e).__name__}: {e}"[:200])
    result["passed"] += ok
print(json.dumps(result), flush=True)
os._exit(0)  # a runaway test thread (Windows) must not hold the process open
