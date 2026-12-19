// Acceptance probe: a generic web runner. It opens a built web project in headless Chromium and reports what a
// user would see. It knows nothing about any particular project: what to press and what must hold comes from the
// `web` block of the project's own acceptance.json (plan amendments 2026-12-07: the harness stays project-agnostic, and
// not everything is a game).
//   node probe.cjs <url> <outdir> [acceptance.json]   ->   one JSON line on stdout
// With a web block: load, run its `start` steps, wait for its `started` condition if it declares one ("never started"
// if it does not hold), then run each step (click, press, hold keys for ms, wait), screenshot after it, and check its
// `expect` list. An expect holds if it is true at any sample during the step or at its end ("must reach"), or, with
// "at": "end", only if it is true when the step ends ("must stay"). Frame rate
// (`fps_min`) and "the picture changes" (`changes`) are expects a project opts into, never defaults. Without a web
// block: load, wait, screenshot; only the always-applied checks (errors, not blank) and the vision judge run.
// Screenshots are compared on a small grey grid (64 x 36), so "blank" and "did the picture change" are numbers. WebGL
// canvases read back blank without preserveDrawingBuffer, which is why this works from screenshots.
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

// ---- minimal PNG decoder (8-bit RGB or RGBA, not interlaced: what Chromium screenshots are)
function decodePng(buf) {
  let pos = 8, width = 0, height = 0, colorType = 0, depth = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos), type = buf.toString("ascii", pos + 4, pos + 8), data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") { width = data.readUInt32BE(0); height = data.readUInt32BE(4); depth = data[8]; colorType = data[9]; }
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  if (depth !== 8 || (colorType !== 2 && colorType !== 6)) throw new Error(`unsupported PNG (depth ${depth}, colour type ${colorType})`);
  const bpp = colorType === 6 ? 4 : 3, stride = width * bpp, raw = zlib.inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[dst + x - bpp] : 0, b = y ? px[dst - stride + x] : 0, c = x >= bpp && y ? px[dst - stride + x - bpp] : 0;
      let v = raw[src + x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[dst + x] = v & 255;
    }
  }
  return { width, height, bpp, px };
}

// Grey grid of 64 x 36 cells (average luminance per cell), plus its spread: a blank or single-colour page has ~0.
function grid(file) {
  const { width, height, bpp, px } = decodePng(fs.readFileSync(file));
  const W = 64, H = 36, g = new Array(W * H).fill(0), n = new Array(W * H).fill(0);
  for (let y = 0; y < height; y += 2) for (let x = 0; x < width; x += 2) {
    const i = (y * width + x) * bpp, cell = Math.min(H - 1, Math.floor((y * H) / height)) * W + Math.min(W - 1, Math.floor((x * W) / width));
    g[cell] += 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]; n[cell]++;
  }
  for (let k = 0; k < g.length; k++) g[k] /= n[k] || 1;
  const mean = g.reduce((a, b) => a + b, 0) / g.length;
  const spread = Math.sqrt(g.reduce((a, b) => a + (b - mean) ** 2, 0) / g.length);
  return { g, mean: Math.round(mean * 10) / 10, spread: Math.round(spread * 10) / 10 };
}
const diff = (a, b) => Math.round((a.g.reduce((s, v, i) => s + Math.abs(v - b.g[i]), 0) / a.g.length) * 10) / 10;

const MIN_CHANGE = 1.5;   // default for `changes`: the grid changed by less than this, the picture did not change

