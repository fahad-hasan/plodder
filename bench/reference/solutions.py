import re, heapq, bisect
from collections import OrderedDict

def parse_duration(s):
    if not isinstance(s, str) or not s.strip():
        raise ValueError("empty")
    order = "dhms"; mult = {"d": 86400, "h": 3600, "m": 60, "s": 1}
    toks = re.findall(r"\s*(\d+)?\s*([a-zA-Z])?\s*", s)
    rest = re.sub(r"\s+", "", s).lower()
    parts = re.findall(r"(\d+)([a-z])", rest)
    if "".join(n + u for n, u in parts) != rest:
        raise ValueError("bad format")
    total, last = 0, -1
    for n, u in parts:
        if u not in mult: raise ValueError("unit")
        i = order.index(u)
        if i <= last: raise ValueError("order")
        last = i; total += int(n) * mult[u]
    return total

class LRUCache:
    def __init__(self, capacity): self.c = capacity; self.d = OrderedDict()
    def get(self, k):
        if k not in self.d: return -1
        self.d.move_to_end(k); return self.d[k]
    def put(self, k, v):
        if self.c <= 0: return
        self.d[k] = v; self.d.move_to_end(k)
        if len(self.d) > self.c: self.d.popitem(last=False)

def merge_intervals(iv):
    out = []
    for a, b in sorted((list(x) for x in iv)):
        if out and a <= out[-1][1]: out[-1][1] = max(out[-1][1], b)
        else: out.append([a, b])
    return out

def evaluate(expr):
    toks = re.findall(r"\d+\.?\d*|\.\d+|[-+*/()]|\S", expr)
    if not toks: raise ValueError("empty")
    pos = [0]
    def peek(): return toks[pos[0]] if pos[0] < len(toks) else None
    def take(): t = peek(); pos[0] += 1; return t
    def expr_():
        v = term()
        while peek() in ("+", "-"):
            op = take(); r = term(); v = v + r if op == "+" else v - r
        return v
    def term():
        v = factor()
        while peek() in ("*", "/"):
            op = take(); r = factor()
            v = v * r if op == "*" else v / r
        return v
    def factor():
        t = take()
        if t == "-": return -factor()
        if t == "(":
            v = expr_()
            if take() != ")": raise ValueError("paren")
            return v
        if t is not None and re.fullmatch(r"\d+\.?\d*|\.\d+", t): return float(t)
        raise ValueError("token")
    v = expr_()
    if peek() is not None: raise ValueError("trailing")
    return v

def find_first_ge(nums, target): return bisect.bisect_left(nums, target)
def add_tag(tag, tags=None): return list(tags or []) + [tag]

def shortest_path(graph, start, goal):
    for u in graph:
        for w in graph[u].values():
            if w < 0: raise ValueError("neg")
    if start == goal: return (0, [start])
    dist = {start: 0}; prev = {}; pq = [(0, start)]
    while pq:
        d, u = heapq.heappop(pq)
        if u == goal: break
        if d > dist[u]: continue
        for v, w in graph.get(u, {}).items():
            if d + w < dist.get(v, float("inf")):
                dist[v] = d + w; prev[v] = u; heapq.heappush(pq, (d + w, v))
    if goal not in dist: return None
    p = [goal]
    while p[-1] != start: p.append(prev[p[-1]])
    return (dist[goal], p[::-1])

def topo_sort(deps):
    items = set(deps) | {d for v in deps.values() for d in v}
    indeg = {i: 0 for i in items}; users = {i: [] for i in items}
    for i, ds in deps.items():
        for d in ds: indeg[i] += 1; users[d].append(i)
    ready = [i for i in items if indeg[i] == 0]; heapq.heapify(ready); out = []
    while ready:
        i = heapq.heappop(ready); out.append(i)
        for u in users[i]:
            indeg[u] -= 1
            if indeg[u] == 0: heapq.heappush(ready, u)
    if len(out) != len(items): raise ValueError("cycle")
    return out
