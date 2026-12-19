"""Reference solutions for the hard suite (h1, h2, w1, w2). Used only to validate the hidden tests."""
import calendar
import datetime
import html
import json
import re
from email.utils import parsedate_to_datetime
from urllib.parse import parse_qs


# ---------------------------------------------------------------- h1 cron
_RANGES = [(0, 59), (0, 23), (1, 31), (1, 12), (0, 7)]


def _field(text, lo, hi):
    out = set()
    for item in text.split(","):
        if not item:
            raise ValueError("empty item")
        base, _, step = item.partition("/")
        if _ and (not step.isdigit() or int(step) == 0):
            raise ValueError("bad step")
        s = int(step) if step else 1
        if base == "*":
            a, b = lo, hi
        elif "-" in base:
            x, _, y = base.partition("-")
            if not (x.isdigit() and y.isdigit()):
                raise ValueError("bad range")
            a, b = int(x), int(y)
            if a > b:
                raise ValueError("a > b")
        elif base.isdigit():
            a = int(base)
            b = hi if step else a
        else:
            raise ValueError("bad item")
        if a < lo or b > hi:
            raise ValueError("out of range")
        out.update(range(a, b + 1, s))
    return out


def next_run(expr, after):
    parts = expr.split()
    if len(parts) != 5:
        raise ValueError("need 5 fields")
    mins, hours, doms, months, dows = (_field(p, lo, hi) for p, (lo, hi) in zip(parts, _RANGES))
    dows = {0 if d == 7 else d for d in dows}
    dom_star, dow_star = parts[2] == "*", parts[4] == "*"

    def day_ok(d):
        dom_hit = d.day in doms
        dow_hit = (d.isoweekday() % 7) in dows
        if dom_star and dow_star:
            return True
        if dom_star:
            return dow_hit
        if dow_star:
            return dom_hit
        return dom_hit or dow_hit

    start = after.replace(second=0, microsecond=0) + datetime.timedelta(minutes=1)
    day = start.date()
    for _ in range(366 * 9):  # leap days can be 8 years apart
        if day.month in months and day_ok(day):
            for h in sorted(hours):
                for mi in sorted(mins):
                    cand = datetime.datetime(day.year, day.month, day.day, h, mi)
                    if cand >= start:
                        return cand
        day += datetime.timedelta(days=1)
    raise ValueError("never matches")


# ---------------------------------------------------------------- h2 template engine
_TOKEN = re.compile(r"(\{\{.*?\}\}|\{%.*?%\}|\{#.*?#\})", re.S)
_MISSING = object()


def _lookup(expr, scopes):
    parts = expr.split(".")
    for scope in reversed(scopes):
        if parts[0] in scope:
            val = scope[parts[0]]
            break
    else:
        return _MISSING
    for p in parts[1:]:
        if isinstance(val, dict):
            if p not in val:
                return _MISSING
            val = val[p]
        elif p.isdigit() and isinstance(val, (list, tuple)):
            i = int(p)
            if i >= len(val):
                return _MISSING
            val = val[i]
        elif hasattr(val, p):
            val = getattr(val, p)
        else:
            return _MISSING
    return val


def _parse(template):
    root = ["root", []]
    stack = [root]
    for tok in _TOKEN.split(template):
        if not tok:
            continue
        cur = stack[-1]
        body = cur[-1] if cur[0] != "if" else cur[1][-1][1]
        if tok.startswith("{#"):
            continue
        if tok.startswith("{{"):
            inner = tok[2:-2].strip()
            name, *filters = [x.strip() for x in inner.split("|")]
            for f in filters:
                if f not in ("raw", "upper"):
                    raise ValueError(f"unknown filter {f}")
            body.append(("var", name, filters))
        elif tok.startswith("{%"):
            words = tok[2:-2].split()
            if not words:
                raise ValueError("empty tag")
            kw = words[0]
            if kw == "if":
                if len(words) == 2 or (len(words) == 3 and words[1] == "not"):
                    node = ["if", [[words[1:], []]], None]
                    body.append(node); stack.append(node)
                else:
                    raise ValueError("bad if")
            elif kw == "elif":
                if cur[0] != "if" or cur[2] is not None or not (len(words) == 2 or (len(words) == 3 and words[1] == "not")):
                    raise ValueError("bad elif")
                cur[1].append([words[1:], []])
            elif kw == "else" and len(words) == 1:
                if cur[0] == "if" and cur[2] is None:
                    cur[2] = True
                    cur[1].append([None, []])
                elif cur[0] == "for" and cur[4] is None:
                    cur[4] = []
                    cur[-1] = cur[4]
                else:
                    raise ValueError("bad else")
            elif kw == "endif" and len(words) == 1:
                if cur[0] != "if":
                    raise ValueError("bad endif")
                stack.pop()
            elif kw == "for":
                if len(words) != 4 or words[2] != "in":
                    raise ValueError("bad for")
                node = ["for", words[1], words[3], [], None, None]
                node[-1] = node[3]
                body.append(node); stack.append(node)
            elif kw == "endfor" and len(words) == 1:
                if cur[0] != "for":
                    raise ValueError("bad endfor")
                stack.pop()
            else:
                raise ValueError(f"unknown tag {kw}")
        else:
            body.append(("text", tok))
    if len(stack) != 1:
        raise ValueError("unclosed block")
    return root[1]


