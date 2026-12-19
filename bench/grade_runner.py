"""Runs one task's hidden tests against a model's solution. Invoked by bench.py inside
sandbox-exec (no network, writes only in the solution's folder).

usage: python3 -I -B grade_runner.py <bench_dir> <solution_dir> <task_id>
Prints one JSON line: {"passed": n, "total": n, "errors": [...]}.
"""
import importlib.util
import json
import signal
import sys

bench_dir, sol_dir, task_id = sys.argv[1:4]
sys.path.insert(0, bench_dir)
import tasks  # noqa: E402  (trusted, ours)


class TestTimeout(Exception):
    pass


def on_alarm(signum, frame):
    raise TestTimeout()


signal.signal(signal.SIGALRM, on_alarm)
task = next(t for t in tasks.TASKS if t["id"] == task_id)
tests = task["tests"]()
result = {"passed": 0, "total": len(tests), "errors": []}
try:
    spec = importlib.util.spec_from_file_location("solution", f"{sol_dir}/solution.py")
    mod = importlib.util.module_from_spec(spec)
    signal.alarm(10)
    spec.loader.exec_module(mod)
    signal.alarm(0)
except BaseException as e:  # a solution that fails to import scores 0
    result["errors"].append(f"import: {type(e).__name__}: {e}"[:300])
    print(json.dumps(result))
    sys.exit(0)

for i, t in enumerate(tests):
    try:
        signal.alarm(10)
        ok = bool(t(mod))
        signal.alarm(0)
    except BaseException as e:
        signal.alarm(0)
        ok = False
        result["errors"].append(f"test {i}: {type(e).__name__}: {e}"[:200])
    result["passed"] += ok
print(json.dumps(result))
