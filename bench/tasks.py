"""Coding tasks for the local-model benchmark.

Each task has a prompt shown to the model and hidden tests the model never sees.
Tests are small callables run one by one against the model's solution module, so a
task scores the fraction of tests passed.
"""

COMMON = (
    "Write the solution in Python 3 using only the standard library. "
    "Reply with exactly one ```python code block containing the complete solution "
    "(no tests, no example usage, no explanation outside the block)."
)

TASKS = []


def task(tid, title, prompt):
    def deco(fn):
        TASKS.append({"id": tid, "title": title, "prompt": prompt.strip() + "\n\n" + COMMON, "tests": fn})
        return fn
    return deco


# ---------------------------------------------------------------- T1 parsing
@task("t1_duration", "Parse a duration string", """
Write a function `parse_duration(s: str) -> int` that converts a duration string to seconds.
- Units: d (days), h (hours), m (minutes), s (seconds). Each unit is a non-negative integer followed by its letter.
- Units must appear in that order (d, h, m, s), each at most once; any subset is allowed, e.g. "1h30m", "45s", "2d4h", "1d2h3m4s".
- Spaces between parts are allowed ("1h 30m"), and letters are case-insensitive ("1H30M").
- Raise ValueError for: empty or blank strings, unknown units, a repeated unit, units out of order, a unit without a number, or a number without a unit.
""")
def _t1():
    def ok(s, v):
        return lambda m: m.parse_duration(s) == v
    def bad(s):
        def f(m):
            try:
                m.parse_duration(s)
            except ValueError:
                return True
            return False
        return f
    return [ok("1h30m", 5400), ok("45s", 45), ok("2d4h", 187200), ok("1d2h3m4s", 93784),
            ok("1h 30m", 5400), ok("1H30M", 5400), ok("0s", 0), ok("90m", 5400),
            bad(""), bad("   "), bad("5x"), bad("1h1h"), bad("30m1h"), bad("h"), bad("10")]


# ---------------------------------------------------------------- T2 data structure
@task("t2_lru", "LRU cache class", """
Write a class `LRUCache` with:
- `__init__(self, capacity: int)`
- `get(self, key) -> value`, returning -1 if the key is missing. A successful get marks the key as most recently used.
- `put(self, key, value) -> None`, inserting or updating; updating also marks the key as most recently used. When the cache is over capacity, evict the least recently used key.
- A capacity of 0 stores nothing.
Both operations must run in O(1) average time.
""")
def _t2():
    def basic(m):
        c = m.LRUCache(2); c.put(1, 1); c.put(2, 2)
        if c.get(1) != 1: return False
        c.put(3, 3)
        return c.get(2) == -1 and c.get(3) == 3 and c.get(1) == 1
    def update_refreshes(m):
        c = m.LRUCache(2); c.put("a", 1); c.put("b", 2); c.put("a", 10); c.put("c", 3)
        return c.get("a") == 10 and c.get("b") == -1
    def zero(m):
        c = m.LRUCache(0); c.put(1, 1)
        return c.get(1) == -1
    def missing(m):
        return m.LRUCache(3).get("x") == -1
    def perf(m):
        import time
        c = m.LRUCache(1000); t = time.time()
        for i in range(200000):
            c.put(i % 3000, i); c.get((i * 7) % 3000)
        return time.time() - t < 3.0
    def one(m):
        c = m.LRUCache(1); c.put(1, 1); c.put(2, 2)
        return c.get(1) == -1 and c.get(2) == 2
    return [basic, update_refreshes, zero, missing, perf, one]


# ---------------------------------------------------------------- T3 algorithm
@task("t3_intervals", "Merge intervals", """
Write `merge_intervals(intervals: list[list[int]]) -> list[list[int]]`.
- Merge all overlapping intervals and also intervals that touch ([1, 2] and [2, 3] become [1, 3]).
- The input may be unsorted. Return the merged intervals sorted by start.
- Do not modify the input list or its inner lists. An empty input returns [].
""")
def _t3():
    def ok(inp, out):
        return lambda m: m.merge_intervals(inp) == out
    def no_mutation(m):
        a = [[5, 6], [1, 3], [2, 4]]
        snap = [x[:] for x in a]
        m.merge_intervals(a)
        return a == snap
    return [ok([[1, 3], [2, 6], [8, 10], [15, 18]], [[1, 6], [8, 10], [15, 18]]),
            ok([[1, 2], [2, 3]], [[1, 3]]), ok([], []), ok([[5, 6], [1, 3], [2, 4]], [[1, 4], [5, 6]]),
            ok([[1, 10], [2, 3], [4, 5]], [[1, 10]]), ok([[1, 1]], [[1, 1]]),
            ok([[3, 4], [0, 0], [1, 2]], [[0, 0], [1, 2], [3, 4]]), no_mutation]


