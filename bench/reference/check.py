import sys, types
sys.path.insert(0, sys.argv[1])
import tasks, importlib
ref = importlib.import_module("reference.solutions")
stub = types.ModuleType("stub")
for t in tasks.TASKS:
    tests = t["tests"]()
    def score(mod):
        p = 0
        for f in tests:
            try: p += bool(f(mod))
            except Exception: pass
        return p
    print(f'{t["id"]:14s} ref {score(ref)}/{len(tests)}   stub {score(stub)}/{len(tests)}')
