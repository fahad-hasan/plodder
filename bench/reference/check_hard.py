"""Validates the hard suite's hidden tests: the reference must pass all, an empty stub none."""
import sys, types, traceback
sys.path.insert(0, sys.argv[1] if len(sys.argv) > 1 else ".")
import tasks, importlib
ref = importlib.import_module("reference.hard")
stub = types.ModuleType("stub")
for t in tasks.TASKS:
    if t["id"][0] not in "hw":
        continue
    tests = t["tests"]()
    def score(mod, show):
        p = 0
        for i, f in enumerate(tests):
            try:
                r = bool(f(mod))
            except Exception as e:
                r = False
                if show: print(f"   test {i}: {type(e).__name__}: {e}")
            else:
                if show and not r: print(f"   test {i}: returned False")
            p += r
        return p
    print(f'{t["id"]:18s} ref {score(ref, True)}/{len(tests)}   stub {score(stub, False)}/{len(tests)}')
