"""The quality grader runs where the bench runs: the Mac (sandbox-exec) and the PC (no sandbox-exec, no SIGALRM,
cp1252 locale). Plan 2026-12-20-bench-grader-windows.

Run: python -B bench/test/test_grade.py   (on the PC: py -3 -B bench\\test\\test_grade.py)
"""
import os
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
BENCH = os.path.dirname(HERE)
os.environ["BENCH_RESULTS"] = tempfile.mkdtemp(prefix="bench-test-")
sys.path.insert(0, BENCH)
import bench  # noqa: E402

REF = open(os.path.join(BENCH, "reference", "solutions.py"), encoding="utf-8").read()


class Grade(unittest.TestCase):
    def test_reference_solution_passes_every_test(self):
        g = bench.grade("t1_duration", REF)
        self.assertEqual(g["errors"], [])
        self.assertGreater(g["total"], 0)
        self.assertEqual(g["passed"], g["total"])

    def test_non_ascii_solution_grades(self):
        g = bench.grade("t1_duration", "# durations: 1h30m → 5400 s, ١٢\n" + REF)
        self.assertEqual(g["errors"], [])
        self.assertEqual(g["passed"], g["total"])

    def test_solution_printing_non_ascii_grades(self):
        # The grader's stdout is a pipe: cp1252 on the PC unless Python runs in UTF-8 mode.
        g = bench.grade("t1_duration", 'print("1h30m \u2192 5400 s")\n' + REF)
        self.assertEqual(g["errors"], [])
        self.assertEqual(g["passed"], g["total"])

    def test_hanging_solution_times_out(self):
        # Hangs on import: one 10 s limit (a hang in every test costs 10 s per test).
        t0 = time.time()
        g = bench.grade("t1_duration", "while True:\n    pass\n")
        self.assertEqual(g["passed"], 0)
        self.assertGreater(g["total"], 0)
        self.assertTrue(any("TestTimeout" in e for e in g["errors"]), g["errors"])
        self.assertLess(time.time() - t0, 60)  # the grader's own limit, not the 180 s subprocess kill


class Results(unittest.TestCase):
    def test_non_ascii_reasoning_saves(self):
        p = bench.save_reasoning("lbl|h1_cron|0", "think → ٥", "```python\nx = '→'\n```")
        with open(p, encoding="utf-8") as f:
            self.assertIn("→ ٥", f.read())


if __name__ == "__main__":
    unittest.main(verbosity=2)