# ---------------------------------------------------------------- T4 parsing, harder
@task("t4_expr", "Arithmetic expression evaluator", """
Write `evaluate(expr: str) -> float` that evaluates an arithmetic expression.
- Supports integers and decimals (e.g. 3, 2.5, .5), the binary operators + - * /, parentheses, and unary minus (e.g. "-3", "2*-(1+1)").
- Usual precedence (* and / before + and -), left-associative, whitespace ignored. "/" is true division.
- Raise ValueError for malformed input (e.g. "", "2+", "(1", "1)", "2 3", "1+*2", "abc") and ZeroDivisionError for division by zero.
- Do not use eval, exec or compile.
""")
def _t4():
    def ok(e, v):
        return lambda m: abs(float(m.evaluate(e)) - v) < 1e-9
    def bad(e, exc=ValueError):
        def f(m):
            try:
                m.evaluate(e)
            except exc:
                return True
            except Exception:
                return False
            return False
        return f
    def no_eval(m):
        import inspect, re
        src = inspect.getsource(m)
        return not re.search(r"\b(eval|exec|compile)\s*\(", src)
    return [ok("1+2*3", 7), ok("(1+2)*3", 9), ok("10/4", 2.5), ok("8-3-2", 3), ok("2*-(1+1)", -4),
            ok(" -3 + .5 ", -2.5), ok("2*(3+(4-1))/3", 4), ok("16/4/2", 2), ok("--2", 2),
            bad(""), bad("2+"), bad("(1"), bad("1)"), bad("2 3"), bad("1+*2"), bad("abc"),
            bad("1/0", ZeroDivisionError), no_eval]


# ---------------------------------------------------------------- T5 bug fixing
@task("t5_bugfix", "Fix two buggy functions", """
These two functions are buggy. Fix them so they match their docstrings, keeping the same names and signatures.

```python
def find_first_ge(nums, target):
    \"\"\"Return the index of the first element >= target in the sorted list nums, or len(nums) if there is none.\"\"\"
    lo, hi = 0, len(nums) - 1
    while lo < hi:
        mid = (lo + hi) // 2
        if nums[mid] < target:
            lo = mid
        else:
            hi = mid - 1
    return lo


def add_tag(tag, tags=[]):
    \"\"\"Return a new list: tags with tag appended. The tags argument itself must not change.\"\"\"
    tags.append(tag)
    return tags
```
""")
def _t5():
    import bisect
    def ge_matches(m):
        cases = [([], 5), ([1], 0), ([1], 1), ([1], 2), ([1, 3, 3, 5], 3), ([1, 3, 3, 5], 4),
                 ([1, 3, 3, 5], 6), ([2, 2, 2], 2), (list(range(0, 100, 3)), 50)]
        return all(m.find_first_ge(n, t) == bisect.bisect_left(n, t) for n, t in cases)
    def ge_empty(m):
        return m.find_first_ge([], 1) == 0
    def tag_default(m):
        a = m.add_tag("x"); b = m.add_tag("y")
        return a == ["x"] and b == ["y"]
    def tag_no_mutation(m):
        t = ["a"]; r = m.add_tag("b", t)
        return t == ["a"] and r == ["a", "b"]
    return [ge_matches, ge_empty, tag_default, tag_no_mutation]


# ---------------------------------------------------------------- T6 graph
@task("t6_dijkstra", "Shortest path with Dijkstra", """
Write `shortest_path(graph: dict[str, dict[str, float]], start: str, goal: str)`.
- graph maps a node to {neighbour: edge_weight} for directed edges. A node may appear only as a neighbour.
- Return a tuple (total_cost, path) where path is the list of nodes from start to goal, or None if goal is unreachable.
- If start == goal return (0, [start]), even if start is not a key in graph.
- Raise ValueError if any edge weight in the graph is negative.
""")
def _t6():
    g = {"A": {"B": 1, "C": 4}, "B": {"C": 2, "D": 5}, "C": {"D": 1}, "D": {}}
    def basic(m):
        c, p = m.shortest_path(g, "A", "D")
        return c == 4 and p == ["A", "B", "C", "D"]
    def unreachable(m):
        return m.shortest_path(g, "D", "A") is None
    def same(m):
        return tuple(m.shortest_path({}, "Z", "Z")) == (0, ["Z"])
    def neighbour_only(m):
        r = m.shortest_path({"A": {"B": 2}}, "A", "B")
        return r is not None and r[0] == 2 and r[1] == ["A", "B"]
    def negative(m):
        try:
            m.shortest_path({"A": {"B": -1}}, "A", "B")
        except ValueError:
            return True
        return False
    def bigger(m):
        import random
        rnd = random.Random(7); n = 300
        gg = {str(i): {} for i in range(n)}
        for i in range(n):
            for _ in range(5):
                j = rnd.randrange(n)
                if j != i:
                    gg[str(i)][str(j)] = rnd.randint(1, 20)
        # reference Dijkstra
        import heapq
        dist = {"0": 0}; pq = [(0, "0")]
        while pq:
            d, u = heapq.heappop(pq)
            if d > dist.get(u, 1e18): continue
            for v, w in gg[u].items():
                if d + w < dist.get(v, 1e18):
                    dist[v] = d + w; heapq.heappush(pq, (d + w, v))
        target = max(dist, key=dist.get)
        r = m.shortest_path(gg, "0", target)
        if r is None or r[0] != dist[target]: return False
        path = r[1]
        return path[0] == "0" and path[-1] == target and sum(gg[a][b] for a, b in zip(path, path[1:])) == dist[target]
    return [basic, unreachable, same, neighbour_only, negative, bigger]


