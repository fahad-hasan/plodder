// Page check of the SSH button (plan 2026-12-17-plodder-ssh-button, Task 3): the real dashboard (server.ts) on the
// dry-run env (orchestrator/test/dryrun/env.ts serve), opened as http://plodder.test:<port> (a host-resolver rule, so
// the page's hostname is not localhost) with /api/whoami answered by the test where a case needs an owner.
// Nothing touches the PC.
//   node dashboard/test/ssh-ui.cjs
// Env (all optional): PLAYWRIGHT_CORE, CHROME_PATH, BUN (as dryrun-ui.cjs). DASH_URL: check a real dashboard instead
// (no env, no route override; the owner's own browser identity decides), e.g. the PC through Tailscale.

const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PW = process.env.PLAYWRIGHT_CORE || path.join(os.homedir(), '.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core');
const CHROME = process.env.CHROME_PATH || path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell');
const BUN = process.env.BUN || 'bun';
const REPO = path.resolve(__dirname, '..', '..');
const { chromium } = require(PW);

let failures = 0;
const expect = (what, got, want) => {
  const ok = got === want;
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${what}: ${got}${ok ? '' : `  (want ${want})`}`);
  if (!ok) failures++;
};
const TITLE = 'Open an SSH session to this PC';

function startEnv() {
  const child = spawn(BUN, ['run', path.join(REPO, 'orchestrator', 'test', 'dryrun', 'env.ts'), 'serve'], { stdio: ['pipe', 'pipe', 'inherit'] });
  return new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error('env.ts serve did not start in 60 s')), 60_000);
    child.stdout.on('data', (d) => {
      buf += d;
      const line = buf.split('\n').find((l) => l.startsWith('{'));
      if (line) { clearTimeout(t); resolve({ child, env: JSON.parse(line) }); }
    });
    child.on('exit', (c) => reject(new Error(`env.ts exited ${c}`)));
  });
}

/** Opens the page in a fresh context; `who` answers /api/whoami (an object, a status number, or null for the real one). */
async function open(browser, url, who, ctxOpts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, ...ctxOpts });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e)));
  if (who !== null) await page.route('**/api/whoami', (r) => typeof who === 'number'
    ? r.fulfill({ status: who, body: 'boom' })
    : r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(who) }));
  await page.goto(url);
  await page.waitForSelector('#ssh', { timeout: 4000 }).catch(() => {});
  return { ctx, page, errs };
}

(async () => {
  const real = process.env.DASH_URL;
  const started = real ? null : await startEnv();
  let browser;
  try {
    browser = await chromium.launch({ executablePath: CHROME, args: real ? [] : ['--host-resolver-rules=MAP plodder.test 127.0.0.1'] });
    if (real) {
      const { ctx, page, errs } = await open(browser, real, null);
      const user = await page.evaluate(async () => (await (await fetch('/api/whoami')).json()).sshUser ?? '');
      expect('real: whoami gives an SSH user', user !== '', true);
      expect('real: button href', await page.locator('#ssh').getAttribute('href').catch(() => null), `ssh://${encodeURIComponent(user)}@${new URL(real).hostname}`);
      expect('real: page errors', errs.join(' | ') || 'none', 'none');
      await ctx.close();
      return;
    }
    const port = started.env.dash, url = `http://plodder.test:${port}/`;
    const OWNER = { login: 'o@example.com', canEdit: true, owner: '', sshUser: 'u1' };

    let r = await open(browser, url, OWNER);
    expect('desktop owner: button shown', await r.page.locator('#ssh').isVisible().catch(() => false), true);
    expect('desktop owner: href', await r.page.locator('#ssh').getAttribute('href').catch(() => null), `ssh://u1@plodder.test`);
    expect('desktop owner: title', await r.page.locator('#ssh').getAttribute('title').catch(() => null), TITLE);
    expect('desktop owner: aria-label', await r.page.locator('#ssh').getAttribute('aria-label').catch(() => null), TITLE);
    expect('desktop owner: page errors', r.errs.join(' | ') || 'none', 'none');
    await r.ctx.close();

    r = await open(browser, url, OWNER, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    expect('touch screen: pointer is coarse', await r.page.evaluate(() => matchMedia('(pointer: fine)').matches), false);
    expect('touch screen: no button', await r.page.locator('#ssh').count(), 0);
    await r.ctx.close();

    r = await open(browser, url, { login: 'x@example.com', canEdit: false, owner: '' });
    expect('non-owner: no button', await r.page.locator('#ssh').count(), 0);
    await r.ctx.close();

    r = await open(browser, url, 500);
    expect('whoami fails: no button', await r.page.locator('#ssh').count(), 0);
    expect('whoami fails: top bar still there', await r.page.locator('#nowbar').count(), 1);
    expect('whoami fails: page errors', r.errs.join(' | ') || 'none', 'none');
    await r.ctx.close();

    r = await open(browser, `http://127.0.0.1:${port}/`, null);
    expect('on the PC itself (real whoami, localhost): no button', await r.page.locator('#ssh').count(), 0);
    await r.ctx.close();
  } catch (e) {
    console.log('FAIL', e && e.stack || e);
    failures++;
  } finally {
    if (browser) await browser.close();
    if (started) {
      const { child } = started;
      const gone = child.exitCode !== null ? Promise.resolve() : new Promise((res) => child.on('exit', res));
      child.stdin.end(); child.kill('SIGTERM'); await gone;
    }
    console.log(failures ? `${failures} FAILED` : 'ALL OK');
    process.exitCode = failures ? 1 : 0;
  }
})();