def _cond(words, scopes):
    neg = words[0] == "not"
    v = _lookup(words[-1], scopes)
    t = v is not _MISSING and bool(v)
    return not t if neg else t


def _emit(nodes, scopes, out):
    for n in nodes:
        kind = n[0]
        if kind == "text":
            out.append(n[1])
        elif kind == "var":
            v = _lookup(n[1], scopes)
            s = "" if v is _MISSING or v is None else str(v)
            raw = False
            for f in n[2]:
                if f == "upper":
                    s = s.upper()
                elif f == "raw":
                    raw = True
            out.append(s if raw else html.escape(s, quote=True))
        elif kind == "if":
            for words, body in n[1]:
                if words is None or _cond(words, scopes):
                    _emit(body, scopes, out)
                    break
        elif kind == "for":
            seq = _lookup(n[2], scopes)
            seq = [] if seq is _MISSING or seq is None else list(seq)
            if not seq:
                if n[4] is not None:
                    _emit(n[4], scopes, out)
                continue
            for i, item in enumerate(seq):
                loop = {"index": i + 1, "first": i == 0, "last": i == len(seq) - 1}
                _emit(n[3], scopes + [{n[1]: item, "loop": loop}], out)


def render(template, context):
    out = []
    _emit(_parse(template), [dict(context)], out)
    return "".join(out)


# ---------------------------------------------------------------- w1 bookmarks API
_URL = re.compile(r"^(https?)://([^/?#]+)(.*)$", re.I)


def _norm(url):
    m = _URL.match(url)
    return m.group(1).lower() + "://" + m.group(2).lower() + m.group(3)


def make_app():
    store = {}
    versions = {}
    next_id = [1]

    def etag(i):
        return '"%d-%d"' % (i, versions[i])

    def respond(sr, status, body=None, headers=()):
        hdrs = list(headers)
        data = b""
        if body is not None:
            data = json.dumps(body).encode()
            hdrs.append(("Content-Type", "application/json"))
        hdrs.append(("Content-Length", str(len(data))))
        sr(status, hdrs)
        return [data]

    def err(sr, status, msg, headers=()):
        return respond(sr, status, {"error": msg}, headers)

    def read_json(env):
        ctype = env.get("CONTENT_TYPE", "").split(";")[0].strip().lower()
        if ctype != "application/json":
            return None, "415 Unsupported Media Type"
        n = env.get("CONTENT_LENGTH") or "0"
        raw = env["wsgi.input"].read(int(n)) if n.isdigit() else b""
        try:
            data = json.loads(raw)
        except ValueError:
            return None, "400 Bad Request"
        if not isinstance(data, dict):
            return None, "400 Bad Request"
        return data, None

    def validate(data, partial, own_id=None):
        allowed = {"url", "title", "tags"}
        if set(data) - allowed:
            return None, "unknown field"
        out = {}
        if "url" in data or not partial:
            url = data.get("url")
            if not isinstance(url, str):
                return None, "url required"
            m = _URL.match(url)
            if not m or not m.group(2):
                return None, "bad url"
            out["url"] = url
        if "title" in data:
            t = data["title"]
            if not isinstance(t, str) or len(t) > 200:
                return None, "bad title"
            out["title"] = t
        if "tags" in data:
            tags = data["tags"]
            if not isinstance(tags, list) or not all(isinstance(x, str) for x in tags):
                return None, "bad tags"
            clean = {x.strip().lower() for x in tags}
            if "" in clean:
                return None, "empty tag"
            out["tags"] = sorted(clean)
        return out, None

    def dup(url, own_id=None):
        n = _norm(url)
        for i, b in store.items():
            if i != own_id and _norm(b["url"]) == n:
                return i
        return None

    def app(env, sr):
        method = env["REQUEST_METHOD"].upper()
        path = env.get("PATH_INFO", "")
        if path == "/bookmarks":
            if method == "GET":
                q = parse_qs(env.get("QUERY_STRING", ""))
                try:
                    limit = int(q.get("limit", ["20"])[0])
                    offset = int(q.get("offset", ["0"])[0])
                except ValueError:
                    return err(sr, "400 Bad Request", "bad paging")
                if not 1 <= limit <= 100 or offset < 0:
                    return err(sr, "400 Bad Request", "bad paging")
                items = [store[i] for i in sorted(store)]
                if "tag" in q:
                    t = q["tag"][0].lower()
                    items = [b for b in items if t in b["tags"]]
                return respond(sr, "200 OK", {"items": items[offset:offset + limit], "total": len(items)})
            if method == "POST":
                data, e = read_json(env)
                if e:
                    return err(sr, e, "bad request body")
                clean, e = validate(data, partial=False)
                if e:
                    return err(sr, "422 Unprocessable Entity", e)
                d = dup(clean["url"])
                if d:
                    return err(sr, "409 Conflict", "duplicate", [("Location", f"/bookmarks/{d}")])
                i = next_id[0]; next_id[0] += 1
                store[i] = {"id": i, "url": clean["url"], "title": clean.get("title", clean["url"]), "tags": clean.get("tags", [])}
                versions[i] = 1
                return respond(sr, "201 Created", store[i], [("Location", f"/bookmarks/{i}")])
            return err(sr, "405 Method Not Allowed", "method", [("Allow", "GET, POST")])
        m = re.fullmatch(r"/bookmarks/([^/]+)", path)
        if not m:
            return err(sr, "404 Not Found", "not found")
        sid = m.group(1)
        i = int(sid) if sid.isdigit() else 0
        if method not in ("GET", "PATCH", "DELETE"):
            return err(sr, "405 Method Not Allowed", "method", [("Allow", "GET, PATCH, DELETE")])
        if i not in store:
            return err(sr, "404 Not Found", "not found")
        if method == "GET":
            inm = env.get("HTTP_IF_NONE_MATCH")
            if inm is not None and (inm.strip() == "*" or inm.strip() == etag(i)):
                sr("304 Not Modified", [("ETag", etag(i))])
                return [b""]
            return respond(sr, "200 OK", store[i], [("ETag", etag(i))])
        if method == "DELETE":
            del store[i]
            sr("204 No Content", [])
            return [b""]
        im = env.get("HTTP_IF_MATCH")
        if im is not None and im.strip() != etag(i):
            return err(sr, "412 Precondition Failed", "etag mismatch")
        data, e = read_json(env)
        if e:
            return err(sr, e, "bad request body")
        clean, e = validate(data, partial=True)
        if e:
            return err(sr, "422 Unprocessable Entity", e)
        if "url" in clean:
            d = dup(clean["url"], own_id=i)
            if d:
                return err(sr, "409 Conflict", "duplicate", [("Location", f"/bookmarks/{d}")])
        store[i].update(clean)
        versions[i] += 1
        return respond(sr, "200 OK", store[i], [("ETag", etag(i))])

    return app