# ---------------------------------------------------------------- T7 graph + determinism
@task("t7_toposort", "Deterministic topological sort", """
Write `topo_sort(deps: dict[str, list[str]]) -> list[str]`.
- deps maps an item to the list of items it depends on. Items that only appear inside dependency lists are items too.
- Return all items ordered so every item comes after all of its dependencies.
- When several items are available at the same time, take the alphabetically smallest first, so the result is deterministic.
- Raise ValueError if there is a cycle (including an item depending on itself).
""")
def _t7():
    def ok(d, out):
        return lambda m: m.topo_sort(d) == out
    def cyc(d):
        def f(m):
            try:
                m.topo_sort(d)
            except ValueError:
                return True
            return False
        return f
    return [ok({"b": ["a"], "c": ["b"]}, ["a", "b", "c"]),
            ok({"app": ["lib", "util"], "lib": ["util"], "test": ["app"]}, ["util", "lib", "app", "test"]),
            ok({"z": [], "y": [], "x": []}, ["x", "y", "z"]),
            ok({"d": ["b", "c"], "b": ["a"], "c": ["a"]}, ["a", "b", "c", "d"]),
            ok({}, []),
            cyc({"a": ["b"], "b": ["a"]}), cyc({"a": ["a"]}), cyc({"a": ["b"], "b": ["c"], "c": ["a"], "d": []})]


# ================================================================ HARD SUITE (h*, w*)
# Added 2026-12-05 because Qwen4 scored 0.99 on t1-t7. Reference solutions: reference/hard.py.

def _raises(fn, exc=ValueError):
    def f(m):
        try:
            fn(m)
        except exc:
            return True
        return False
    return f