// Evaluated in the page: the current value an expect looks at, and whether it holds.
function pageCheck(e) {
  const cmp = (a, op, b) => {
    switch (op || "==") {
      case "==": return a == b; case "!=": return a != b; case ">": return a > b; case ">=": return a >= b;
      case "<": return a < b; case "<=": return a <= b; default: return false;
    }
  };
  const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length) && getComputedStyle(el).visibility !== "hidden";
  if (e.harness !== undefined) {
    const h = window.__harness;
    const v = h && typeof h === "object" ? h[e.harness] : undefined;
    if (e.value === undefined) return { ok: v !== undefined && v !== null && v !== false, actual: v === undefined ? "unset" : String(v) };
    return { ok: v !== undefined && cmp(v, e.op, e.value), actual: v === undefined ? "unset" : String(v) };
  }
  if (e.selector !== undefined) {
    let el = null;
    try { el = [...document.querySelectorAll(e.selector)].find(visible) || null; } catch (err) { return { ok: false, actual: "bad selector" }; }
    if (!el) return { ok: false, actual: "not visible" };
    const text = (el.innerText || el.textContent || "").trim();
    if (e.text !== undefined) return { ok: text.includes(e.text), actual: text.slice(0, 80) };
    if (e.value !== undefined) {
      const m = text.match(/-?\d+(?:\.\d+)?/);
      return { ok: !!m && cmp(parseFloat(m[0]), e.op, e.value), actual: m ? m[0] : text.slice(0, 40) || "no number" };
    }
    return { ok: true, actual: "visible" };
  }
  if (e.text !== undefined) return { ok: (document.body.innerText || "").includes(e.text), actual: "" };
  return { ok: false, actual: "unknown expect" };
}

// Evaluated in the page: a small snapshot of the state the page publishes, for the judge's timeline (plan
// 2026-12-09-judge-motion). The page decides what it publishes: window.__harness.state() if it defines one, otherwise
// the plain fields of window.__harness (numbers, strings, booleans, one level of nesting, array lengths). The harness
// never interprets the names. Null when the page publishes nothing.
function stateSnap() {
  const h = window.__harness;
  if (!h || typeof h !== "object") return null;
  let src = h;
  if (typeof h.state === "function") { try { src = h.state(); } catch (e) { return { "state()": `error: ${String(e && e.message || e).slice(0, 50)}` }; } }
  if (!src || typeof src !== "object") return null;
  const out = {}; let k = 0;
  const put = (key, v) => {
    if (k >= 24) return;
    if (typeof v === "number" && Number.isFinite(v)) out[key] = Math.round(v * 1000) / 1000;
    else if (typeof v === "boolean") out[key] = v;
    else if (typeof v === "string") out[key] = v.slice(0, 60);
    else if (v === null) out[key] = null;   // empty -> value is the commonest change in a form (an error, a selected id)
    else return;
    k++;
  };
  const entries = (o) => { const r = []; for (const key of Object.keys(o).slice(0, 40)) { try { r.push([key, o[key]]); } catch (e) { /* a getter that throws */ } } return r; };
  for (const [key, v] of entries(src)) {
    if (typeof v === "function") continue;
    if (Array.isArray(v)) put(`${key}.length`, v.length);
    else if (v && typeof v === "object" && !(v instanceof Date)) { for (const [k2, v2] of entries(v).slice(0, 12)) if (!Array.isArray(v2)) put(`${key}.${k2}`, v2); }
    else put(key, v);
  }
  return k ? out : null;
}

const STRIP_MIN_MS = 400;     // a step shorter than this keeps its single screenshot
const TIMELINE_MAX = 40;      // samples kept per step (thinned evenly, first and last kept)

function thin(xs, max) {
  if (xs.length <= max) return xs;
  const r = [];
  for (let i = 0; i < max; i++) r.push(xs[Math.round((i * (xs.length - 1)) / (max - 1))]);
  return r;
}

// What a step did to the page, in words, for the timeline header.
function inputsOf(st) {
  const r = [];
  if (st.call) r.push(`call ${st.call}(${(st.args || []).map((a) => JSON.stringify(a)).join(", ").slice(0, 60)})`);
  if (st.click) r.push(`click ${st.click}`);
  if (typeof st.type === "string") r.push(`type ${/pass|secret|token|card/i.test(String(st.click || "")) ? "(hidden)" : JSON.stringify(st.type.slice(0, 40))}`);   // the text goes into model prompts
  if ((st.press || []).length) r.push(`press ${st.press.join(" ")}`);
  if ((st.hold || []).length) r.push(`hold ${st.hold.join("+")} ${st.ms ?? 1000} ms`);
  else if (st.wait ?? st.ms) r.push(`wait ${st.wait ?? st.ms} ms`);
  return r.join(", ") || "none";
}