# ---------------------------------------------------------------- w2 HTTP cache freshness
def _directives(value):
    out = {}
    for part in (value or "").split(","):
        part = part.strip()
        if not part:
            continue
        k, eq, v = part.partition("=")
        v = v.strip()
        if len(v) >= 2 and v[0] == v[-1] == '"':
            v = v[1:-1]
        out[k.strip().lower()] = v if eq else None
    return out


def _num(d, key):
    v = d.get(key)
    return int(v) if v is not None and v.isdigit() else None


def _date(v):
    if not v:
        return None
    try:
        d = parsedate_to_datetime(v)
    except (TypeError, ValueError, IndexError):
        return None
    if d is None:
        return None
    if d.tzinfo is None:
        d = d.replace(tzinfo=datetime.timezone.utc)
    return d


def _secs(td):
    return int(td.total_seconds() // 1)


def freshness(response_headers, now, shared=False, request_headers=None):
    rh = {k.lower(): v for k, v in response_headers.items()}
    qh = {k.lower(): v for k, v in (request_headers or {}).items()}
    cc = _directives(rh.get("cache-control"))
    rq = _directives(qh.get("cache-control"))
    if "no-store" in cc or (shared and "private" in cc) or "no-store" in rq:
        return ("uncacheable", 0)
    date = _date(rh.get("date"))
    base = date or now
    if shared and _num(cc, "s-maxage") is not None:
        life = _num(cc, "s-maxage")
    elif _num(cc, "max-age") is not None:
        life = _num(cc, "max-age")
    elif "expires" in rh:
        exp = _date(rh["expires"])
        life = max(0, _secs(exp - base)) if exp else 0
    elif _date(rh.get("last-modified")):
        life = max(0, _secs(base - _date(rh["last-modified"])) // 10)
    else:
        life = 0
    age_hdr = rh.get("age", "")
    age = (max(0, _secs(now - date)) if date else 0) + (int(age_hdr) if age_hdr.isdigit() else 0)
    remaining = life - age
    if "no-cache" in cc or "no-cache" in rq:
        return ("revalidate", remaining)
    if _num(rq, "max-age") is not None and age > _num(rq, "max-age"):
        return ("stale", remaining)
    return ("fresh" if remaining > 0 else "stale", remaining)