# ---------------------------------------------------------------- H1 cron
@task("h1_cron", "Next run time of a cron expression", """
Write `next_run(expr: str, after: datetime.datetime) -> datetime.datetime` for standard 5-field cron expressions:
"minute hour day-of-month month day-of-week".
- Field ranges: minute 0-59, hour 0-23, day-of-month 1-31, month 1-12, day-of-week 0-7 where both 0 and 7 mean Sunday (1 = Monday ... 6 = Saturday).
- Each field is a comma-separated list of items. An item is `*`, a number `n`, or a range `a-b` (a <= b), optionally followed by a step `/s` (s >= 1). `*/15` means every 15th value from the field minimum; `1-10/3` means 1, 4, 7, 10; `5/20` means 5, 25, 45, ... up to the field maximum.
- Fields are separated by one or more spaces or tabs. No names (JAN, MON) and no macros (@daily).
- Day matching follows classic cron: if both day-of-month and day-of-week are restricted (neither field is exactly `*`), a day matches when EITHER of them matches; if one of them is exactly `*`, only the other one counts.
- Return the earliest datetime strictly after `after` that matches, with seconds and microseconds set to zero. `after` is naive: treat it as plain calendar time (no time zones, no DST).
- Raise ValueError for a malformed expression: wrong number of fields, values out of range, a > b in a range, a step of 0, empty items, or non-numeric text.
- Also raise ValueError if the expression can never match (for example "0 0 30 2 *"). The function must not loop forever.
""")
def _h1():
    import datetime as dt
    D = dt.datetime
    def ok(expr, after, want):
        return lambda m: m.next_run(expr, after) == want
    bad = lambda e: _raises(lambda m: m.next_run(e, D(2026, 1, 1)))
    return [
        ok("*/15 * * * *", D(2026, 1, 1, 10, 7, 30), D(2026, 1, 1, 10, 15)),
        ok("*/15 * * * *", D(2026, 1, 1, 10, 14, 59, 999999), D(2026, 1, 1, 10, 15)),
        ok("0 10 * * *", D(2026, 1, 1, 10, 0), D(2026, 1, 2, 10, 0)),                 # strictly after
        ok("0 9 * * 1-5", D(2026, 12, 4, 17, 0), D(2026, 12, 7, 9, 0)),               # Fri evening -> Mon
        ok("30 2 1 * *", D(2026, 1, 31, 3, 0), D(2026, 2, 1, 2, 30)),
        ok("0 0 29 2 *", D(2026, 3, 1), D(2028, 2, 29)),                              # leap day
        ok("0 0 1 1 *", D(2026, 12, 5), D(2027, 1, 1)),                               # year rollover
        ok("0 12 13 * 5", D(2026, 11, 14), D(2026, 11, 20, 12, 0)),                   # OR rule: next Friday first
        ok("0 12 13 * 5", D(2026, 12, 12, 13, 0), D(2026, 12, 13, 12, 0)),            # OR rule: the 13th (a Sunday)
        ok("0 0 * * 7", D(2026, 12, 5, 1, 0), D(2026, 12, 6)),                        # 7 = Sunday
        ok("5,10-20/5,50 * * * *", D(2026, 1, 1, 13, 21), D(2026, 1, 1, 13, 50)),
        ok("5,10-20/5,50 * * * *", D(2026, 1, 1, 13, 51), D(2026, 1, 1, 14, 5)),
        ok("5/20 * * * *", D(2026, 1, 1, 0, 46), D(2026, 1, 1, 1, 5)),
        ok("0  0\t1 1 *", D(2026, 6, 1), D(2027, 1, 1)),                              # spaces and a tab
        ok("0 0 31 * *", D(2026, 4, 1), D(2026, 5, 31)),                              # skips 30-day April
        bad("* * * *"), bad("60 * * * *"), bad("*/0 * * * *"), bad("5-1 * * * *"),
        bad("a * * * *"), bad("1,,2 * * * *"), bad("* * 0 * *"), bad("* * * 13 *"), bad("* * * * 8"),
        bad("0 0 30 2 *"), bad("0 0 31 4,6,9,11 *"),
    ]


# ---------------------------------------------------------------- H2 template engine
@task("h2_template", "Small template engine", """
Write `render(template: str, context: dict) -> str`, a small template engine.
- `{{ expr }}` outputs a value. `expr` is a dotted name such as `user.name` or `items.0`. For each part: if the current value is a dict, look up the key; otherwise, if the part is all digits and the value is a list or tuple, index it; otherwise get the attribute. If any part is missing, the whole value is missing. Missing values and None render as an empty string; other values render with str(). Whitespace inside the braces is optional.
- Output is HTML-escaped exactly like Python's html.escape(s, quote=True): & < > " ' become &amp; &lt; &gt; &quot; &#x27;.
- Filters: `{{ expr|raw }}` outputs without escaping; `{{ expr|upper }}` uppercases (and is still escaped). Filters apply left to right and can be chained, e.g. `{{ x|upper|raw }}`. An unknown filter raises ValueError.
- `{% if expr %}...{% elif expr %}...{% else %}...{% endif %}` uses Python truthiness; a missing value is false. `{% if not expr %}` negates. elif and else are optional; any number of elifs is allowed.
- `{% for name in expr %}...{% else %}...{% endfor %}` loops over a list; the optional else part renders when the list is empty or missing. Inside the loop body, `name` is the current item, and `loop.index` (1-based), `loop.first` and `loop.last` are available. Loops nest: inner names (including `loop`) shadow outer ones, and the loop variable is gone after the loop.
- `{# ... #}` is a comment and renders nothing.
- Text outside tags is copied verbatim.
- Raise ValueError for unbalanced or mismatched block tags (an `{% endif %}` with no open if, an unclosed `{% for %}`, `{% endfor %}` closing an if, `{% else %}` outside a block) and for any unknown or malformed `{% %}` tag.
""")
def _h2():
    from types import SimpleNamespace as NS
    def ok(t, ctx, want):
        return lambda m: m.render(t, ctx) == want
    bad = lambda t: _raises(lambda m: m.render(t, {"a": 1, "xs": [1]}))
    return [
        ok("Hi {{ name }}!", {"name": "<b>Al & 'Bo'</b>"}, "Hi &lt;b&gt;Al &amp; &#x27;Bo&#x27;&lt;/b&gt;!"),
        ok("{{name}}|{{ name|raw }}", {"name": "<i>\"x\"</i>"}, "&lt;i&gt;&quot;x&quot;&lt;/i&gt;|<i>\"x\"</i>"),
        ok("{{ u.name }} {{ xs.1 }} {{ o.title }} {{ u.pets.0.kind }}",
           {"u": {"name": "Ann", "pets": [{"kind": "cat"}]}, "xs": ["a", "b"], "o": NS(title="Dr")}, "Ann b Dr cat"),
        ok("[{{ nope }}][{{ u.nope }}][{{ xs.9 }}][{{ n }}][{{ z }}]", {"u": {}, "xs": [1], "n": None, "z": 0}, "[][][][][0]"),
        ok("{{ x|upper }}/{{ x|upper|raw }}", {"x": "<a>"}, "&lt;A&gt;/<A>"),
        _raises(lambda m: m.render("{{ x|shout }}", {"x": "a"})),
        ok("{% if a %}A{% elif b %}B{% elif c %}C{% else %}D{% endif %}", {"a": 0, "b": "", "c": [1]}, "C"),
        ok("{% if a %}A{% else %}D{% endif %}{% if not a %}N{% endif %}", {}, "DN"),
        ok("{% for x in xs %}{{ loop.index }}:{{ x }}{% if not loop.last %},{% endif %}{% endfor %}", {"xs": ["a", "b", "c"]}, "1:a,2:b,3:c"),
        ok("{% for x in xs %}{% if loop.first %}^{% endif %}{{ x }}{% endfor %}", {"xs": [1, 2]}, "^12"),
        ok("{% for x in xs %}{{ x }}{% else %}none{% endfor %}|{% for x in missing %}{{ x }}{% else %}none{% endfor %}", {"xs": []}, "none|none"),
        ok("{% for x in xs %}{% for x in ys %}{{ x }}{{ loop.index }}{% endfor %}{{ x }}{{ loop.index }};{% endfor %}[{{ x }}]",
           {"xs": [1, 2], "ys": ["a", "b"]}, "a1b211;a1b222;[]"),
        ok("{% for r in rows %}{% for c in r.cells %}{{ r.name }}{{ c }} {% endfor %}{% endfor %}",
           {"rows": [{"name": "r1", "cells": [1, 2]}, {"name": "r2", "cells": [3]}]}, "r11 r12 r23 "),
        ok("a{# hidden {{ x }} #}b", {"x": 1}, "ab"),
        ok("plain { text } with {braces}", {}, "plain { text } with {braces}"),
        bad("{% if a %}x"), bad("{% endif %}"), bad("{% for x in xs %}{% endif %}"),
        bad("{% else %}"), bad("{% bogus %}"), bad("{% for x xs %}{% endfor %}"),
    ]


