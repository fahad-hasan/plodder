// Screenshots of a served project from its views file (plan 2026-12-16-shots-runner). Run by orchestrator/src/shots.ts:
//   node shots.cjs <url> <views.json> <outDir> [view names...]
// Opens the page in the browser the end checks use (probe.cjs: GPU through ANGLE), runs the file's prepare once, then
// each view's setup, waits, and saves <name>.png; then sheet.png with every picture on one image. A view may carry
// "dpr": the browser deviceScaleFactor that view wants (default 1); the page is rebuilt, prepare rerun, when it changes.
// A view that throws is reported by name and the others still run. Prints one JSON line: { ok, shots, failed, errors, sheet, renderer }.
// Playwright: the acceptance folder's own install; PLAYWRIGHT_CORE (a playwright-core folder) and CHROME_PATH (a
// headless shell) instead, for the Mac tests.
const fs = require('fs');
const path = require('path');

const [url, viewsFile, outDir, ...only] = process.argv.slice(2);
const GPU_ARGS = ['--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=d3d11', '--enable-unsafe-swiftshader'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (e) => String((e && e.message) || e).split('\n')[0].slice(0, 300);

function chromium() {
  if (process.env.PLAYWRIGHT_CORE) return require(process.env.PLAYWRIGHT_CORE).chromium;
  return require('playwright').chromium;
}

async function main() {
  const spec = JSON.parse(fs.readFileSync(viewsFile, 'utf8').replace(/^﻿/, ''));
  const views = only.length ? spec.views.filter((v) => only.includes(v.name)) : spec.views;
  const viewport = spec.viewport || { width: 1280, height: 800 };
  fs.mkdirSync(outDir, { recursive: true });
  const browser = await chromium().launch({ headless: true, args: GPU_ARGS, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  const result = { ok: true, shots: [], failed: [], errors: [], sheet: undefined, renderer: undefined };
  try {
    let page = null;
    let pageDpr = 1;
    const run = (code) => (code ? page.evaluate(`(async () => { ${code}\n })()`) : Promise.resolve());
    const open = async (dpr) => {
      pageDpr = dpr;
      if (page) await page.close();
      page = await browser.newPage(dpr === 1 ? { viewport } : { viewport, deviceScaleFactor: dpr });
      page.on('pageerror', (e) => result.errors.push(short(e)));
      page.on('console', (m) => { if (m.type() === 'error') result.errors.push(short(m.text())); });
      await page.goto(url, { waitUntil: 'load' });
      await sleep(300);
      await run(spec.prepare);
    };
    await open(1);
    result.renderer = await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl');
      if (!gl) return 'no webgl';
      const d = gl.getExtension('WEBGL_debug_renderer_info');
      return d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    }).catch(() => 'unknown');
    for (const v of views) {
      try {
        const dpr = v.dpr === undefined ? 1 : v.dpr;
        if (v.fresh || dpr !== pageDpr) await open(dpr);
        await run(v.setup);
        await sleep(v.wait === undefined ? 500 : v.wait);
        if (v.hideHud) await page.evaluate((s) => document.querySelectorAll(s).forEach((e) => { e.dataset.shotsVis = e.style.visibility; e.style.visibility = 'hidden'; }), v.hideHud);
        const file = path.join(outDir, `${v.name}.png`);
        await page.screenshot({ path: file });
        if (v.hideHud) await page.evaluate((s) => document.querySelectorAll(s).forEach((e) => { e.style.visibility = e.dataset.shotsVis || ''; delete e.dataset.shotsVis; }), v.hideHud);
        result.shots.push({ name: v.name, file });
      } catch (e) {
        result.failed.push({ name: v.name, error: short(e) });
      }
    }
    if (result.shots.length) {
      // The sheet: every picture, labelled, two to a row, on one image (one read for the reader instead of one per view).
      const cols = result.shots.length === 1 ? 1 : 2, w = 640, h = Math.round((w * viewport.height) / viewport.width);
      const cells = result.shots.map((s) => `<figure><img src="data:image/png;base64,${fs.readFileSync(s.file).toString('base64')}"><figcaption>${s.name}</figcaption></figure>`).join('');
      const sheet = await browser.newPage({ viewport: { width: cols * (w + 8) + 8, height: 200 } });
      await sheet.setContent(`<style>body{margin:0;padding:4px;background:#222;display:grid;grid-template-columns:repeat(${cols},${w}px);gap:8px;padding:8px}
        figure{margin:0}img{width:${w}px;height:${h}px;display:block}figcaption{color:#fff;font:16px sans-serif;padding:4px 0}</style>${cells}`);
      result.sheet = path.join(outDir, 'sheet.png');
      await sheet.screenshot({ path: result.sheet, fullPage: true });
    }
  } finally {
    await browser.close();
  }
  result.ok = result.failed.length === 0 && result.shots.length > 0;
  console.log(JSON.stringify(result));
}

main().catch((e) => {
  console.log(JSON.stringify({ ok: false, shots: [], failed: [], errors: [], problems: [`the screenshot runner failed: ${short(e)}`] }));
  process.exit(1);
});