function describe(e) {
  if (e.changes) return `the picture changes${e.min ? ` by at least ${e.min}` : ""}`;
  if (e.fps_min !== undefined) return `at least ${e.fps_min} frames per second`;
  if (e.harness !== undefined) return `window.__harness.${e.harness}${e.value === undefined ? " is set" : ` ${e.op || "=="} ${JSON.stringify(e.value)}`}`;
  if (e.at === "end") return `${describe({ ...e, at: undefined })} at the end of the step`;
  if (e.selector !== undefined) return `${e.selector}${e.text !== undefined ? ` shows "${e.text}"` : e.value !== undefined ? ` ${e.op || "=="} ${e.value}` : " is visible"}`;
  if (e.text !== undefined) return `the page shows "${e.text}"`;
  return JSON.stringify(e);
}

(async () => {
  const [url, out, accFile] = process.argv.slice(2);
  if (!url || !out) { console.error("usage: node probe.cjs <url> <outdir> [acceptance.json]"); process.exit(2); }
  fs.mkdirSync(out, { recursive: true });
  const play = accFile ? JSON.parse(fs.readFileSync(accFile, "utf8").replace(/^\uFEFF/, "")).web || null : null;
  const browser = await chromium.launch({ headless: true, args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-angle=d3d11", "--enable-unsafe-swiftshader"] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`page error: ${(e.stack || e.message).split("\n").slice(0, 4).join(" | ")}`));
  page.on("console", (m) => { if (m.type() === "error") errors.push(`console error: ${m.text().slice(0, 300)}`); });
  page.on("requestfailed", (r) => { if (!/favicon/i.test(r.url())) errors.push(`request failed: ${r.url()}`); });
  page.on("response", (r) => { if (r.status() >= 400 && !/favicon/i.test(r.url())) errors.push(`HTTP ${r.status()}: ${r.url()}`); });
  const shots = {}, frames = [], expects = [];
  let n = 0, prev = null;
  const shot = async (name) => {
    const file = `acceptance-${++n}-${name.replace(/[^\w-]+/g, "-").slice(0, 40)}.png`;
    await page.screenshot({ path: path.join(out, file) });
    shots[name] = file;
    const g = grid(path.join(out, file));
    frames.push({ name, file, mean: g.mean, spread: g.spread, change: prev ? diff(prev, g) : null });
    prev = g;
    return g;
  };
  // One step: call a window.__harness function, click, type text, press, hold keys for ms (sampling the expects while
  // held) or wait; then a screenshot. With `watch` (the declared steps), it also records the page's published state
  // every poll (the timeline) and, for a step of STRIP_MIN_MS or more without an fps_min expect, three extra captures
  // (just after the inputs, at a third and at two thirds of the step) that become the step's strip with the screenshot
  // after it. A step that measures frame rate takes no extra captures, so they cannot lower its fps.
  const snap = () => page.evaluate(stateSnap).catch(() => null);
  const runStep = async (st, label, sample, watch) => {
    const samples = [], caps = [], stalls = [];
    const tStep = Date.now();
    const ms0 = st.hold ? st.ms ?? 1000 : st.wait ?? st.ms ?? 0;
    const strip = !!watch && ms0 >= STRIP_MIN_MS && !(st.expect || []).some((e) => e.fps_min !== undefined);
    const capture = async () => { const t = Date.now(); const buf = await page.screenshot({ type: "jpeg", quality: 70 }).catch(() => null); stalls.push(Date.now() - t); if (buf) caps.push({ t: (t - tStep) / 1000, buf }); };
    if (watch) { const s = await snap(); if (s) samples.push({ t: 0, s }); }
    if (st.call) {
      const r = await page.evaluate(({ f, a }) => { const h = window.__harness; if (!h || typeof h[f] !== "function") return `window.__harness.${f} is not a function`; try { const v = h[f](...a); return v && typeof v.then === "function" ? v.then(() => null, (e) => String(e)) : null; } catch (e) { return String(e && e.message || e); } }, { f: st.call, a: st.args || [] });
      if (r) errors.push(`probe: call ${st.call}: ${r}`);
    }
    if (st.click) {
      if (st.click === "center") await page.mouse.click(640, 360);
      else { const el = page.locator(st.click).first(); await el.click({ timeout: 3000 }).catch(() => errors.push(`probe: could not click ${st.click}`)); }
    }
    if (typeof st.type === "string") await page.keyboard.type(st.type, { delay: 20 });
    for (const k of st.press || []) await page.keyboard.press(k);
    const ms = st.hold ? st.ms ?? 1000 : st.wait ?? st.ms ?? 0;
    for (const k of st.hold || []) await page.keyboard.down(k);
    await page.evaluate(() => { window.__probeFrames = { n: 0, t0: performance.now() }; const f = () => { if (!window.__probeFrames) return; window.__probeFrames.n++; requestAnimationFrame(f); }; requestAnimationFrame(f); });
    const t0 = Date.now();
    if (strip) await capture();
    let next = 1;   // the next extra capture: at next/3 of the step
    while (Date.now() - t0 < ms) {
      await page.waitForTimeout(Math.min(250, ms - (Date.now() - t0)));
      if (sample) await sample();
      if (watch) { const s = await snap(); if (s) samples.push({ t: (Date.now() - tStep) / 1000, s }); }
      if (strip && next <= 2 && Date.now() - t0 >= (ms * next) / 3) { await capture(); next++; }
    }
    for (const k of st.hold || []) await page.keyboard.up(k);
    if (sample) await sample();
    if (watch) { const s = await snap(); if (s) samples.push({ t: (Date.now() - tStep) / 1000, s }); }
    // Frames drawn during the step: its frame rate (only an `fps_min` expect judges it).
    const fpsStep = await page.evaluate(() => { const p = window.__probeFrames; window.__probeFrames = null; if (!p) return null; const s = (performance.now() - p.t0) / 1000; return s > 0.2 ? Math.round(p.n / s) : null; }).catch(() => null);   // a step that navigated has no counter
    return { fps: fpsStep, caps, stalls, timeline: samples.length ? { inputs: inputsOf(st), samples: thin(samples, TIMELINE_MAX) } : null };
  };
  // A step's strip: its extra captures and the screenshot after it, as one 2x2 sheet (1280 x 720) labelled with the time
  // into the step, drawn by a second page of the same browser (no image library).
  let sheet = null;
  // Saved only when the picture was still changing during the step (the largest grey-grid change between the moments
  // from a third of the step to its end, measured in the sheet page): a static page or a list that loads at once keeps its full-size
  // screenshot, whose text the judge can read. Returns that change.
  const composeStrip = async (caps, finalFile, stripFile, tEnd) => {
    const tiles = [...caps.map((c) => ({ t: c.t, src: `data:image/jpeg;base64,${c.buf.toString("base64")}` })),
      { t: tEnd, src: `data:image/png;base64,${fs.readFileSync(path.join(out, finalFile)).toString("base64")}` }].slice(-4);
    if (!sheet) sheet = await browser.newPage({ viewport: { width: 1280, height: 764 } });
    const cell = (x) => `<div style="width:640px;height:382px;overflow:hidden;background:#000"><div style="height:22px;padding-left:8px;color:#fff;font:bold 16px/22px sans-serif">+${x.t.toFixed(1)} s</div><img src="${x.src}" style="width:640px;height:360px;display:block"></div>`;
    await sheet.setContent(`<html><body style="margin:0;background:#000;display:grid;grid-template-columns:640px 640px">${tiles.map(cell).join("")}</body></html>`, { waitUntil: "load" });
    const motion = await sheet.evaluate(() => {
      const c = document.createElement("canvas"); c.width = 64; c.height = 36; const x = c.getContext("2d", { willReadFrequently: true });
      const g = [...document.images].map((im) => { x.drawImage(im, 0, 0, 64, 36); const d = x.getImageData(0, 0, 64, 36).data, r = []; for (let i = 0; i < d.length; i += 4) r.push(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]); return r; });
      let m = 0; for (let k = 2; k < g.length; k++) m = Math.max(m, g[k].reduce((s, v, i) => s + Math.abs(v - g[k - 1][i]), 0) / g[k].length);   // from a third of the step on: the first moment after the inputs may still be settling
      return Math.round(m * 10) / 10;
    });
    if (motion >= MIN_CHANGE) await sheet.screenshot({ path: path.join(out, stripFile) });
    return motion;
  };
  try {
    await page.goto(url, { waitUntil: "load", timeout: 30000 });
    await page.waitForTimeout(2500);
    await shot("loaded");
    // What the page publishes for checks: the judge's try tool lists it so the judge can call and read it.
    const harness = await page.evaluate(() => { const h = window.__harness; if (!h || typeof h !== "object") return null; const ks = Object.keys(h).slice(0, 60); return { functions: ks.filter((k) => typeof h[k] === "function"), fields: ks.filter((k) => typeof h[k] !== "function") }; }).catch(() => null);
    let started = null;
    if (play) {
      for (const st of play.start || []) await runStep(st, "start");
      if (play.started) {
        const cond = play.started, t0 = Date.now();
        let r = { ok: false, actual: "" };
        while (Date.now() - t0 < (play.start_timeout_ms ?? 10000)) { r = await page.evaluate(pageCheck, cond); if (r.ok) break; await page.waitForTimeout(250); }
        started = { ok: r.ok, condition: describe(cond), actual: r.actual, ap: cond.ap };
      }
    }
    const fps = await page.evaluate(() => new Promise((res) => {
      let k = 0; const t0 = performance.now();
      const f = () => { k++; if (performance.now() - t0 < 3000) requestAnimationFrame(f); else res(Math.round((k * 1000) / (performance.now() - t0))); };
      requestAnimationFrame(f);
    }));
    await shot("started");
    if (play && (!started || started.ok)) {
      for (const [i, st] of (play.steps || []).entries()) {
        const name = st.name || `step ${i + 1}`;
        const list = (st.expect || []).map((e) => ({ e, ok: false, actual: "" }));
        const sample = async () => {
          for (const x of list) if (!x.ok && !x.e.changes && x.e.fps_min === undefined && x.e.at !== "end") { const r = await page.evaluate(pageCheck, x.e); x.actual = r.actual; if (r.ok) x.ok = true; }
        };
        const before = prev;
        const tStep = Date.now();
        const run = await runStep(st, name, list.length ? sample : null, true);
        const stepFps = run.fps;
        const g = await shot(name);
        const fr = frames[frames.length - 1];
        fr.fps = stepFps;
        if (run.timeline) fr.timeline = run.timeline;
        if (run.caps.length) {
          const stripFile = fr.file.replace(/\.png$/, ".strip.png");
          try { fr.motion = await composeStrip(run.caps, fr.file, stripFile, (Date.now() - tStep) / 1000); if (fr.motion >= MIN_CHANGE) fr.strip = stripFile; } catch (e) { fr.strip_error = e.message.split("\n")[0].slice(0, 120); }   // the harness's own miss, not the project's error
          fr.stall_ms = Math.max(...run.stalls);
        }
        for (const x of list) {
          if (x.e.at === "end") { const r = await page.evaluate(pageCheck, x.e); x.ok = r.ok; x.actual = r.actual; }
          if (x.e.changes) { const d = before ? diff(before, g) : 0; x.ok = d >= (x.e.min ?? MIN_CHANGE); x.actual = String(d); }
          if (x.e.fps_min !== undefined) { x.ok = stepFps !== null && stepFps >= x.e.fps_min; x.actual = String(stepFps); }
          expects.push({ step: name, ap: x.e.ap ?? st.ap, kind: x.e.fps_min !== undefined ? "fps" : x.e.changes ? "changes" : "dom", expect: describe(x.e), ok: x.ok, actual: x.actual });
        }
      }
    }
    const renderer = await page.evaluate(() => {
      const c = document.createElement("canvas"), g = c.getContext("webgl2") || c.getContext("webgl");
      if (!g) return "no WebGL";
      const d = g.getExtension("WEBGL_debug_renderer_info");
      return d ? String(g.getParameter(d.UNMASKED_RENDERER_WEBGL)) : "unknown";
    });
    console.log(JSON.stringify({ ok: true, mode: play ? "declared" : "fallback", errors, fps, renderer, shots, frames, started, expects, harness }));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, mode: play ? "declared" : "fallback", errors: [...errors, `probe: ${e.message.split("\n")[0]}`], shots, frames, expects }));
  } finally {
    await browser.close();
  }
})();