# ---------------------------------------------------------------- W1 real-life web: REST API over WSGI
@task("w1_bookmarks_api", "Bookmarks REST API (WSGI)", """
Build a small bookmarks REST API as a WSGI application (PEP 3333), standard library only.

Write `make_app()` that returns a new WSGI callable `app(environ, start_response)` with its own empty in-memory store; every call to make_app() starts fresh. Bookmark ids are integers starting at 1 and are never reused.

A bookmark is the JSON object {"id": int, "url": str, "title": str, "tags": [str]}.

Routes (paths are exact; the query string arrives in QUERY_STRING):
- GET /bookmarks -> 200 with body {"items": [...], "total": N}, items sorted by id.
  - `tag=<t>` keeps only bookmarks that have that tag (compare case-insensitively); total counts the filtered set.
  - `limit` (default 20, allowed 1..100) and `offset` (default 0, must be >= 0) paginate after filtering. A non-integer or out-of-range value -> 400.
- POST /bookmarks with a JSON object body -> 201, body = the created bookmark, plus header Location: /bookmarks/<id>.
  - The Content-Type must be application/json (parameters such as "; charset=utf-8" are allowed; compare case-insensitively), otherwise 415.
  - A body that is not valid JSON, or valid JSON that is not an object -> 400.
  - Validation failures -> 422. url is required and must be a string starting with http:// or https:// followed by a non-empty host. title is optional, a string of at most 200 characters, defaulting to the url. tags is optional, a list of strings, defaulting to []. Tags are stored stripped, lowercased, de-duplicated and sorted; a tag that is empty after stripping is a validation failure. Unknown fields are a validation failure.
  - If a bookmark with the same url already exists -> 409 with a Location header pointing at the existing bookmark. Two urls are the same if they are equal after lowercasing only the scheme and host.
- GET /bookmarks/<id> -> 200 with the bookmark and an ETag header: a double-quoted string that changes whenever the bookmark changes. If the request's If-None-Match header equals the current ETag, or is `*`, respond 304 with an empty body (still sending the ETag).
- PATCH /bookmarks/<id> with a JSON object holding any of url, title, tags -> 200 with the updated bookmark and its new ETag. Same Content-Type, JSON, validation and duplicate rules as POST (a url equal to the bookmark's own url is not a duplicate). If an If-Match header is present and differs from the current ETag -> 412 and nothing changes.
- DELETE /bookmarks/<id> -> 204 with an empty body.
- An unknown id, or an id that is not a positive integer -> 404. Any other path -> 404.
- A known path with an unsupported method -> 405 with an Allow header listing the supported methods, comma-separated.

Every response with a body is JSON with Content-Type: application/json. Error responses have the body {"error": "<message>"}. 204 and 304 responses have no body. Read the request body using CONTENT_LENGTH (it may be missing or empty for requests without a body).
""")
def _w1():
    import io, json
    from wsgiref.util import setup_testing_defaults

    def call(app, method, path, body=None, headers=None, ctype="application/json"):
        env = {}
        setup_testing_defaults(env)
        p, _, q = path.partition("?")
        env.update(REQUEST_METHOD=method, PATH_INFO=p, QUERY_STRING=q)
        env.pop("CONTENT_LENGTH", None); env.pop("CONTENT_TYPE", None)
        data = b""
        if body is not None:
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
            env["CONTENT_LENGTH"] = str(len(data))
            if ctype:
                env["CONTENT_TYPE"] = ctype
        env["wsgi.input"] = io.BytesIO(data)
        for k, v in (headers or {}).items():
            env["HTTP_" + k.upper().replace("-", "_")] = v
        out = {}
        def sr(status, hdrs, exc_info=None):
            out["status"] = int(status.split()[0])
            out["headers"] = {k.lower(): v for k, v in hdrs}
        it = app(env, sr)
        raw = b"".join(it)
        if hasattr(it, "close"):
            it.close()
        out["raw"] = raw
        out["json"] = json.loads(raw) if raw else None
        return out

    def fresh(m, n=0):
        app = m.make_app()
        for i in range(n):
            call(app, "POST", "/bookmarks", {"url": f"https://ex{i}.com/p", "tags": ["T%d" % (i % 2)]})
        return app

    def create(m):
        app = fresh(m)
        r = call(app, "POST", "/bookmarks", {"url": "https://Example.com/a", "title": "Ex", "tags": [" Py ", "web", "py"]})
        return (r["status"] == 201 and r["headers"].get("location") == "/bookmarks/1"
                and r["json"] == {"id": 1, "url": "https://Example.com/a", "title": "Ex", "tags": ["py", "web"]}
                and r["headers"].get("content-type", "").startswith("application/json"))
    def default_title(m):
        r = call(fresh(m), "POST", "/bookmarks", {"url": "http://a.io"})
        return r["status"] == 201 and r["json"]["title"] == "http://a.io" and r["json"]["tags"] == []
    def ctype_rules(m):
        app = fresh(m)
        a = call(app, "POST", "/bookmarks", {"url": "http://a.io"}, ctype="text/plain")["status"] == 415
        b = call(app, "POST", "/bookmarks", {"url": "http://b.io"}, ctype="Application/JSON; charset=utf-8")["status"] == 201
        return a and b
    def bad_json(m):
        app = fresh(m)
        return (call(app, "POST", "/bookmarks", b"{nope")["status"] == 400
                and call(app, "POST", "/bookmarks", [1, 2])["status"] == 400)
    def validation(m):
        app = fresh(m)
        cases = [{}, {"url": "ftp://x.com"}, {"url": "https://"}, {"url": 5}, {"url": "http://a.io", "title": "x" * 201},
                 {"url": "http://a.io", "tags": "py"}, {"url": "http://a.io", "tags": ["  "]}, {"url": "http://a.io", "color": "red"}]
        r = [call(app, "POST", "/bookmarks", c) for c in cases]
        return all(x["status"] == 422 and isinstance(x["json"], dict) and "error" in x["json"] for x in r)
    def duplicate(m):
        app = fresh(m)
        call(app, "POST", "/bookmarks", {"url": "https://ex.com/Path"})
        r = call(app, "POST", "/bookmarks", {"url": "HTTPS://EX.COM/Path"})
        r2 = call(app, "POST", "/bookmarks", {"url": "https://ex.com/path"})   # path is case-sensitive
        return r["status"] == 409 and r["headers"].get("location") == "/bookmarks/1" and r2["status"] == 201
    def list_paginate(m):
        app = fresh(m, 5)
        r = call(app, "GET", "/bookmarks?limit=2&offset=1")
        return r["status"] == 200 and r["json"]["total"] == 5 and [b["id"] for b in r["json"]["items"]] == [2, 3]
    def list_tag(m):
        app = fresh(m, 5)
        r = call(app, "GET", "/bookmarks?tag=T1")
        return r["status"] == 200 and r["json"]["total"] == 2 and [b["id"] for b in r["json"]["items"]] == [2, 4]
    def list_bad_params(m):
        app = fresh(m, 1)
        return all(call(app, "GET", "/bookmarks?" + q)["status"] == 400 for q in ("limit=0", "limit=101", "limit=x", "offset=-1"))
    def etag_304(m):
        app = fresh(m, 1)
        r = call(app, "GET", "/bookmarks/1")
        et = r["headers"].get("etag", "")
        r2 = call(app, "GET", "/bookmarks/1", headers={"If-None-Match": et})
        r3 = call(app, "GET", "/bookmarks/1", headers={"If-None-Match": '"other"'})
        return (r["status"] == 200 and et.startswith('"') and et.endswith('"') and len(et) > 2
                and r2["status"] == 304 and r2["raw"] == b"" and r2["headers"].get("etag") == et and r3["status"] == 200)
    def patch_flow(m):
        app = fresh(m, 2)
        et = call(app, "GET", "/bookmarks/1")["headers"]["etag"]
        r = call(app, "PATCH", "/bookmarks/1", {"title": "New", "tags": ["B", "a"]}, headers={"If-Match": et})
        et2 = r["headers"].get("etag")
        g = call(app, "GET", "/bookmarks/1")
        return (r["status"] == 200 and r["json"]["title"] == "New" and r["json"]["tags"] == ["a", "b"]
                and et2 and et2 != et and g["headers"].get("etag") == et2 and g["json"]["url"] == "https://ex0.com/p")
    def patch_412(m):
        app = fresh(m, 1)
        r = call(app, "PATCH", "/bookmarks/1", {"title": "X"}, headers={"If-Match": '"stale"'})
        return r["status"] == 412 and call(app, "GET", "/bookmarks/1")["json"]["title"] == "https://ex0.com/p"
    def patch_rules(m):
        app = fresh(m, 2)
        same = call(app, "PATCH", "/bookmarks/1", {"url": "https://ex0.com/p"})["status"] == 200
        dup = call(app, "PATCH", "/bookmarks/1", {"url": "https://EX1.com/p"})["status"] == 409
        unk = call(app, "PATCH", "/bookmarks/1", {"id": 9})["status"] == 422
        return same and dup and unk
    def delete_flow(m):
        app = fresh(m, 2)
        r = call(app, "DELETE", "/bookmarks/1")
        new = call(app, "POST", "/bookmarks", {"url": "http://z.io"})
        return (r["status"] == 204 and r["raw"] == b"" and call(app, "GET", "/bookmarks/1")["status"] == 404
                and call(app, "DELETE", "/bookmarks/1")["status"] == 404 and new["json"]["id"] == 3)
    def not_found(m):
        app = fresh(m, 1)
        return all(call(app, "GET", p)["status"] == 404 for p in ("/bookmarks/9", "/bookmarks/abc", "/bookmarks/0", "/nope", "/bookmarks/1/x"))
    def method_405(m):
        app = fresh(m, 1)
        a = call(app, "PUT", "/bookmarks")
        b = call(app, "POST", "/bookmarks/1", {"url": "http://q.io"})
        allow_a = {x.strip().upper() for x in a["headers"].get("allow", "").split(",")}
        allow_b = {x.strip().upper() for x in b["headers"].get("allow", "").split(",")}
        return a["status"] == 405 and allow_a >= {"GET", "POST"} and b["status"] == 405 and allow_b >= {"GET", "PATCH", "DELETE"}
    def isolated(m):
        a = fresh(m, 2); b = m.make_app()
        return call(b, "GET", "/bookmarks")["json"]["total"] == 0 and call(a, "GET", "/bookmarks")["json"]["total"] == 2
    return [create, default_title, ctype_rules, bad_json, validation, duplicate, list_paginate, list_tag, list_bad_params,
            etag_304, patch_flow, patch_412, patch_rules, delete_flow, not_found, method_405, isolated]


# ---------------------------------------------------------------- W2 web reasoning: HTTP cache freshness
@task("w2_http_cache", "HTTP cache freshness decision", """
Write `freshness(response_headers: dict, now: datetime.datetime, shared: bool = False, request_headers: dict | None = None) -> tuple[str, int]`.
It decides whether a stored HTTP response may be reused without revalidation, using these rules (a simplification of RFC 9111). Apply them exactly as written.

Parsing:
- Header names are case-insensitive.
- Cache-Control is a comma-separated list of directives. Directive names are case-insensitive; a directive may have `=value`, and the value may be a double-quoted string. Ignore surrounding whitespace and unknown directives. A numeric directive (max-age, s-maxage) whose value is not a non-negative integer is ignored, as if absent.
- Dates use the HTTP-date format, e.g. "Sun, 06 Nov 1994 08:49:37 GMT". `now` is a timezone-aware UTC datetime. A date header that cannot be parsed counts as invalid.
- All time differences are in whole seconds, rounded down.

Rules:
1. If the response has `no-store`, or `shared` is True and the response has `private`, or the request has `no-store`, return ("uncacheable", 0).
2. Let base = the Date header if valid, otherwise `now`. The freshness lifetime is the first of these that applies:
   a. `shared` is True and the response has `s-maxage=N`: N.
   b. The response has `max-age=N`: N.
   c. The response has an Expires header: Expires - base, or 0 if Expires is invalid (such as "0"). A negative result counts as 0.
   d. The response has a valid Last-Modified header: 10% of (base - Last-Modified), rounded down. A negative result counts as 0.
   e. Otherwise 0.
3. age = max(0, now - Date) + the Age header value. If Date is missing or invalid, use 0 for the first term. If Age is missing or not a non-negative integer, use 0 for it.
4. remaining = lifetime - age.
5. If the response or the request has `no-cache`, return ("revalidate", remaining).
6. If the request has `max-age=N` and age > N, return ("stale", remaining).
7. Return ("fresh", remaining) if remaining > 0, otherwise ("stale", remaining).
""")
def _w2():
    import datetime as dt
    from email.utils import format_datetime
    NOW = dt.datetime(2026, 12, 5, 10, 0, 0, tzinfo=dt.timezone.utc)
    def hd(sec):
        return format_datetime(NOW + dt.timedelta(seconds=sec), usegmt=True)
    def ok(resp, want, shared=False, req=None, now=NOW):
        return lambda m: tuple(m.freshness(resp, now, shared, req)) == want
    return [
        ok({"Cache-Control": "max-age=600", "Date": hd(-100)}, ("fresh", 500)),
        ok({"Cache-Control": "max-age=600", "Date": hd(-100), "Age": "450"}, ("fresh", 50)),
        ok({"Cache-Control": "max-age=600", "Date": hd(-100), "Age": "600"}, ("stale", -100)),
        ok({"Cache-Control": "max-age=60, s-maxage=600", "Date": hd(0)}, ("fresh", 600), shared=True),
        ok({"Cache-Control": "max-age=60, s-maxage=600", "Date": hd(0)}, ("fresh", 60), shared=False),
        ok({"Cache-Control": "private, max-age=60", "Date": hd(0)}, ("uncacheable", 0), shared=True),
        ok({"Cache-Control": "private, max-age=60", "Date": hd(0)}, ("fresh", 60), shared=False),
        ok({"Cache-Control": "No-Store", "Date": hd(0)}, ("uncacheable", 0)),
        ok({"Cache-Control": "max-age=60", "Date": hd(0)}, ("uncacheable", 0), req={"Cache-Control": "no-store"}),
        ok({"Date": hd(0), "Expires": hd(300)}, ("fresh", 300)),
        ok({"Date": hd(-50), "Expires": "0"}, ("stale", -50)),
        ok({"Cache-Control": "max-age=10", "Date": hd(0), "Expires": hd(9999)}, ("fresh", 10)),          # max-age beats Expires
        ok({"Date": hd(0), "Last-Modified": hd(-864000)}, ("fresh", 86400)),                            # heuristic 10%
        ok({"Date": hd(-30), "Last-Modified": hd(-1030)}, ("fresh", 70)),                               # 100 - 30
        ok({"Cache-Control": "no-cache, max-age=600", "Date": hd(-100)}, ("revalidate", 500)),
        ok({"Cache-Control": "max-age=600", "Date": hd(-100)}, ("revalidate", 500), req={"Cache-Control": "no-cache"}),
        ok({"Cache-Control": "max-age=600", "Date": hd(-10)}, ("stale", 590), req={"Cache-Control": "max-age=5"}),
        ok({"Cache-Control": ' max-age="120" , foo=bar, Community="UCI"', "Date": hd(0)}, ("fresh", 120)),
        ok({"Cache-Control": "max-age=abc", "Date": hd(0), "Expires": hd(40)}, ("fresh", 40)),          # invalid max-age ignored
        ok({"cache-control": "MAX-AGE=90", "DATE": hd(-30), "age": "x"}, ("fresh", 60)),                # case, bad Age ignored
        ok({"Cache-Control": "max-age=100"}, ("fresh", 100)),                                           # no Date
        ok({"Cache-Control": "max-age=100", "Date": "garbage", "Expires": hd(5)}, ("fresh", 100)),
        ok({"Date": "garbage", "Expires": hd(45)}, ("fresh", 45)),                                      # base = now
        ok({"Date": hd(0)}, ("stale", 0)),
        ok({"Cache-Control": "max-age=100", "Date": hd(30)}, ("fresh", 100)),                           # Date in the future
    ]
