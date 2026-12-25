// UI dry run of agent chains (plan 2026-12-12-agent-chains, Task 8a): the real add form and task cards of the real
// dashboard (server.ts) against the dry-run queue, chain.ts and fake OpenCode (orchestrator/test/dryrun/env.ts serve).
// Builds configs 2, 5 and 6 of the dry-run matrix by template, drag and model dropdowns, answers the Planner's two
// question rounds and approves with a note in the card, then retries config 8 (a stalling Coder) once the fake behaves.
// Plan Task 8: the queue starts with tasks of the removed kinds in its queue.json; the finished ones render as history,
// the unfinished one is failed, the form offers only chains and the queue refuses an old kind.
// Nothing touches the PC, OpenCode or a model; everything lives in one temp folder that env.ts removes at the end.
//   node dashboard/test/dryrun-ui.cjs
// Env (all optional): PLAYWRIGHT_CORE (playwright-core folder), CHROME_PATH (headless shell), DRYRUN_SHOTS (screenshot
// folder; default a new folder in the OS temp folder), BUN (bun binary).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PW = process.env.PLAYWRIGHT_CORE || path.join(os.homedir(), '.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core');
const CHROME = process.env.CHROME_PATH || path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell');
const OUT = process.env.DRYRUN_SHOTS || path.join(os.tmpdir(), `plodder-dryrun-ui-${Date.now()}`);
const BUN = process.env.BUN || 'bun';
const REPO = path.resolve(__dirname, '..', '..');
const { chromium } = require(PW);

let failures = 0;
const expect = (what, got, want) => {
  const ok = got === want;
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${what}: ${got}${ok ? '' : `  (want ${want})`}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A plain grey PNG of w x h pixels (the gallery's zoom needs a picture bigger than the window). */
function greyPng(w, h) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const t = Buffer.from(type), l = Buffer.alloc(4), c = Buffer.alloc(4); l.writeUInt32BE(data.length); c.writeUInt32BE(crc(Buffer.concat([t, data]))); return Buffer.concat([l, t, data, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;   // 8-bit greyscale
  const raw = Buffer.alloc((w + 1) * h, 0x80); for (let y = 0; y < h; y++) raw[y * (w + 1)] = 0;   // filter byte 0 per row
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', require('zlib').deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// Tasks of the removed kinds, as the live queue.json holds them (Windows folders): two finished, one left queued.
const HOUR = 3600_000, T0 = Date.now();
const OLD_TASKS = [
  { id: 'oldfeat', dir: 'D:\\Code\\old-game', title: 'Add a pause key', text: 'Add a pause key', kind: 'feature', priority: 'normal', state: 'done', stage: 'build',
    created: T0 - 3 * HOUR, updated: T0 - 2 * HOUR, started: T0 - 3 * HOUR, finished: T0 - 2 * HOUR, job: 'oldfeat-build', runId: '20261211-120000', result: 'run 20261211-120000: done' },
  { id: 'oldchange', dir: 'D:\\Code\\old-game', title: 'Make the title bold', text: 'Make the title bold', kind: 'change', priority: 'normal', state: 'done',
    created: T0 - 2 * HOUR, updated: T0 - HOUR, started: T0 - 2 * HOUR, finished: T0 - HOUR, session: 'ses_old1', result: 'The title is bold now.' },
  { id: 'oldjudge', dir: 'D:\\Code\\old-game', title: 'Judge & Fix (cloud): old-game', text: '', kind: 'judge-fix', priority: 'normal', state: 'queued', judge: 'cloud',
    created: T0 - HOUR, updated: T0 - HOUR },
];

// A Strata engine log for the dashboard to read (its Stats header names the drafter: operator 2026-12-19, "ThinkingCap
// Q6_K . 256K . Dflash2"): the engine's start line with DFlash2 on, and its expert cache.
const FAKE_LOCALAPPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'plodder-dry-lad-'));
fs.mkdirSync(path.join(FAKE_LOCALAPPDATA, 'Strata', 'launch'), { recursive: true });
fs.writeFileSync(path.join(FAKE_LOCALAPPDATA, 'Strata', 'launch', 'dry.engine.log'), [
  '[strata] 2026-12-19 20:10:53 engine started: C:\\strata.exe --serve --pack D:\\packs\\dry-pack --expert-cache auto --draft dflash2 --spec 5',
  'strata generate: expert cache 100 slots, 1.00 GiB of VRAM; policy is', ''].join('\n'));

/** Starts env.ts serve and resolves with its JSON line (ports and folders). */
function startEnv() {
  const child = spawn(BUN, ['run', path.join(REPO, 'orchestrator', 'test', 'dryrun', 'env.ts'), 'serve'], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, LOCALAPPDATA: FAKE_LOCALAPPDATA, DRYRUN_QUEUE_TASKS: JSON.stringify(OLD_TASKS) } });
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

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const { child, env } = await startEnv();
  const DASH = `http://127.0.0.1:${env.dash}`;
  let browser;
  try {
    // Projects (made before the page lists folders) and the Planner's questions for config 2.
    for (const n of ['ui2', 'ui5', 'ui6', 'ui7', 'ui8', 'ui9', 'ui10']) {
      fs.mkdirSync(path.join(env.code, n, 'src'), { recursive: true });
      fs.writeFileSync(path.join(env.code, n, 'src', 'app.js'), "console.log('hi')\n");
    }
    const Q = (id, question) => ({ id, question, options: ['Yes', 'No', 'Only on the main screen'], recommended: 'Yes' });
    fs.writeFileSync(path.join(env.fixtures, 'ui2.json'), JSON.stringify({ rounds: [[Q('q1', 'Show a reset button?'), Q('q2', 'Confirm before reset?')], [Q('q3', 'Where does it go?')]] }));

    browser = await chromium.launch({ executablePath: CHROME });
    // The Queue's cards are checked in one column first; from the Projects part on the window is a desktop's.
    const p = await browser.newPage({ viewport: { width: 950, height: 1000 } });
    const errs = [];
    p.on('pageerror', (e) => errs.push(e.message));
    // The new project checks are refused on purpose (400): the browser logs those, they are not page errors.
    p.on('console', (m) => { if (m.type() === 'error' && !/\/api\/projects\/new$/.test(m.location()?.url ?? '')) errs.push('console: ' + m.text()); });
    await p.goto(`${DASH}/#queue`);
    await p.waitForTimeout(3000);

    // A step's repeated tool calls are one line with a count; a different file, a failed call or a later repeat gets its own line.
    const toolText = await p.evaluate(() => {
      const t = (name, brief, status = 'completed') => ({ name, brief, status }), a = 'src\\a.js', b = 'src\\b.js';
      const el = document.createElement('div');
      el.innerHTML = feedHtml({ now: 2, feed: [{ task: 't1', phase: 'code', session: 'ses_12345678', steps: [{ at: 1, out: 9, genMs: 1, ctx: 9, text: '', thinkTail: '',
        tools: [t('edit', a), t('edit', a), t('edit', a), t('edit', a, 'error'), t('edit', b), t('read', b), t('edit', a)] }] }] });
      return [...el.querySelectorAll('.tools')].map((x) => x.textContent).join(' | ');
    });
    expect('repeated tool calls are counted', toolText, 'edit src\\a.js ×3 | edit src\\a.js (error) | edit src\\b.js | read src\\b.js | edit src\\a.js');
    // A step without tools: its text is a line of its own under the time and the numbers, on a phone too.
    const say = await p.evaluate(() => {
      const el = document.createElement('div'); el.style.width = '390px'; document.body.appendChild(el);
      el.innerHTML = feedHtml({ now: 2, feed: [{ bare: true, session: 'ses_12345678', steps: [{ at: 1, out: 315, genMs: 11000, ctx: 17500, thinkTail: '', tools: [], text: 'Implemented the Imperial Age and its full content: added age 4 research, buildings, Paladin, King, War Training and the fixes for them.' }] }] });
      const row = el.querySelector('.step .stephead').getBoundingClientRect(), t = [...el.querySelectorAll('.step .small')].find((x) => x.textContent.startsWith('Implemented')), b = t.getBoundingClientRect();
      const out = { below: b.top >= row.bottom, left: Math.abs(b.left - row.left) < 1, whole: t.textContent.endsWith('for them.'), oneLine: row.height < 30 }; el.remove(); return out;
    });
    expect('a step\'s text is a line of its own', JSON.stringify(say), '{"below":true,"left":true,"whole":true,"oneLine":true}');

    // The page repaints every 5 s, which can replace a card under an element screenshot: try again.
    const shot = async (name, loc) => {
      const f = path.join(OUT, `${name}.png`);
      for (let k = 0; ; k++) {
        try { await (loc ?? p).screenshot({ path: f, timeout: 4000, ...(loc ? {} : { fullPage: true }) }); break; }
        catch (e) { if (k >= 3) throw e; await p.waitForTimeout(700); }
      }
      console.log('shot', f);
    };
    const chips = async () => (await p.locator('#at-chain .stepchip').evaluateAll((els) => els.map((e) => {
      const sel = e.querySelector('select:not([data-seffort])'); const m = sel ? sel.options[sel.selectedIndex].text : (e.querySelector('.smodel')?.textContent ?? '');
      return e.querySelector('b').textContent + (m ? ` (${m})` : '');
    }))).join(' > ');
    /** Opens a job: on a desktop its row on the left, else a finished job's row in place (an open card stays as it is). */
    const openJob = async (id) => { const side = p.locator(`#qr-${id} [data-qtask]`), o = await side.count() ? side : p.locator(`#q-${id} [data-qopen]`); if (await o.count()) { await o.first().click({ timeout: 5000 }).catch(() => {}); await p.waitForTimeout(300); } };
    const rows = async (id) => (await openJob(id), await p.locator(`#q-${id} .cstep`).evaluateAll((els) => els.map((e) => e.querySelector('b').textContent + ':' + e.querySelector('.chip').textContent))).join(' ');
    const queueJson = async () => (await fetch(`${DASH}/api/queue`)).json();
    const taskOf = async (proj) => (await queueJson()).tasks.find((t) => t.dir.endsWith(`/${proj}`));
    /** Polls the page (it repaints every 5 s) until f() is true. */
    const waitUntil = async (what, f, ms = 60_000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) { if (await f().catch(() => false)) return true; await p.waitForTimeout(500); }
      console.log(`FAIL timed out: ${what}`); failures++; return false;
    };
    const drag = async (from, to) => {
      const c = p.locator('#at-chain .stepchip');
      await c.nth(from).dragTo(c.nth(to), { sourcePosition: { x: 14, y: 12 }, targetPosition: { x: 4, y: 12 } });
      await p.waitForTimeout(300);
    };
    /** Opens the add form for a project, picks a template, lets `edit` change the steps, checks them and submits. */
    async function addChain(proj, tpl, text, want, edit) {
      await p.locator('[data-addtask]').first().click(); await p.waitForTimeout(800);
      const v = (await p.locator('#at-dir option').evaluateAll((os) => os.map((o) => o.value))).find((x) => x.replace(/\\/g, '/').endsWith(`/${proj}`));
      await p.selectOption('#at-dir', v); await p.waitForTimeout(800);
      await p.selectOption('#at-tpl', tpl); await p.waitForTimeout(300);
      await p.fill('#at-text', text);
      if (edit) await edit();
      expect(`${proj} steps`, await chips(), want);
      await shot(`${proj}-form`, p.locator('#addtask'));
      await p.click('#at-submit'); await p.waitForTimeout(1500);
      expect(`${proj} dialog closed`, String(await p.locator('#addtask').evaluate((d) => d.open)), 'false');
      const t = await taskOf(proj);
      console.log(`${proj}: task ${t?.id} ${JSON.stringify(t?.chain)}`);
      return t;
    }

    // Config 2: Feature as the template gives it, with a named image attached (plan 2026-12-14-image-names).
    const png1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const t2 = await addChain('ui2', 'feature', 'Add a reset button. dry:judge-opus=2',
      'Planner (DeepSeek (cloud)) > Approval > Coder (Local) > Judge (Opus (cloud)) > Coder (Local)', async () => {
        // Feature runs straight through with the Planner on Opus (plan 2026-12-19-presets-and-commit-step); this
        // chain checks questions and approval, so it adds an Approval and puts the Planner on DeepSeek.
        expect('feature preset', await chips(), 'Planner (Opus (cloud)) > Coder (Local) > Judge (Opus (cloud)) > Coder (Local)');
        await p.click('#at-plus'); await p.click('#at-menu [data-sadd="approval"]'); await p.waitForTimeout(300);
        await drag(4, 1);
        await p.selectOption('#at-chain [data-smodel="0"]', 'deepseek'); await p.waitForTimeout(300);
        await p.setInputFiles('#at-files', { name: '1-target-world-style.png', mimeType: 'image/png', buffer: png1 }); await p.waitForTimeout(500);
      });
    expect('image keeps its file name', (t2?.images ?? []).map((f) => path.basename(f)).join(','), '1-target-world-style.png');
    // Visual Review with rounds (plan 2026-12-14-art-review-agent): one chip with a rounds dropdown, a Coder built into
    // each round; the queue stores the rounds as ordinary steps.
    const t7 = await addChain('ui7', 'change', 'Match the look of the reference. dry:visual-review-opus=1',
      'Coder (Local) > Visual Review (3 rounds)', async () => {
        await p.click('#at-plus'); await p.click('#at-menu [data-sadd="visual-review"]'); await p.waitForTimeout(300);
        expect('visual review: added with 2 rounds, no separate Coder', await chips(), 'Coder (Local) > Visual Review (2 rounds)');
        await p.selectOption('#at-chain [data-srounds="1"]', '3'); await p.waitForTimeout(300);
        expect('visual review: cloud note counts the rounds', /Visual Review \(Opus\) x3.*stop early/.test(await p.locator('#at-cloud').textContent()), true);
      });
    expect('visual review: queued as 3 review + Coder rounds', (t7?.chain ?? []).map((s) => s.agent).join(','), 'coder,visual-review,coder,visual-review,coder,visual-review,coder');

    // Config 5: Feature (auto), + Quick Review, two drags, Planner on the local model.
    const t5 = await addChain('ui5', 'feature', 'Add dark mode. dry:quick-review-local=0 dry:judge-opus=1',
      'Planner (Local) > Coder (Local) > Quick Review (Local) > Coder (Local) > Judge (Opus (cloud)) > Coder (Local)', async () => {
        await p.click('#at-plus'); await p.click('#at-menu [data-sadd="quick-review"]'); await p.waitForTimeout(300);
        expect('ui5 after + Quick Review', await chips(), 'Planner (Opus (cloud)) > Coder (Local) > Judge (Opus (cloud)) > Coder (Local) > Quick Review (Local) > Coder (Local)');
        await drag(4, 2);   // Quick Review before the Judge
        await drag(5, 3);   // its Coder before the Judge too
        await p.selectOption('#at-chain [data-smodel="0"]', 'local'); await p.waitForTimeout(300);
      });
    // Config 6: Judge (Opus by default), + Judge, drag, remove a Coder, second Judge on DeepSeek.
    const t6 = await addChain('ui6', 'custom', 'Check the scoring. dry:judge-opus=1 dry:judge-deepseek=1',
      'Judge (Opus (cloud)) > Judge (DeepSeek (cloud)) > Coder (Local)', async () => {
        expect('custom preset starts empty', await chips(), '');
        await p.click('#at-plus'); await p.click('#at-menu [data-sadd="judge"]'); await p.waitForTimeout(300);
        await p.click('#at-plus'); await p.click('#at-menu [data-sadd="judge"]'); await p.waitForTimeout(300);
        expect('ui6 after + Judge', await chips(), 'Judge (Opus (cloud)) > Coder (Local) > Judge (Opus (cloud)) > Coder (Local)');
        await drag(2, 1);
        await p.click('#at-chain [data-sdel="3"]'); await p.waitForTimeout(300);
        await p.selectOption('#at-chain [data-smodel="1"]', 'deepseek'); await p.waitForTimeout(300);
      });
    // Config 8: Small change with a Coder that stalls.
    const t8 = await addChain('ui8', 'change', 'Rename the button. dry:coder-local=stall', 'Coder (Local)', async () => {
      // Plan 2026-12-15-coder-effort-dropdown: a local Coder's effort dropdown shows Model default until changed.
      expect('effort: a new Coder shows Model default', await p.locator('#at-chain [data-seffort="0"]').evaluate((x) => x.options[x.selectedIndex].text), 'Model default');
      expect('effort: only Coder-like chips have one', await p.locator('#at-chain [data-seffort]').count(), 1);
      await p.selectOption('#at-chain [data-seffort="0"]', 'low'); await p.waitForTimeout(300);
    });
    expect('effort: queued with the chosen level', JSON.stringify(t8?.chain), JSON.stringify([{ agent: 'coder', model: 'local', effort: 'low' }]));
    expect('submitted steps ui5', JSON.stringify(t5?.chain), JSON.stringify([{ agent: 'planner', model: 'local' }, { agent: 'coder', model: 'local' }, { agent: 'quick-review', model: 'local' }, { agent: 'coder', model: 'local' }, { agent: 'judge', model: 'opus' }, { agent: 'coder', model: 'local' }]));
    expect('submitted steps ui6', JSON.stringify(t6?.chain), JSON.stringify([{ agent: 'judge', model: 'opus' }, { agent: 'judge', model: 'deepseek' }, { agent: 'coder', model: 'local' }]));

    // Config 2 in the card: round 1, round 2, approval with a note.
    const c2 = `#q-${t2.id}`;
    await waitUntil('ui2 round 1 questions', async () => (await p.locator(`${c2} input[name="q1"]`).count()) > 0);
    await shot('ui2-round1', p.locator(c2));
    await p.locator(`${c2} input[name="q1"][value="b"]`).check();
    await p.locator(`${c2} [data-qform] button[type=submit]`).click();
    await waitUntil('ui2 round 2 questions', async () => (await p.locator(`${c2} input[name="q3"]`).count()) > 0);
    await p.locator(`${c2} input[name="q3-text"]`).fill('Only on the main screen');
    await shot('ui2-round2', p.locator(c2));
    await p.locator(`${c2} [data-qform] button[type=submit]`).click();
    await waitUntil('ui2 approval', async () => (await p.locator(`${c2} [data-capprove]`).count()) > 0);
    await p.locator(`${c2} details[data-plan] summary`).click(); await p.waitForTimeout(1500);
    expect('ui2 approval shows the plan', String((await p.locator(`${c2} details[data-plan] .md`).textContent()).includes('Written by planner-deepseek')), 'true');
    await p.fill(`${c2} textarea[data-anote]`, 'Keep the reset button small.');
    await shot('ui2-approval', p.locator(c2));
    // Chain messages (plan 2026-12-18-chain-messages): a chain that has not finished takes a message from its card.
    await p.locator(`${c2} details[data-msgbox] summary`).click();
    await p.fill(`${c2} textarea[data-cmsg]`, 'Use 5 runs, not 10.');
    await p.locator(`${c2} [data-csend]`).click();
    await waitUntil('ui2 message listed', async () => (await p.locator(`${c2} .cmsgs li`).count()) === 1);
    expect('ui2 message waits for a step', String((await p.locator(`${c2} .cmsgs li`).first().innerText()).includes('waits for a step')), 'true');
    expect('ui2 message box emptied', await p.inputValue(`${c2} textarea[data-cmsg]`), '');
    await shot('ui2-message', p.locator(c2));
    await p.locator(`${c2} [data-capprove]`).click();

    // Config 8: failed as stuck; the fake behaves; Retry from the card.
    const c8 = `#q-${t8.id}`;
    await waitUntil('ui8 failed', async () => (await p.locator(`${c8} [data-retry]`).count()) > 0);
    await openJob(t8.id);
    expect('ui8 retry button', (await p.locator(`${c8} [data-retry]`).textContent()).trim(), 'Retry from step 1');
    expect('ui8 rows when failed', await rows(t8.id), 'Coder:failed');
    expect('ui8 error says stuck', String((await p.locator(c8).textContent()).includes('stuck')), 'true');
    await shot('ui8-failed', p.locator(c8));
    await fetch(`${env.fake}/_fake/behave`, { method: 'POST' });
    await p.locator(`${c8} [data-retry]`).click();

    // Final states.
    const done = async (id) => (await queueJson()).tasks.find((t) => t.id === id)?.state === 'done';
    for (const [id, name] of [[t2.id, 'ui2'], [t5.id, 'ui5'], [t6.id, 'ui6'], [t8.id, 'ui8']]) await waitUntil(`${name} done`, () => done(id), 90_000);
    await p.waitForTimeout(6000);   // one repaint with the final state
    expect('ui2 rows', await rows(t2.id), 'Planner:done Approval:approved Coder:done Judge:done Coder:done');
    expect('ui5 rows', await rows(t5.id), 'Planner:done Coder:done Quick Review:done Coder:skipped Judge:done Coder:done');
    expect('ui6 rows', await rows(t6.id), 'Judge:done Judge:done Coder:done');
    // The skipped Coder says why; "Your note" is only the operator's note at an Approval, not the runner's reason.
    expect('ui5 skipped step text', (await p.locator(`#q-${t5.id} .cstep`).nth(3).locator('.sout').allTextContents()).join(' | '), 'Nothing to fix, so this step was skipped.');
    // A step row opens its session in Plodder; no link out to OpenCode on the steps.
    expect('step rows: no Open link to OpenCode', String(await p.locator(`#q-${t5.id} .cstep a.btn`).count()), '0');
    await p.locator(`#q-${t5.id} .cstep .row.tap`).first().click(); await p.waitForTimeout(600);
    expect('step row tap opens its session in Projects', /^#projects\/sess%3A/.test(await p.evaluate(() => location.hash)), true);
    await p.goto(p.url().split('#')[0] + '#queue'); await p.waitForTimeout(800); await openJob(t2.id); await openJob(t5.id);
    expect('ui2 approval note', (await p.locator(`#q-${t2.id} .cstep`).nth(1).locator('.sout').allTextContents()).join(' | '), 'Your note: Keep the reset button small.');
    expect('ui2 message delivered', String((await p.locator(`#q-${t2.id} .cmsgs li`).first().innerText()).includes('delivered')), 'true');
    expect('ui2 finished chain has no message box', String(await p.locator(`#q-${t2.id} [data-cmsg]`).count()), '0');
    // Screenshot gallery (plan 2026-12-19-screenshot-gallery-and-tool): pictures saved in the project while the chain
    // ran, however they were taken, on the chain card and the session page; one saved before the chain is left out.
    const PNG1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');
    fs.mkdirSync(path.join(env.code, 'ui2', 'shots', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(env.code, 'ui2', 'shots', 'before.png'), PNG1); fs.utimesSync(path.join(env.code, 'ui2', 'shots', 'before.png'), 1000, 1000);
    fs.writeFileSync(path.join(env.code, 'ui2', 'shots', 'deep', 'after.png'), PNG1);
    fs.writeFileSync(path.join(env.code, 'ui2', 'shots', 'newest.png'), greyPng(2400, 1500)); fs.utimesSync(path.join(env.code, 'ui2', 'shots', 'newest.png'), new Date(Date.now() + 5000), new Date(Date.now() + 5000));
    await p.locator(`#q-${t2.id} details[data-shots] summary`).click();
    await waitUntil('ui2 gallery loads', async () => (await p.locator(`#q-${t2.id} .shotgrid .shot`).count()) > 0);
    expect('ui2 gallery: only the pictures saved during the chain', String(await p.locator(`#q-${t2.id} .shotgrid .shot`).count()), '2');
    expect('ui2 gallery: grouped under the step that was running', String((await p.locator(`#q-${t2.id} .shotgroup`).first().innerText()).includes('Step 5')), 'true');
    expect('ui2 gallery: summary counts them', String((await p.locator(`#q-${t2.id} details[data-shots] summary`).innerText()).includes('2')), 'true');
    await p.locator(`#q-${t2.id} .shotgrid .shot`).first().click(); await p.waitForTimeout(300);
    const big = async () => await p.locator('#shotview > img').getAttribute('src');
    expect('gallery viewer opens the newest picture', String((await big()).includes('newest.png')), 'true');
    // Low-res copies in the grid and the strip; the viewer shows the original and a tap zooms it to real size and back.
    expect('gallery grid uses small copies', String((await p.locator(`#q-${t2.id} .shotgrid img`).first().getAttribute('src')).startsWith('/api/files/thumb?')), 'true');
    expect('gallery viewer shows the original', String((await big()).startsWith('/api/files/raw?')), 'true');
    expect('gallery thumbnail route answers with a picture', String((await p.evaluate(async (u) => (await fetch(u)).headers.get('content-type'), await p.locator(`#q-${t2.id} .shotgrid img`).first().getAttribute('src')))), 'image/png');
    // On a phone the picture gives way, not the buttons: the bar keeps its height and sits below the picture.
    const vp = p.viewportSize(); await p.setViewportSize({ width: 430, height: 760 }); await p.waitForTimeout(200);
    const box = async (s) => await p.locator(s).boundingBox();
    const [ib, bb, sb] = [await box('#shotview > img'), await box('#shotview .shotbar'), await box('#shotview .shotstrip')];
    expect('gallery viewer on a phone: the bar keeps its height', String(bb.height >= 28), 'true');
    expect('gallery viewer on a phone: picture, bar and strip do not overlap', String(ib.y + ib.height <= bb.y + 1 && bb.y + bb.height <= sb.y + 1 && sb.y + sb.height <= 760), 'true');
    const tappable = (s) => p.evaluate((s) => { const el = document.querySelector(s), r = el.getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest(s) === el; }, s);
    expect('gallery viewer on a phone: Close can be tapped', String(await tappable('#shotview [data-shotclose]')), 'true');
    expect('gallery viewer on a phone: Older can be tapped', String(await tappable('#shotview [data-shotnav="1"]')), 'true');
    await p.setViewportSize(vp); await p.waitForTimeout(200);
    // A tap zooms to real size around the point tapped, and the bar (Close) stays on screen (operator 2026-12-21:
    // "the gallery zoom doesn't work properly": the picture shrank to the room left above the bar).
    const fit = await box('#shotview > img'), tapAt = { x: fit.x + fit.width * 0.75, y: fit.y + fit.height * 0.6 };
    await p.mouse.click(tapAt.x, tapAt.y); await p.waitForTimeout(300);
    expect('gallery viewer: a tap zooms to real size', String(await p.locator('#shotview.zoomed').count()), '1');
    const zb = await box('#shotview > img');
    expect('gallery viewer: zoomed is the real size', `${Math.round(zb.width)}x${Math.round(zb.height)}`, '2400x1500');
    expect('gallery viewer: the tapped point stays under the tap', String(Math.abs(zb.x + 0.75 * zb.width - tapAt.x) <= 3 && Math.abs(zb.y + 0.6 * zb.height - tapAt.y) <= 3), 'true');
    expect('gallery viewer: zoomed, Close can be clicked', String(await tappable('#shotview [data-shotclose]')), 'true');
    // Zoomed, the picture moves with the pointer (operator 2026-12-21: "I cant drag or move the pic when zoomed in"):
    // a mouse drag pans and does not zoom out; a finger may pan both ways.
    const scr = () => p.evaluate(() => { const v = document.querySelector('#shotview'); return { l: v.scrollLeft, t: v.scrollTop }; });
    const s0 = await scr();
    await p.mouse.move(tapAt.x, tapAt.y); await p.mouse.down(); await p.mouse.move(tapAt.x - 100, tapAt.y - 50, { steps: 5 }); await p.mouse.move(tapAt.x - 200, tapAt.y - 100, { steps: 5 }); await p.mouse.up();
    await p.waitForTimeout(200);
    const s1 = await scr();
    expect('gallery viewer: a mouse drag pans the zoomed picture', `${Math.round(s1.l - s0.l)},${Math.round(s1.t - s0.t)}`, '200,100');
    expect('gallery viewer: a drag does not zoom out', String(await p.locator('#shotview.zoomed').count()), '1');
    expect('gallery viewer: zoomed, a finger pans both ways', await p.locator('#shotview > img').evaluate((i) => getComputedStyle(i).touchAction), 'auto');
    await p.mouse.click(tapAt.x, tapAt.y); await p.waitForTimeout(200);
    expect('gallery viewer: a second tap fits it again', String(await p.locator('#shotview.zoomed').count()), '0');
    await p.locator('#shotview > img').click(); await p.waitForTimeout(200);
    await p.locator('#shotview > img').click(); await p.waitForTimeout(200);
    expect('gallery viewer: another tap fits it again', String(await p.locator('#shotview.zoomed').count()), '0');
    expect('gallery viewer names it', String((await p.locator('#shotview').innerText()).includes('shots/newest.png')), 'true');
    // Swipe left for the next (older) picture, right to come back; a strip of thumbnails along the bottom, the open one marked.
    expect('gallery viewer: a thumbnail per picture', String(await p.locator('#shotview .shotstrip img').count()), '2');
    expect('gallery viewer: the open thumbnail is marked', String(await p.locator('#shotview .shotstrip .on').count()), '1');
    const swipe = (dx) => p.evaluate((dx) => {
      const el = document.querySelector('#shotview'), t = (x) => new Touch({ identifier: 1, target: el, clientX: x, clientY: 300 });
      el.dispatchEvent(new TouchEvent('touchstart', { touches: [t(200)], changedTouches: [t(200)], bubbles: true }));
      el.dispatchEvent(new TouchEvent('touchend', { touches: [], changedTouches: [t(200 + dx)], bubbles: true }));
    }, dx);
    await swipe(-120); await p.waitForTimeout(200);
    expect('gallery viewer: swipe left shows the older picture', String((await big()).includes('after.png')), 'true');
    await swipe(120); await p.waitForTimeout(200);
    expect('gallery viewer: swipe right goes back', String((await big()).includes('newest.png')), 'true');
    await p.locator('#shotview .shotstrip button').nth(1).click(); await p.waitForTimeout(200);
    expect('gallery viewer: a tap on a thumbnail opens it', String((await big()).includes('after.png')), 'true');
    await p.keyboard.press('Escape'); await p.waitForTimeout(200);
    expect('gallery viewer closes on Escape', String(await p.locator('#shotview').isVisible()), 'false');
    await shot('ui2-gallery', p.locator(`#q-${t2.id}`));
    const gst2 = (await (await fetch(`${DASH}/api/queue/chain?id=${t2.id}`)).json()).state;
    await p.goto(p.url().split('#')[0] + '#projects/sess%3A' + gst2.steps[4].sessions[0]); await p.waitForTimeout(2500);
    // Recent steps and Screenshots are two tabs (operator 2026-12-19); the second is the same gallery as the queue's.
    expect('session page: steps tab shown first', String(await p.locator('#main .spane[data-spane="steps"]').isVisible()), 'true');
    // No name line above the steps: the page's own heading has it, with Open (operator 2026-12-22).
    expect('session page: no session line above the steps', String(await p.locator('#main .spane[data-spane="steps"] .tid').count()), '0');
    expect('session page: Open is still in the heading', String(await p.locator('#main a, #main button').filter({ hasText: /^\s*Open/ }).count() > 0), 'true');
    await p.locator('#main [data-stab="shots"]').click();
    await waitUntil('session screenshots tab shows', async () => await p.locator('#main .spane[data-spane="shots"] .shotgrid .shot').first().isVisible().catch(() => false));
    expect('session page gallery: the pictures saved since the session started', String(await p.locator('#main .shotgrid .shot').count()), '2');
    expect('session page: the steps are hidden on the screenshots tab', String(await p.locator('#main .spane[data-spane="steps"]').isVisible()), 'false');
    expect('session page: the tab counts the pictures', String((await p.locator('#main [data-stab="shots"]').innerText()).includes('2')), 'true');
    await p.locator('#main .shotgrid .shot').first().click(); await p.waitForTimeout(300);
    expect('session page gallery: opens the viewer with its strip', String(await p.locator('#shotview .shotstrip img').count()), '2');
    await p.keyboard.press('Escape'); await p.waitForTimeout(200);
    await p.waitForTimeout(16000);
    expect('session page: the screenshots tab survives the refresh', String(await p.locator('#main .shotgrid .shot').count()), '2');
    await p.locator('#main [data-stab="steps"]').click(); await p.waitForTimeout(300);
    await p.setViewportSize({ width: 1000, height: 900 }); await p.locator('#main [data-stab="charts"]').click(); await p.waitForTimeout(300);
    expect('session page: charts have their own tab', String(await p.locator('#main .spane[data-spane="steps"]').isVisible()) + ' ' + await p.locator('#main .spane[data-spane="charts"]').isVisible() + ' ' + /\/charts$/.test(await p.evaluate(() => location.hash)), 'false true true');
    await p.locator('#main [data-stab="steps"]').click(); await p.setViewportSize({ width: 1400, height: 1000 }); await p.waitForTimeout(300);
    expect('session page: a wide screen shows steps and charts together', String(await p.locator('#main .spane[data-spane="steps"]').isVisible()) + ' ' + await p.locator('#main .spane[data-spane="charts"]').isVisible(), 'true true');
    expect('session page: back to the steps tab', String(await p.locator('#main .spane[data-spane="steps"]').isVisible()), 'true');
    await p.setViewportSize({ width: 950, height: 1000 }); await p.goto(p.url().split('#')[0] + '#queue'); await p.waitForTimeout(800);
    expect('ui8 rows after retry', await rows(t8.id), 'Coder:done');
    for (const id of [t2.id, t5.id, t6.id, t8.id]) await openJob(id);
    for (const [id, name] of [[t2.id, 'ui2'], [t5.id, 'ui5'], [t6.id, 'ui6'], [t8.id, 'ui8']]) await shot(`${name}-done`, p.locator(`#q-${id}`));
    await shot('queue-final');
    // Model controls on the Now page (plan 2026-12-19-plodder-model-controls): the tray's models, the live coder
    // marked, hidden ones left out; "Make live coder" asks first, then runs as a queue model job. Own page: the
    // checks after this one use p on the Queue view.
    {
      const mp = await browser.newPage({ viewport: { width: 430, height: 900 } });
      // Operator 2026-12-19: the Model card lives on Stats, not Now (plan 2026-12-19-stats-empty-states).
      await mp.goto(`${DASH}/#now`); await mp.waitForSelector('.nowpage', { timeout: 20_000 }).catch(() => {}); await mp.waitForTimeout(1500);
      expect('model card: not on Now', String(await mp.locator('.nowpage .mcard').count()), '0');
      await mp.goto(`${DASH}/#stats`); await mp.waitForSelector('.mcard .mdl-row', { timeout: 20_000 }).catch(() => {});
      // Operator 2026-12-19: "move the models on top of the stats": the Model card is the first thing on Stats.
      // The header names the live model, its context and its drafter, not the served name (operator 2026-12-19).
      expect('stats header: model name, context and drafter', (await mp.locator('.shead .muted').first().innerText()).split(/\s*·?\s*busy/)[0], 'Dry Q6 · 64K · DFlash2');
      // Operator 2026-12-19 (phone): the card sits after the header and its lines, before the Generation tiles.
      expect('model card: after the Stats header, before the tiles', String(await mp.evaluate(() => { const c = document.querySelector('.mcard'), h = document.querySelector('.shead'), t = document.querySelector('.strip, .strip-empty'); return !!(c && h && t && (h.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING) && (c.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING)); })), 'true');
      // Stats at phone width (plan 2026-12-19-stats-empty-states): Machine labels on one line with a real bar;
      // charts with nothing to show say so; no tile shows 0 or "-" for a range with no requests; distinct axis
      // ticks; spend amounts on one line.
      await mp.waitForSelector('.charts .card.chart svg', { timeout: 60_000 }).catch(() => {});
      const mach = await mp.locator('.machine .mgrid > .mrow').evaluateAll((rs) => rs.map((r) => ({ k: r.querySelector('.grow')?.textContent, lh: r.querySelector('.grow')?.getBoundingClientRect().height, bw: (r.querySelector('.meter, .segbar')?.getBoundingClientRect().width) ?? 0 })));
      expect('stats: machine labels on one line, bars full width', mach.filter((m) => !(m.lh < 24 && m.bw > 120)).map((m) => `${m.k} ${Math.round(m.lh)}px ${Math.round(m.bw)}px`).join('; ') || `ok ${mach.length}`, `ok ${mach.length}`);
      expect('stats: machine rows found', String(mach.length >= 2), 'true');
      const empties = await mp.locator('.charts .card.chart').evaluateAll((cs) => cs.filter((c) => c.querySelector('.cempty')).map((c) => c.querySelector('.ct b').textContent));
      expect('stats: charts with nothing measured say so', ['Generation speed', 'Prompt reading speed'].filter((x) => !empties.includes(x)).join(', '), '');
      expect('stats: an empty chart draws no axes', String(await mp.locator('.charts .card.chart:has(.cempty) svg').count()), '0');
      const ticks = await mp.locator('.charts svg').evaluateAll((ss) => ss.map((s) => [...s.querySelectorAll('text.yt')].map((x) => x.textContent)).filter((l) => new Set(l).size !== l.length));
      expect('stats: axis ticks distinct', JSON.stringify(ticks), '[]');
      // A tile with nothing measured shows "-" and says why; it never shows a made-up 0 % or 0 s.
      const tiles = await mp.locator('.strip .sc').evaluateAll((cs) => cs.map((c) => [c.querySelector('.sk').textContent, c.querySelector('.sv').textContent, c.querySelector('.ss').textContent]));
      const badTiles = tiles.filter(([k, v, sub]) => (v === '-' && !/^(nothing|no )/i.test(sub)) || /^0 reused, 0 read$/.test(sub) || (k === 'First token' && v === '0s'));
      expect('stats: empty tiles say why, no made-up zeros', JSON.stringify(badTiles), '[]');
      expect('stats: tiles or the no-requests line shown', String(tiles.length === 5 || (await mp.locator('.strip-empty').count()) === 1), 'true');
      // One text line per amount (a two-line label makes the whole row tall, so count the text's own lines).
      const spend = await mp.locator('.card.chart table td.mono').evaluateAll((ts) => ts.filter((x) => { const r = document.createRange(); r.selectNodeContents(x); return new Set([...r.getClientRects()].map((q) => Math.round(q.top))).size > 1; }).map((x) => x.textContent));
      expect('stats: spend amounts on one line', spend.join(' | '), '');
      await mp.screenshot({ path: path.join(OUT, 'stats-phone.png'), fullPage: true }).catch(() => {});
      // Desktop (operator 2026-12-19): the Model card and the tiles share one row, the card a third, the tiles two thirds.
      await mp.setViewportSize({ width: 1600, height: 1000 }); await mp.waitForTimeout(300);
      const row = await mp.evaluate(() => { const c = document.querySelector('.toprow > .mcard')?.getBoundingClientRect(), s = document.querySelector('.toprow > .strip, .toprow > .strip-empty')?.getBoundingClientRect();
        return c && s ? `${Math.abs(c.top - s.top) < 2 ? 'one row' : 'stacked'} ${(c.width / s.width).toFixed(1)}` : 'no row'; });
      expect('stats desktop: Model card and tiles in one row, 1/3 and 2/3', row, 'one row 0.5');
      await mp.screenshot({ path: path.join(OUT, 'stats-desktop.png'), fullPage: true }).catch(() => {});
      await mp.setViewportSize({ width: 430, height: 900 }); await mp.waitForTimeout(300);
      expect('stats phone: Model card above the tiles', await mp.evaluate(() => { const c = document.querySelector('.mcard')?.getBoundingClientRect(), s = document.querySelector('.strip, .strip-empty')?.getBoundingClientRect(); return c && s && c.bottom <= s.top ? 'above' : 'not above'; }), 'above');
      expect('model card: one row per shown model', (await mp.locator('.mcard .mdl-row b').allInnerTexts()).join(','), 'Dry Q5,Dry Q6');
      expect('model card: the active model is marked', String((await mp.locator('.mcard .mdl-row', { hasText: 'Dry Q6' }).innerText()).includes('active')), 'true');
      expect('model card: the other model offers Activate', await mp.locator('.mcard .mdl-row', { hasText: 'Dry Q5' }).locator('[data-stack="start"]').innerText(), 'Activate');
      expect('model card: restart and stop are offered', String(await mp.locator('.mcard [data-stack="restart"], .mcard [data-stack="stop"]').count()), '2');
      // Operator 2026-12-19: the running live coder offers no Start; the actions sit apart (no accidental taps).
      expect('model card: no Start on the running live coder', String(await mp.locator('.mcard .mdl-row', { hasText: 'Dry Q6' }).locator('[data-stack]').count()), '0');
      const bx = async (s) => mp.locator(s).boundingBox();
      const make = await bx('.mcard .mdl-row [data-stack="start"]'), rs = await bx('.mcard [data-stack="restart"]'), sp = await bx('.mcard [data-stack="stop"]');
      expect('model card: actions at least 24 px below the model buttons', String(rs.y - (make.y + make.height) >= 24), 'true');
      expect('model card: Restart and Stop at least 24 px apart', String(sp.x - (rs.x + rs.width) >= 24 || sp.y - (rs.y + rs.height) >= 24), 'true');
      expect('model card: Stop marked as dangerous', String(await mp.locator('.mcard [data-stack="stop"]').evaluate((b) => b.classList.contains('danger'))), 'true');
      await mp.locator('.mcard [data-stack="restart"]').click(); await mp.waitForTimeout(300);
      expect('model card: Restart asks in a modal', String(await mp.locator('#ask').evaluate((d) => d.open && d.matches(':modal'))), 'true');
      await mp.locator('#ask-no').click(); await mp.waitForTimeout(300);
      await mp.locator('.mcard .mdl-row', { hasText: 'Dry Q5' }).locator('[data-stack="start"]').click(); await mp.waitForTimeout(300);
      expect('model card: asks before switching', String((await mp.locator('#ask').innerText()).includes('Dry Q5')), 'true');
      // The dry run's model job ends at once, so the queue's "Starting" status may already be gone: check the answer's
      // status and the job the queue wrote (Playwright's response.text() hung here on a POST nobody read).
      const answer = mp.waitForResponse((r) => r.url().endsWith('/api/queue/stack'), { timeout: 20_000 });
      await mp.locator('#ask-yes').click({ timeout: 10_000 });
      const res = await answer.catch(() => null);
      expect('model card: the queue took the start', res ? String(res.status()) : 'no answer', '200');
      const jobsDir = path.join(env.tmp, 'harness', 'queue', 'jobs');
      const jobArgs = fs.readdirSync(jobsDir).filter((f) => /^stack-start-.*\.args\.json$/.test(f)).map((f) => fs.readFileSync(path.join(jobsDir, f), 'utf8'));
      expect('model card: a start job for Dry Q5', jobArgs.join(' '), '{"stack":"start","model":"dry-q5"}');
      // A switch in progress is not an outage (operator 2026-12-19, plan 2026-12-19-switch-progress). The dry run's
      // model job ends at once, so the page's answers are rewritten to the minute a real switch takes: the queue's
      // model job under way, the model and OpenCode not answering (both restart).
      await mp.route('**/api/now', async (r) => {
        const res = await r.fetch(), j = await res.json();
        j.modelUp = false; j.queue = { ...j.queue, stackAction: 'Starting Dry Q5', loading: 'default', status: 'Starting Dry Q5 (21s)' };
        await r.fulfill({ response: res, json: j });
      });
      await mp.route('**/api/stats?*', async (r) => {
        const res = await r.fetch(), j = await res.json();
        j.modelUp = false; j.services = j.services.map((s) => (s.name === 'Model server' || s.name === 'OpenCode' ? { ...s, up: false } : s));
        await r.fulfill({ response: res, json: j });
      });
      await mp.goto(`${DASH}/#stats`); await mp.waitForSelector('.shead h1', { timeout: 20_000 }).catch(() => {}); await mp.waitForTimeout(2500);
      expect('switch: Stats title says what is starting', await mp.locator('.shead h1').innerText().catch(() => 'none'), 'Starting Dry Q5');
      expect('switch: the Model card shows the elapsed time', String((await mp.locator('.mcard').innerText()).includes('Starting Dry Q5 (21s)')), 'true');
      expect('switch: no second bar in the Stats header', String(await mp.locator('.shead .meter.indet').count()), '0');
      expect('switch: the live row says starting, not stopped', (await mp.locator('.mcard .mdl-row .pill, .mcard .mdl-row .chip').allInnerTexts().catch(() => [])).join(','), 'starting');
      expect('switch: the Model card shows the bar', String(await mp.locator('.mcard .meter.indet').count()), '1');
      expect('switch: the top bar does not say Model down', String((await mp.locator('#nowbar').innerHTML()).includes('Model down')), 'false');
      await mp.goto(`${DASH}/#now`); await mp.waitForSelector('.nowpage', { timeout: 20_000 }).catch(() => {}); await mp.waitForTimeout(1500);
      expect('switch: the Now page does not say Model down', String((await mp.locator('.nowpage').innerText()).includes('Model down')), 'false');
      expect('switch: the Now page says what is starting', String((await mp.locator('.nowpage').innerText()).includes('Starting Dry Q5')), 'true');
      await mp.screenshot({ path: path.join(OUT, 'switch-now.png') }).catch(() => {});
      await mp.goto(`${DASH}/#stats`); await mp.waitForTimeout(1500);
      await mp.screenshot({ path: path.join(OUT, 'switch-stats.png') }).catch(() => {});
      await mp.close();
    }
    // The Add task form names the local model and its own effort, as tags (operator 2026-12-25): what "Model default" means.
    {
      const tp = await browser.newPage({ viewport: { width: 1200, height: 900 } });
      const setup = (effort) => ({ vision: 'cpu', effort, drafting: 'DFlash2' });
      await tp.route('**/api/stack', (r) => r.fulfill({ json: { live: 'b', canEdit: true, errors: [], models: [{ id: 'a', name: 'Dry IQ3', live: false, setup: setup('low') }, { id: 'b', name: 'Dry Q6', live: true, setup: setup('xhigh') }] } }));
      await tp.goto(`${DASH}/#queue`); await tp.waitForSelector('[data-addtask]', { timeout: 20_000 });
      await tp.evaluate(() => openAddTask('', 'pick')); await tp.waitForSelector('#at-mtags .kchip', { timeout: 5000 }).catch(() => {});
      expect('add task: the active model and its effort as tags', (await tp.locator('#at-mtags .kchip').allInnerTexts()).join(' | '), 'Dry Q6 | Extra high effort');
      await tp.screenshot({ path: path.join(OUT, 'addtask-tags.png') });
      await tp.setViewportSize({ width: 390, height: 844 }); await tp.waitForTimeout(300);
      expect('add task: the tags fit a phone', String(await tp.locator('#at-mtags').evaluate((x) => x.scrollWidth <= x.clientWidth)), 'true');
      await tp.screenshot({ path: path.join(OUT, 'addtask-tags-phone.png') });
      await tp.evaluate(() => { atSteps = [{ agent: 'judge', model: 'opus' }]; atRender(); });
      expect('add task: no tags when no step runs locally', String(await tp.locator('#at-mtags').isVisible()), 'false');
      await tp.close();
    }
    // The Switch model step (plan 2026-12-25-switch-model-step): added in the form, run by the real queue and runner.
    {
      const sp = await browser.newPage({ viewport: { width: 1200, height: 900 } });
      const bad = []; sp.on('pageerror', (e) => bad.push(e.message));
      const setup = (effort) => ({ vision: 'cpu', effort, drafting: 'DFlash2' });
      await sp.route('**/api/stack', (r) => r.fulfill({ json: { live: 'dry-q6', canEdit: true, errors: [], models: [{ id: 'dry-q5', name: 'Dry Q5', live: false, setup: setup('low') }, { id: 'dry-q6', name: 'Dry Q6', live: true, setup: setup('xhigh') }] } }));
      await sp.goto(`${DASH}/#queue`); await sp.waitForSelector('[data-addtask]', { timeout: 20_000 });
      const dir = path.join(env.code, 'ui10');
      await sp.evaluate((d) => openAddTask(d, 'fixed'), dir); await sp.waitForSelector('#at-mtags .kchip', { timeout: 5000 });
      await sp.fill('#at-text', 'Tidy the sky.');
      await sp.click('#at-plus'); await sp.click('#at-menu [data-sadd="switch-model"]');
      const chip = sp.locator('#at-chain .stepchip').nth(1);
      expect('switch model: starts on the other model, with its effort', `${await chip.locator('b').textContent()} | ${await chip.locator('select option:checked').textContent()} | ${await chip.locator('.kchip').textContent()}`, 'Switch model | Dry Q5 | Low effort');
      await chip.locator('select').selectOption('dry-q6'); await chip.locator('select').selectOption('dry-q5');
      await sp.click('#at-plus'); await sp.click('#at-menu [data-sadd="coder"]');
      expect('switch model: the tags still name the starting model', (await sp.locator('#at-mtags .kchip').allInnerTexts()).join(' | '), 'Dry Q6 | Extra high effort');
      expect('switch model: the form says what a switch costs', String((await sp.locator('#at-info').textContent()).includes('takes about a minute')), 'true');
      await sp.screenshot({ path: path.join(OUT, 'switch-model-form.png') });
      await sp.setViewportSize({ width: 390, height: 844 }); await sp.waitForTimeout(300);
      expect('switch model: the step fits a phone', String(await sp.locator('#at-chain').evaluate((x) => x.scrollWidth <= x.clientWidth)), 'true');
      await sp.locator('#at-chain').scrollIntoViewIfNeeded(); await sp.screenshot({ path: path.join(OUT, 'switch-model-phone.png') });
      await sp.setViewportSize({ width: 1200, height: 900 });
      const [res] = await Promise.all([sp.waitForResponse((r) => r.url().endsWith('/api/queue/add')), sp.click('#at-submit')]);
      const id = (await res.json()).task?.id, get = async () => (await (await fetch(`${DASH}/api/queue`)).json());
      let t; for (const end = Date.now() + 90_000; Date.now() < end;) { t = (await get()).tasks.find((x) => x.id === id); if (['done', 'failed'].includes(t?.state)) break; await sp.waitForTimeout(500); }
      expect('switch model: the job ran to its end', `${t?.state} ${t?.error ?? ''}`.trim(), 'done');
      const jobs = path.join(path.dirname(env.code), 'harness', 'queue', 'jobs'), loads = () => fs.readdirSync(jobs).filter((f) => /^model-.*\.args\.json$/.test(f)).map((f) => JSON.parse(fs.readFileSync(path.join(jobs, f), 'utf8')).model);
      expect('switch model: the queue loaded the model once', loads().filter((m) => m === 'dry-q5').length, 1);
      await sp.goto(`${DASH}/#queue`); await sp.waitForTimeout(1500);
      const side = sp.locator(`#qr-${id} [data-qtask]`); if (await side.count()) await side.first().click();
      await sp.waitForSelector(`#q-${id} .cstep`, { timeout: 15_000 });
      expect('switch model: the job page names the model', (await sp.locator(`#q-${id} .cstep`).evaluateAll((els) => els.map((e) => `${e.querySelector('b').textContent} ${e.querySelector('.kchip').textContent} ${e.querySelector('.chip').textContent}`))).join(' > '),
        'Coder Local done > Switch model Dry Q5 done > Coder Local done');
      await sp.screenshot({ path: path.join(OUT, 'switch-model-job.png') });
      let back = ''; for (const end = Date.now() + 30_000; Date.now() < end && back !== 'default';) { back = (await get()).loaded; await sp.waitForTimeout(500); }
      expect('switch model: the active model comes back afterwards', back, 'default');
      expect('switch model: no page errors', bad.join(' | '), '');
      await sp.close();
    }
    // A bad stack.json (plan 2026-12-19-plodder-takeover-plan, Task 3): the Model card lists its problems, one line each,
    // and the page keeps working.
    {
      const bp = await browser.newPage({ viewport: { width: 430, height: 900 } });
      await bp.route('**/api/stack', (r) => r.fulfill({ json: { models: [], live: null, canEdit: true, errors: ['models[0] (dry-q6): unknown key "effrot"', 'defaultModel "nope" is not a model id'] } }));
      await bp.goto(`${DASH}/#stats`); await bp.waitForSelector('.mcard', { timeout: 20_000 }).catch(() => {});
      expect('bad stack.json: the card lists each problem', (await bp.locator('.mcard .mono').allInnerTexts()).join(' | '), 'models[0] (dry-q6): unknown key "effrot" | defaultModel "nope" is not a model id');
      expect('bad stack.json: says nothing is applied', String((await bp.locator('.mcard').innerText()).includes('nothing is applied')), 'true');
      expect('bad stack.json: the rest of Stats still shows', String(await bp.locator('.shead').count()), '1');
      await bp.close();
    }

    // What the fake saw: the agent id of every step, the note at step 3 of config 2, both findings in config 6's Coder.
    const fake = await (await fetch(`${env.fake}/_fake/state`)).json();
    const sesOf = (id) => fake.sessions.find((s) => s.id === id);
    for (const [t, want] of [[t2, ['planner-deepseek', null, 'coder-local', 'judge-opus', 'coder-local']], [t5, ['planner-local', 'coder-local', 'quick-review-local', null, 'judge-opus', 'coder-local']], [t6, ['judge-opus', 'judge-deepseek', 'coder-local']], [t8, ['coder-local']]]) {
      const st = (await (await fetch(`${DASH}/api/queue/chain?id=${t.id}`)).json()).state;
      expect(`${t.id} agent ids`, JSON.stringify(st.steps.map((s) => (s.sessions.length ? [...new Set(s.sessions.map((x) => sesOf(x)?.agent))].join('|') : null))), JSON.stringify(want));
      if (t === t8) expect('effort: the ui8 Coder sessions ran on the low entry', [...new Set(st.steps[0].sessions.map((x) => sesOf(x)?.modelRef))].join('|'), 'strata/m-effort-low');
      if (t === t6) expect('effort: the ui6 Coder and the Judges ran on their own default', JSON.stringify(st.steps.map((s) => sesOf(s.sessions[0])?.modelRef ?? null)), JSON.stringify([null, null, null]));
      if (t === t2) {
        expect('ui2 note reached step 3', String(sesOf(st.steps[2].sessions[0]).prompts[0].includes('Note from the operator: Keep the reset button small.')), 'true');
        expect('ui2 message reached steps 3 and 5', String([2, 4].every((k) => sesOf(st.steps[k].sessions[0]).prompts[0].includes('Message from the operator: Use 5 runs, not 10.'))), 'true');
        expect('ui2 answers', JSON.stringify(st.steps[0].answers), JSON.stringify([{ q1: 'b', q2: 'a' }, { q3: 'Only on the main screen' }]));   // the form sends option letters (q2: the recommended one, left checked)
      }
      if (t === t6) expect('ui6 coder got both findings', String(['judge-opus finding 1', 'judge-deepseek finding 1'].every((s) => sesOf(st.steps[2].sessions[0]).prompts[0].includes(s))), 'true');
      if (t === t8) expect('ui8 retry made a second session', String(st.steps[0].sessions.length), '2');
    }
    // Cloud cost on the card: config 2 paid for 3 DeepSeek planner calls (2 messages each at $0.0625) and 1 Opus judge
    // (2 messages at $0.25): 0.375 + 0.5.
    // Sessions are counted in the background, so the API is asked until the judge's cost lands; the card re-checks
    // a cloud step still at $0 a minute later (Task 7), so it gets up to 90 s to show the total.
    let cost = {};
    await waitUntil('ui2 chain cost 0.875', async () => (cost = await (await fetch(`${DASH}/api/chain-cost?id=${t2.id}`)).json()).cost === 0.875, 40_000);
    expect('ui2 chain cost', String(cost.cost), '0.875');
    await waitUntil('ui2 card shows $0.875', async () => (await p.locator(c2).innerText()).includes('$0.875'), 90_000);
    console.log('ui2 card text:', (await p.locator(c2).innerText()).replace(/\s+/g, ' ').slice(0, 600));
    await shot('ui2-cost', p.locator(c2));
    // Opening the Queue view asks for every chain card's steps and cost in one request, not two per chain (plan
    // 2026-12-19-dashboard-performance: 112 requests on the live queue, six at a time over Tailscale).
    {
      const qp = await browser.newPage({ viewport: { width: 430, height: 900 } }), seen = [];
      qp.on('request', (r) => { const u = new URL(r.url()); if (u.pathname.startsWith('/api/')) seen.push(u.pathname); });
      await qp.goto(`${DASH}/#queue`); await qp.waitForTimeout(3000);
      expect('queue open: no per-chain requests', String(seen.filter((x) => x === '/api/queue/chain' || x === '/api/chain-cost').length), '0');
      expect('queue open: one batch for the chain cards', String(seen.filter((x) => x === '/api/queue/chains').length), '1');
      expect('finished job: one row until opened', `${await qp.locator(`#q-${t2.id} [data-qopen]`).count()}|${await qp.locator(`#q-${t2.id} .cstep`).count()}`, '1|0');
      await qp.locator(`#q-${t2.id} [data-qopen]`).click(); await qp.waitForTimeout(400);
      // The reader (UX review 2026-12-22, Q4): an output on the whole screen; Back closes it and stays on the Queue.
      const outs = qp.locator(`#q-${t2.id} details[data-out]`);
      await outs.first().locator('summary').click(); await qp.waitForTimeout(600);
      await qp.locator(`#q-${t2.id} [data-read]`).first().click(); await qp.waitForTimeout(600);
      const reader = () => qp.evaluate(() => { const d = document.querySelector('#reader'); return `${d.open} ${document.querySelector('#reader-title').textContent} ${document.querySelector('#reader-body').textContent.trim().length > 0} ${location.hash}`; });
      expect('reader: opens on the step\'s output', await reader(), 'true Step 1 · Planner true #queue');
      await qp.locator('#reader-nav [data-rstep]:not([disabled])').last().click(); await qp.waitForTimeout(500);
      expect('reader: Next shows a later step', /^true Step [2-9] · /.test(await reader()), true);
      await qp.goBack(); await qp.waitForTimeout(500);
      // On the phone a step moves with its arrow buttons: a finger cannot drag here (A3).
      await qp.locator('#main .qhead [data-addtask]').click(); await qp.waitForTimeout(800);
      await qp.selectOption('#at-tpl', 'feature'); await qp.waitForTimeout(300);
      await qp.locator('#at-chain [data-smove="1"][data-by="-1"]').click(); await qp.waitForTimeout(300);
      expect('phone: a step moves up with a tap', (await qp.locator('#at-chain .stepchip b').allTextContents()).slice(0, 2).join(' > '), 'Coder > Planner');
      await qp.keyboard.press('Escape'); await qp.waitForTimeout(300);
      expect('reader: Back closes it, still on the Queue', /^false .*#queue$/.test(await reader()), true);
      expect('queue open: the batched card shows its steps and cost', String((await qp.locator(c2).innerText()).includes('$0.875') && (await qp.locator(`#q-${t2.id} .cstep`).count()) > 0), 'true');
      const gz = await qp.evaluate(async () => (await fetch('/api/now')).headers.get('content-encoding'));
      expect('responses are gzipped', String(gz), 'gzip');
      // Fonts come from the dashboard, not Google (plan 2026-12-19-dashboard-performance step 3).
      const ext = await qp.evaluate(() => performance.getEntriesByType('resource').map((e) => e.name).filter((n) => !n.startsWith(location.origin)));
      expect('no third-party requests (fonts served locally)', ext.join(' '), '');
      const fontOk = await qp.evaluate(async () => { await document.fonts.ready; return [...document.fonts].some((f) => f.family.includes('JetBrains Mono') && f.status === 'loaded'); });
      expect('local JetBrains Mono font loaded', String(fontOk), 'true');
      await qp.close();
    }

    // Final fix wave item 3: the card names the plan of record (a step input), labelled from outputs.json.
    const st2 = await (await fetch(`${DASH}/api/queue/chain?id=${t2.id}`)).json();
    const outs2 = await (await fetch(`${DASH}/api/queue/outputs?dir=${encodeURIComponent(t2.dir)}`)).json();
    const label2 = outs2.find((o) => o.task === t2.id && o.agent === 'planner')?.label;   // its plan of record is 1-planner/plan.md
    expect('ui2 plan of record label from outputs.json', String(!!label2 && label2.startsWith('Feature plan:')), 'true');
    expect('ui2 card plan of record line', (await p.locator(`${c2} .cplan`).textContent()).trim(), `Plan of record: ${label2}`);
    expect('ui8 card has no plan of record line (none in the project)', String(await p.locator(`#q-${t8.id} .cplan`).count()), '0');
    await shot('ui2-plan-of-record', p.locator(c2));

    // Plan Task 8: the old kinds are gone. Their finished tasks still render as history (kind, state, result, links);
    // the one left queued was failed when the queue started, never run; the form offers only chains; the queue refuses
    // an old kind.
    const card = (id) => p.locator(`#q-${id}`);
    for (const t of (await queueJson()).tasks) if (!['queued', 'running', 'questions', 'plan_ready'].includes(t.state)) await openJob(t.id);
    expect('old feature card: kind', (await card('oldfeat').locator('.kchip').first().textContent()).trim(), 'feature');
    expect('old feature card: state', (await card('oldfeat').locator('.chip').first().textContent()).trim(), 'done');
    expect('old feature card: result label', (await card('oldfeat').locator('details[data-key="res-oldfeat"] summary').textContent()).trim(), 'Result');
    expect('old feature card: result text', (await card('oldfeat').locator('details[data-key="res-oldfeat"] pre').textContent()).trim(), 'run 20261211-120000: done');
    expect('old feature card: log link', (await card('oldfeat').locator('details[data-log] summary').textContent()).trim(), 'Harness log');
    expect('old feature card: run link', String(await card('oldfeat').locator('[data-sel-run]').count()), '1');
    expect('old change card: kind and state', `${(await card('oldchange').locator('.kchip').first().textContent()).trim()} ${(await card('oldchange').locator('.chip').first().textContent()).trim()}`, 'change done');
    expect('old change card: final answer', (await card('oldchange').locator('details[data-key="res-oldchange"] pre').textContent()).trim(), 'The title is bold now.');
    expect('old change card: session link', String(await card('oldchange').locator('a[href*="ses_old1"]').count()), '1');
    expect('old queued judge-fix card: failed', (await card('oldjudge').locator('.chip').first().textContent()).trim(), 'failed');
    expect('old queued judge-fix card: error', (await card('oldjudge').locator('pre.err').textContent()).trim(), 'The old task kinds no longer run. Add this task again as a chain.');
    expect('old queued judge-fix: no retry or stop', String(await card('oldjudge').locator('[data-retry], [data-stop]').count()), '0');
    await shot('old-kinds-history', p.locator('.qpage'));
    await p.locator('[data-addtask]').first().click(); await p.waitForTimeout(800);
    expect('form: the five presets', (await p.locator('#at-tpl option').evaluateAll((os) => os.map((o) => o.value))).join(','), 'change,feature,bug-fix,visual-change,custom');
    expect('form: the field is called Presets', (await p.locator('label[for="at-tpl"]').innerText()).trim(), 'Presets');
    expect('form: Small change first and chosen', await p.locator('#at-tpl').inputValue(), 'change');
    // The presets (plan 2026-12-19-presets-and-commit-step): what each fills in, auto Coders included.
    // Operator 2026-12-19: Small change, Feature, Visual change, Custom; everything else goes.
    for (const [k, want] of [['change', 'Coder (Local)'],
      ['feature', 'Planner (Opus (cloud)) > Coder (Local) > Judge (Opus (cloud)) > Coder (Local)'],
      // Operator 2026-12-25: a bug fix preset after Feature. Investigate on Opus; no Coder before the Planner.
      ['bug-fix', 'Investigate (Opus (cloud)) > Planner (Opus (cloud)) > Coder (Local) > Judge (Opus (cloud)) > Coder (Local)'],
      ['visual-change', 'Planner (Opus (cloud)) > Coder (Local) > Visual Review (2 rounds) > Judge (Opus (cloud)) > Coder (Local)'],
      ['custom', '']]) {
      await p.selectOption('#at-tpl', k); await p.waitForTimeout(300);
      if (await p.locator('#ask').evaluate((d) => d.open)) { await p.locator('#ask-yes').click(); await p.waitForTimeout(300); }
      expect(`preset ${k}`, await chips(), want);
    }
    // A Commit step from the + menu, in no preset: nothing is added after it. A Planner added there starts on Opus.
    await p.selectOption('#at-tpl', 'change'); await p.waitForTimeout(300);
    await p.click('#at-plus'); await p.click('#at-menu [data-sadd="commit"]'); await p.waitForTimeout(300);
    expect('commit step: added on its own', await chips(), 'Coder (Local) > Commit (Local)');
    await p.click('#at-plus'); await p.click('#at-menu [data-sadd="planner"]'); await p.waitForTimeout(300);
    expect('planner from the menu starts on Opus', await chips(), 'Coder (Local) > Commit (Local) > Planner (Opus (cloud))');
    await p.keyboard.press('Escape'); await p.waitForTimeout(300);
    if (await p.locator('#addtask').evaluate((d) => d.open)) { await p.keyboard.press('Escape'); await p.waitForTimeout(300); }
    await p.locator('[data-addtask]').first().click(); await p.waitForTimeout(800);
    expect('form: no old-kind group or plan row', String(await p.locator('#at-tpl optgroup, #at-planrow').count()), '0');
    // Operator 2026-12-16: "Continues from" starts clean when the chain opens with a Planner, otherwise the newest
    // output; once the operator picks (or clears) it, changing the steps leaves it alone.
    {
      const v2 = (await p.locator('#at-dir option').evaluateAll((os) => os.map((o) => o.value))).find((x) => x.replace(/\\/g, '/').endsWith('/ui2'));
      await p.selectOption('#at-dir', v2); await p.waitForTimeout(1200);
      const from = () => p.locator('#at-from').inputValue();
      const tpl = async (k) => { await p.selectOption('#at-tpl', k); await p.waitForTimeout(400); };
      await tpl('feature'); const f1 = await from();
      await tpl('change'); const c1 = await from();
      await tpl('visual-change'); const f2 = await from();
      await p.selectOption('#at-from', outs2[0].id); await p.waitForTimeout(300);
      await tpl('feature'); const f3 = await from();
      await p.click('#at-fromx'); await p.waitForTimeout(300);
      await tpl('change'); const c2 = await from();
      expect('continues from: Planner first starts clean, Coder first takes the newest, a pick is kept',
        [f1, c1 === outs2[0].id, f2, f3 === outs2[0].id, c2].join(' | '), ' | true |  | true | ');
    }
    await p.keyboard.press('Escape'); await p.waitForTimeout(300);
    const ui8 = (await taskOf('ui8')).dir;
    for (const kind of ['change', 'feature', 'judge-fix']) {
      // From here, not the page: the browser would log the refusal as a console error.
      const r = await fetch(`${DASH}/api/queue/add`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-harness': '1' }, body: JSON.stringify({ dir: ui8, text: 'Make the title bold.', kind, priority: 'normal', model: 'default', judge: 'cloud' }) });
      expect(`queue refuses kind ${kind}`, `${r.status} ${(await r.json()).error}`, '400 unknown kind');
    }

    // The 5 s repaint keeps the scroll position of boxes inside the page (a long prompt, a log), not only the page's.
    const kept = await p.evaluate(async () => {
      const box = (n) => `<div class="card"><pre class="scrolltest" style="max-height:80px;overflow:auto">${Array.from({ length: 60 }, (_, i) => `line ${n} ${i}`).join('\n')}</pre></div>`;
      paint(box(1) + box(2));
      const [a, b] = document.querySelectorAll('.scrolltest');
      a.scrollTop = 300; b.scrollTop = 0;
      paint(box(1) + box(2));
      const [a2, b2] = document.querySelectorAll('.scrolltest');
      return `${a2.scrollTop > 250} ${b2.scrollTop}`;
    });
    expect('repaint keeps inner scroll', kept, 'true 0');
    await p.goto(`${DASH}/#queue`); await p.waitForTimeout(2500);

    // Stop at an Approval: the stopped step reads "stopped", not "resumes next", and loses the current-step mark.
    await p.keyboard.press('Escape'); await p.waitForTimeout(300);
    const r9 = await (await fetch(`${DASH}/api/queue/add`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-harness': '1' },
      body: JSON.stringify({ kind: 'chain', dir: path.join(env.code, 'ui9'), text: 'Plan a tiny thing.', steps: [{ agent: 'planner', model: 'local' }, { agent: 'approval' }] }) })).json();
    const c9 = `#q-${r9.task.id}`;
    await waitUntil('ui9 waits at the approval', async () => (await p.locator(`${c9} [data-capprove]`).count()) > 0, 90_000);
    await p.locator(`${c9} [data-stop]`).first().click(); await p.waitForTimeout(300);
    await p.locator('#ask button', { hasText: 'Stop' }).click();
    await waitUntil('ui9 cancelled', async () => (await taskOf('ui9'))?.state === 'cancelled');
    await waitUntil('ui9 card repainted', async () => (await openJob(r9.task.id), await p.locator(`${c9} .cstep`).count()) === 2 && !(await rows(r9.task.id)).includes('waits'));
    expect('stopped chain rows', await rows(r9.task.id), 'Planner:done Approval:stopped');
    expect('stopped chain: no current step mark', String(await p.locator(`${c9} .cstep.now`).count()), '0');

    // Continue and Restart on a stopped job, then Stop queue on a running one (plan 2026-12-23-queue-stop-restart).
    expect('stopped job: its buttons', (await p.locator(`${c9} [data-retry], ${c9} [data-restart]`).allTextContents()).map((x) => x.trim()).join(' | '), 'Continue from step 2 | Restart');
    await p.locator(`${c9} [data-retry]`).click();
    await waitUntil('stopped job continues to its approval', async () => (await queueJson()).tasks.find((t) => t.id === r9.task.id)?.state === 'plan_ready', 90_000);
    await fetch(`${DASH}/api/queue/cancel`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-harness': '1' }, body: JSON.stringify({ id: r9.task.id }) });
    await waitUntil('Restart is back', async () => (await openJob(r9.task.id), await p.locator(`${c9} [data-restart]`).count()) === 1);
    await p.locator(`${c9} [data-restart]`).click(); await p.waitForTimeout(300);
    await p.locator('#ask button', { hasText: 'Restart' }).click();
    const copy = async () => (await queueJson()).tasks.find((t) => t.dir.endsWith('ui9') && t.id !== r9.task.id);
    await waitUntil('the copy reaches its approval', async () => (await copy())?.state === 'plan_ready', 90_000);
    expect('Restart keeps the old job as stopped', (await queueJson()).tasks.find((t) => t.id === r9.task.id).state, 'cancelled');
    await fetch(`${DASH}/api/queue/cancel`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-harness': '1' }, body: JSON.stringify({ id: (await copy()).id }) });
    // A Coder whose turns take 12 s, so the job is still at work when the queue is stopped.
    const r11 = await (await fetch(`${DASH}/api/queue/add`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-harness': '1' },
      body: JSON.stringify({ kind: 'chain', dir: path.join(env.code, 'ui9'), text: 'Paint it. dry:coder-local=slow', steps: [{ agent: 'coder', model: 'local' }] }) })).json();
    const slow = async () => (await queueJson()).tasks.find((t) => t.id === r11.task.id);
    const stepOf = async () => (await (await fetch(`${DASH}/api/queue/chain?id=${r11.task.id}`)).json()).state?.steps?.[0] ?? {};
    await p.goto(`${DASH}/#queue`);
    await waitUntil('the slow Coder is at work', async () => (await stepOf()).sent === true, 90_000);
    const r12 = await fetch(`${DASH}/api/queue/stop`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-harness': '1' }, body: '{}' });
    const cut = await stepOf();
    expect('Stop queue: paused, the job back in line, its turn to be sent again', `${r12.status} ${(await queueJson()).paused} ${(await slow()).state} ${cut.sent}`, '200 true queued false');
    await p.reload(); await p.waitForTimeout(1500);
    expect('no Stop button when nothing runs', String(await p.locator('[data-stopq]').count()), '0');
    await p.locator('[data-pause="0"]').first().click();
    // The button itself: asks first; Keep going leaves the job alone.
    await waitUntil('Resume starts it again', async () => (await slow()).state === 'running', 90_000);
    await p.reload(); await waitUntil('a Stop button while it runs', async () => (await p.locator('[data-stopq]').count()) === 1, 8_000);
    await p.locator('[data-stopq]').click(); await p.waitForTimeout(200);
    expect('Stop queue asks first', String(await p.locator('#ask button', { hasText: 'Stop the queue' }).count()), '1');
    await p.locator('#ask button', { hasText: 'Keep going' }).click();
    await waitUntil('the stopped job finishes in the same session', async () => (await slow()).state === 'done', 90_000);
    expect('one session for the whole step', String((await stepOf()).sessions.length), '1');

    // The project details page has its own Add task button, which opens the form on that project
    // (plan 2026-12-17-project-add-task; on the phone the details page is the only view of a project).
    await p.keyboard.press('Escape'); await p.waitForTimeout(300);
    await p.setViewportSize({ width: 1400, height: 1000 });
    await p.goto(`${DASH}/#projects`); await p.waitForTimeout(2500);
    await p.locator('.rhead[data-proj$="ui2"] .rname').first().click(); await p.waitForTimeout(1500);
    expect('project page: Add task in its header', String(await p.locator('#main .dhead [data-addtask]').count()), '1');
    // ...and only there: the Projects list card keeps no Add task of its own, unfolded or not (operator 2026-12-17).
    const card2 = p.locator('.card.repo', { has: p.locator('.rhead[data-proj$="ui2"]') }).first();
    if (!(await card2.evaluate((el) => el.classList.contains('open')))) { await card2.locator('[data-caret]').click(); await p.waitForTimeout(1500); }
    expect('projects list: ui2 card unfolded, no Add task in it', `${await card2.evaluate((el) => el.classList.contains('open'))} ${await card2.locator('[data-addtask]').count()}`, 'true 0');
    if (await p.locator('#main .dhead [data-addtask]').count()) {
      await p.locator('#main .dhead [data-addtask]').click(); await p.waitForTimeout(800);
      expect('project page Add task: form open on ui2', `${await p.locator('#atform').isVisible()} ${(await p.locator('#at-dir').inputValue()).replace(/\\/g, '/').endsWith('/ui2')}`, 'true true');
      // Inside a project: no project picker and no New project button (plan 2026-12-17-add-task-project-picker).
      expect('project page Add task: no Project row, no New project button', `${await p.locator('#at-dir').isVisible()} ${await p.locator('#at-newp').count()}`, 'false 0');
      expect('project page Add task: title names the project', await p.locator('#at-title').textContent(), 'Add a task to ui2');
    }

    // Rename (display name) on any project, not only one with old cli.ts runs: a pencil on the unfolded list row and
    // beside the project page title; the new name shows in both (plan 2026-12-18-project-rename-back).
    await p.keyboard.press('Escape'); await p.waitForTimeout(300);
    expect('projects list: ui2 unfolded row has a Rename pencil', String(await card2.locator('.rhead [data-rename]').count()), '1');
    expect('project page: Rename beside the title', String(await p.locator('#main .dhead [data-rename]').count()), '1');
    if (await p.locator('#main .dhead [data-rename]').count()) {
      await p.locator('#main .dhead [data-rename]').click(); await p.waitForTimeout(400);
      await p.locator('#ask-field').fill('Reset Demo'); await p.locator('#ask-yes').click();
      await waitUntil('project page title renamed', async () => (await p.locator('#main .dhead .title').textContent()).trim() === 'Reset Demo');
      expect('projects list: row shows the new name', (await card2.locator('.rname').textContent()).trim(), 'Reset Demo');
      // The phone's Now page and the queue cards use the saved name too (operator 2026-12-19: "Doesnt show updated names").
      const projUrl = p.url(), full = p.viewportSize();
      await p.setViewportSize({ width: 430, height: 900 }); await p.goto(projUrl.split('#')[0] + '#now'); await p.waitForTimeout(2500);
      expect('now page: project row shows the new name', (await p.locator('.nowpage .prow[data-goto-repo$="ui2"] b').first().textContent()).trim(), 'Reset Demo');
      await p.setViewportSize(full);
      await p.goto(projUrl.split('#')[0] + '#queue'); await p.waitForTimeout(2500); await openJob(t2.id);
      expect('queue card: names the project by its new name', String((await p.locator(`#q-${t2.id} .qmeta`).textContent()).trim().startsWith('Reset Demo ·')), 'true');
      await p.goto(projUrl); await p.waitForTimeout(2500);
      await p.locator('#main .dhead [data-rename]').click(); await p.waitForTimeout(400);
      expect('rename dialog starts at the current name', await p.locator('#ask-field').inputValue(), 'Reset Demo');
      await p.locator('#ask-field').fill(''); await p.locator('#ask-yes').click();
      await waitUntil('empty name resets to the folder', async () => (await p.locator('#main .dhead .title').textContent()).trim() === 'ui2');
    }

    // Pin: the project moves to the top of both lists, marked, and stays after a reload; unpin takes it back
    // (operator 2026-12-23: "add project pin which will always show up").
    if (await p.locator('#main .dhead [data-pin]').count()) {
      const purl = p.url();
      await p.locator('#main .dhead [data-pin]').click();
      await waitUntil('pin: the button is on', async () => (await p.locator('#main .dhead [data-pin]').getAttribute('aria-pressed')) === 'true');
      expect('pin: first in the Projects list, with a pin mark', String(await p.locator('.card.repo').first().locator('.rhead[data-proj$="ui2"] .pinm').count()), '1');
      const full = p.viewportSize(); await p.setViewportSize({ width: 430, height: 900 });
      await p.goto(purl.split('#')[0] + '#now'); await p.reload(); await p.waitForTimeout(2500);
      expect('pin: first on the Now page after a reload', String(await p.locator('.nowpage .prow').first().evaluate((el) => /ui2$/.test(el.dataset.gotoRepo) && !!el.querySelector('.pinm'))), 'true');
      await p.setViewportSize(full); await p.goto(purl); await p.waitForTimeout(2500);
      await p.locator('#main .dhead [data-pin]').click();
      await waitUntil('unpin: the button is off', async () => (await p.locator('#main .dhead [data-pin]').getAttribute('aria-pressed')) === 'false');
    } else expect('project page: a Pin button beside Rename', '0', '1');
    // A desktop has no Now page (operator 2026-12-23): a plain address and an
    // old #now link both land there, and Back does not get stuck on #now.
    { const back = p.url(); await p.goto('about:blank'); await p.goto(`${DASH}/`); await p.waitForSelector('.layout', { timeout: 20_000 }).catch(() => {});
      expect('desktop: the plain address opens on Projects', `${await p.locator('#main > .layout:first-child .card.repo').count() > 0} ${await p.locator('.nowpage, .nowcard').count()}`, 'true 0');
      await p.goto(`${DASH}/#queue`); await p.waitForTimeout(1500); await p.evaluate(() => { location.hash = '#now'; }); await p.waitForTimeout(1500);
      expect('desktop: #now becomes #projects', new URL(p.url()).hash, '#projects');
      await p.goBack(); await p.waitForTimeout(1500);
      expect('desktop: Back from there reaches the Queue', new URL(p.url()).hash, '#queue');
      // The Queue on a desktop: jobs on the left, the chosen one on the right with a project page's parts.
      const seen = async () => p.evaluate(() => ({ on: document.querySelector('.qsplit .side .jobcard.on')?.id.slice(3), page: document.querySelector('.qsplit .detail .jobpage')?.id.slice(2), cards: document.querySelectorAll('.side .qcard').length }));
      const s0 = await seen(); expect('queue: a job is shown without a click, marked on the left', String(!!s0.on && s0.on === s0.page && s0.cards === 0), 'true');
      await openJob(t2.id); expect('queue: a click shows that job at once', JSON.stringify(await seen()), JSON.stringify({ on: t2.id, page: t2.id, cards: 0 }));
      await p.locator('[data-qtab="overview"]').click(); await waitUntil('job page: numbers of its sessions', async () => /tokens/.test(await p.locator('.jobpage .strip').innerText()));
      expect('job page: tabs', (await p.locator('.jobpage .dtabs button').allTextContents()).map((x) => x.replace(/[\d+●\s]+$/, '')).join(' '), 'Overview Sessions Screenshots Log');
      await p.locator('[data-qtab="sessions"]').click(); expect('job page: only its own sessions', String(await p.locator('.jobpage .srow').count()), (await p.locator('[data-qtab="sessions"] i').textContent()).trim());
      await p.locator('[data-qtab="log"]').click(); await waitUntil('job page: the log loads', async () => /chain/.test(await p.locator('.jobpage pre[data-log]').innerText()));
      await p.waitForTimeout(6000); expect('job page: the poll keeps the job and the tab', `${(await seen()).page === t2.id} ${await p.locator('[data-qtab="log"]').getAttribute('aria-selected')}`, 'true true');
      await shot('queue-split'); await p.locator('[data-qtab="overview"]').click();
      await p.goto(back); await p.waitForTimeout(2500); }

    // A tab switch during an in-flight refresh paints right after it, not at the next 5 s tick (plan 2026-12-14-dash-click-lag).
    await p.keyboard.press('Escape'); await p.waitForTimeout(300);
    await p.goto(`${DASH}/#projects`); await p.waitForTimeout(2500);
    // Slow the Projects fetch that comes after the view is chosen, so the in-flight refresh is past that choice.
    await p.route('**/api/sessions?*', async (r) => { await new Promise((res) => setTimeout(res, 1500)); await r.continue(); });
    await p.evaluate(() => refresh());   // a Projects refresh is now in flight for 1.5 s
    await p.waitForTimeout(200);
    const tq = Date.now();
    await p.locator('a[data-view="queue"]:visible').first().click();
    await p.waitForTimeout(100);
    await p.waitForFunction(() => !!document.querySelector('#main .qhist') && !!document.querySelector('.qsplit'), null, { timeout: 8000, polling: 20 }).catch(() => {});
    const lag = Date.now() - tq;
    await p.unroute('**/api/sessions?*');
    expect('tab click during a refresh paints within 4 s', lag < 4000, true);
    console.log(`tab click during refresh: ${lag} ms`);

    // Edit a queued job before it starts (plan 2026-12-14-queue-edit): the form opens filled in, the folder is fixed,
    // and saving keeps the job's id and place.
    await p.keyboard.press('Escape'); await p.waitForTimeout(300);
    const post = async (a, b) => (await fetch(`${DASH}/api/queue/${a}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-harness': '1' }, body: JSON.stringify(b) })).json();
    await post('pause', { paused: true });
    const r10 = await post('add', { kind: 'chain', dir: path.join(env.code, 'ui10'), text: 'Tint the sky.', priority: 'low', model: 'default',
      steps: [{ agent: 'coder', model: 'local' }, { agent: 'visual-review', model: 'opus', rounds: 2 }],
      images: ['data:image/png;base64,' + png1.toString('base64')], imageNames: ['sky-ref.png'] });
    const c10 = `#q-${r10.task.id}`;
    await p.goto(`${DASH}/#queue`); await p.waitForTimeout(2500);
    await openJob(r10.task.id);
    await p.locator(`${c10} [data-qedit]`).click(); await p.waitForTimeout(1500);
    expect('edit: form title', /^Edit queued job in /.test(await p.locator('#at-title').textContent()), true);
    expect('edit: text, steps and image filled in', `${await p.inputValue('#at-text')} | ${await chips()} | ${await p.locator('#at-thumbs img').count()}`,
      'Tint the sky. | Coder (Local) > Visual Review (2 rounds) | 1');
    expect('edit: no Project row (the job has its project)', String(await p.locator('#at-dir').isVisible()), 'false');
    expect('edit: folder fixed, priority kept', `${await p.locator('#at-dir').isDisabled()} ${await p.locator('#atform input[name="priority"]:checked').inputValue()}`, 'true low');
    await p.fill('#at-text', 'Tint the sky orange.');
    await p.selectOption('#at-chain [data-srounds="1"]', '1'); await p.waitForTimeout(300);
    expect('edit: save button', await p.locator('#at-submit').textContent(), 'Save changes');
    await p.click('#at-submit'); await p.waitForTimeout(1500);
    expect('edit: dialog closed', String(await p.locator('#addtask').evaluate((d) => d.open)), 'false');
    const e10 = (await (await fetch(`${DASH}/api/queue`)).json()).tasks.find((t) => t.id === r10.task.id);
    expect('edit: same job, new text and steps, image kept', `${e10?.text} | ${(e10?.chain ?? []).map((x) => x.agent).join(',')} | ${(e10?.images ?? []).map((f) => path.basename(f)).join(',')}`,
      'Tint the sky orange. | coder,visual-review,coder | sky-ref.png');
    await post('cancel', { id: r10.task.id }); await post('pause', { paused: false });

    // The + by the Projects heading (plan 2026-12-17-add-task-project-picker): a menu, New project or New task. New
    // project is its own popup (plans 2026-12-12-new-project-button, 2026-12-14-new-project-popup): name, a folder that
    // follows it until edited, Create; Create opens Add task on the new project with no project picker. New task opens
    // Add task with the picker. The Add task form itself has no New project button.
    await p.keyboard.press('Escape'); await p.waitForTimeout(300);
    const plusNew = async (item) => { await p.click('.phead [data-newproject]'); await p.waitForTimeout(400); if (item) { await p.click(`#pmenu [data-pmenu="${item}"]`); await p.waitForTimeout(800); } };
    const popups = async () => `${await p.locator('#newproj').isVisible()} ${await p.locator('#addtask').isVisible()}`;
    await p.goto(`${DASH}/#projects`); await p.waitForTimeout(2500);
    await shot('projects-plus', p.locator('.phead'));
    await plusNew();
    expect('projects +: a menu of New project and New task, nothing else open', `${await p.locator('#pmenu').isVisible()} ${(await p.locator('#pmenu [data-pmenu] b').allTextContents()).join(',')} ${await popups()}`,
      'true New project,New task false false');
    await shot('projects-plus-menu', p.locator('#pmenu'));
    await p.keyboard.press('Escape'); await p.waitForTimeout(300);
    expect('projects +: Escape closes the menu, nothing opens', `${await p.locator('#pmenu').isVisible()} ${await popups()}`, 'false false false');
    await plusNew(); await p.click('.phead h3'); await p.waitForTimeout(300);
    expect('projects +: a click elsewhere closes the menu', String(await p.locator('#pmenu').isVisible()), 'false');
    await plusNew('project');
    expect('new project: only its popup open', await popups(), 'true false');
    expect('new project: name box focused', await p.evaluate(() => document.activeElement && document.activeElement.id), 'np-name');
    await p.fill('#np-name', 'Café Racer 2!');
    expect('new project: folder follows the name', await p.locator('#np-folder').inputValue(), 'cafe-racer-2');
    await shot('new-project', p.locator('#newproj'));
    expect('new project: path preview', (await p.locator('#np-path').textContent()).endsWith('cafe-racer-2'), true);
    expect('new project: git toggle checked by default', await p.locator('#np-git').isChecked(), true);
    await p.fill('#np-folder', 'my-racer');
    await p.fill('#np-name', 'Café Racer Two');
    expect('new project: an edited folder stops following', await p.locator('#np-folder').inputValue(), 'my-racer');
    await p.click('#np-create'); await p.waitForTimeout(1200);
    expect('new project: Create opens Add task on it', `${await popups()} ${(await p.locator('#at-dir').inputValue()).replace(/\\/g, '/').endsWith('/my-racer')}`, 'false true true');
    expect('new project: no Project row, no New project button', `${await p.locator('#at-dir').isVisible()} ${await p.locator('#at-newp').count()}`, 'false 0');
    expect('new project: title by its name', await p.locator('#at-title').textContent(), 'Add a task to Café Racer Two');
    expect('new project: folder made', fs.existsSync(path.join(env.code, 'my-racer')), true);
    expect('new project: git repository made', fs.existsSync(path.join(env.code, 'my-racer', '.git')), true);
    await p.keyboard.press('Escape'); await p.waitForTimeout(300);
    await plusNew('project'); await p.fill('#np-name', 'Again'); await p.fill('#np-folder', 'my-racer');
    await p.click('#np-create'); await p.waitForTimeout(800);
    expect('new project: an existing folder is refused', await p.locator('#np-err').textContent(), 'a folder named my-racer already exists');
    await p.fill('#np-folder', 'con'); await p.click('#np-create'); await p.waitForTimeout(800);
    expect('new project: a reserved name is refused', await p.locator('#np-err').textContent(), 'con is a name Windows reserves');
    await p.uncheck('#np-git');
    await p.fill('#np-folder', ''); await p.fill('#np-name', 'Enter Test'); await p.press('#np-name', 'Enter'); await p.waitForTimeout(1200);
    expect('new project: git off makes no repository', fs.existsSync(path.join(env.code, 'enter-test', '.git')), false);
    expect('new project: Enter creates and opens Add task on it', fs.existsSync(path.join(env.code, 'enter-test')) && (await p.locator('#at-dir').inputValue()).replace(/\\/g, '/').endsWith('/enter-test') && await p.locator('#addtask').isVisible(), true);
    await p.keyboard.press('Escape'); await p.waitForTimeout(300);
    await plusNew('project');
    expect('new project: git toggle checked again when reopened', await p.locator('#np-git').isChecked(), true);
    await p.click('#np-cancel');
    expect('new project: cancel closes the popup, nothing else opens', await popups(), 'false false');
    // New task: Add task with the project picker (empty and new projects listed), still no New project button.
    await plusNew('task');
    const opts = (await p.locator('#at-dir option').evaluateAll((os) => os.map((o) => o.value))).map((v) => v.replace(/\\/g, '/'));
    expect('new task: Add task with the Project row, starting at Choose a project', `${await popups()} ${await p.locator('#at-dir').isVisible()} "${await p.locator('#at-dir').inputValue()}"`, 'false true true ""');
    expect('new task: empty new projects listed', ['/my-racer', '/enter-test'].every((s) => opts.some((v) => v.endsWith(s))), true);
    expect('new task: no New project button', String(await p.locator('#at-newp').count()), '0');
    expect('new task: title', await p.locator('#at-title').textContent(), 'Add a task');
    // Dropdowns are ours, over a real select (operator 2026-12-23): mouse, Escape, keyboard, and the value reaches the form.
    { const lists = () => p.locator('#ddlist').count(), dd = p.locator('.dd:has(#at-tpl)'), tpl0 = await p.locator('#at-tpl').inputValue();
      await dd.click(); expect('dropdown: opens our list with every option', `${await lists()} ${await p.locator('.ddo').count() === await p.locator('#at-tpl option').count()}`, '1 true');
      await p.keyboard.press('Escape'); await p.waitForTimeout(200); expect('dropdown: Escape closes the list, not the form', `${await lists()} ${await p.locator('#addtask').evaluate((x) => x.open)}`, '0 true');
      await dd.click(); await p.locator('.ddo', { hasText: 'Feature' }).first().click(); await p.waitForTimeout(400);
      expect('dropdown: a click picks and the steps follow', `${await p.locator('#at-tpl').inputValue()} ${await p.locator('#at-chain .stepchip').count() > 1} ${await lists()}`, 'feature true 0');
      await p.locator('#at-tpl').focus(); await p.keyboard.press('ArrowDown'); await p.keyboard.press('Home'); await p.keyboard.press('Enter'); await p.waitForTimeout(400);
      expect('dropdown: works from the keyboard', `${await p.locator('#at-tpl').evaluate((x) => x.selectedIndex)} ${await lists()}`, '0 0');
      await p.selectOption('#at-tpl', tpl0); await p.waitForTimeout(300); }
    await p.keyboard.press('Escape'); await p.waitForTimeout(300);
    // From the Queue the form starts on the project of the last job added (UX review 2026-12-22, A4).
    await p.goto(`${DASH}/#queue`); await p.waitForTimeout(1200);
    await p.locator('#main .qhead [data-addtask]').click(); await p.waitForTimeout(800);
    expect('add from the Queue: starts on the last project', String(await p.evaluate(() => !!localStorage['plodder.lastDir'] && document.querySelector('#at-dir').value === localStorage['plodder.lastDir'])), 'true');
    expect('add: no warning before anything was typed', await p.locator('#at-warn li').count(), 0);
    await p.keyboard.press('Escape'); await p.waitForTimeout(300);
    await p.locator('nav.tabs a[data-view="projects"]').click(); await p.waitForTimeout(1200);
    expect('desktop: no Now tab, Projects marked as the current page', `${await p.locator('nav.tabs a[data-view="now"]').count()} ${await p.locator('nav.tabs a[aria-current="page"]').textContent()}`, '0 Projects');
    await p.goto(`${DASH}/#projects`); await p.waitForTimeout(1500);

    // Stats prompt chart (plan 2026-12-14-prompt-chart-honest): the header is the mean of the points shown, a lone point
    // is drawn, and the note says what the numbers are.
    const pc = await p.evaluate(() => {
      const hist = { bucketMs: 60000, points: [{ t: 0, prompt: 1600 }, { t: 60000, prompt: 1600 }, { t: 120000, prompt: null }, { t: 180000, prompt: 200 }] };
      const d = document.createElement('div'); d.innerHTML = promptChart(hist);
      return { head: d.querySelector('.ct span').textContent, dots: d.querySelectorAll('svg circle').length, note: d.querySelector('.note').textContent };
    });
    expect('prompt chart: header is the mean of the points shown', pc.head, 'avg 1133 tok/s');
    expect('prompt chart: the lone point is drawn', pc.dots, 1);
    expect('prompt chart: note names no fixed speed', /1,000/.test(pc.note), false);

    // A section drawn open by default (a session's only prompt) stays closed once closed, across the live repaint
    // (operator 2026-12-15: "cant collapse this once expanded"); one opened by hand stays open.
    const dk = await p.evaluate(() => {
      const html = '<details data-key="pr-x-0" open><summary>First prompt</summary><pre>a</pre></details><details data-key="sys-x"><summary>Agent instructions</summary><pre>b</pre></details>';
      paint(html);
      document.querySelector('[data-key="pr-x-0"]').open = false;
      document.querySelector('[data-key="sys-x"]').open = true;
      paint(html);
      return `${document.querySelector('[data-key="pr-x-0"]').open} ${document.querySelector('[data-key="sys-x"]').open}`;
    });
    expect('details: a closed default-open section stays closed, an opened one stays open', dk, 'false true');
    // A session's prompt starts closed (operator 2026-12-19: "keep the prompt collapsed by default").
    expect('prompts: the only prompt starts closed', await p.evaluate(() => { paint(promptsHtml({ id: 'x', prompts: [{ at: Date.now(), chars: 5100, text: 'Add more detail' }] })); return String(document.querySelector('[data-key="pr-x-0"]').open); }), 'false');
    // Each step's "thinking and tool output" opens on its own and stays open across the repaint, even when several
    // steps share a minute (operator 2026-12-19: one expanded step expanded every step, or reset after the refresh).
    const sk = await p.evaluate(() => {
      const at = new Date(2026, 11, 19, 12, 55, 5).getTime();
      const step = (i) => ({ at: at + i * 1000, out: 100, genMs: 1000, ctx: 1000, text: '', thinkTail: `think ${i}`, tools: [{ name: 'shell', brief: `cmd ${i}`, tail: 'ok', status: 'completed' }] });
      const html = () => feedHtml({ now: at + 9000, feed: [{ session: 'ses_abc', task: 'harness', phase: 'Coder', live: null, steps: [step(3), step(2), step(1)] }] });
      paint(html());
      document.querySelectorAll('#main .step details')[1].open = true;
      paint(html());
      return [...document.querySelectorAll('#main .step details')].map((d) => d.open ? 1 : 0).join('');
    });
    expect('steps: only the opened step stays open across the repaint', sk, '010');

    // Project card session rows (plan 2026-12-15-dashboard-cleanup part 2): line 1 = "Step N · Role" (or the title) +
    // time or live dot, line 2 = agent (only when the title does not name the role) · models · cost, "now:" one line.
    const srows = await p.evaluate(() => {
      const el = (h) => { const d = document.createElement('div'); d.innerHTML = h; return d.firstElementChild; };
      const doing = 'shell node test/game.test.mjs build-cottage hud-states raids 2>&1 | Select-String -Pattern passed';
      const a = el(sessItem({ id: 's1', title: 'harness: chain mxoi50g2zjgc step 4 Coder (local, effort high', agent: 'coder-local', models: [{ id: 'q6', label: 'Q6' }], busy: true, live: { doing }, updated: Date.now() }));
      const b = el(sessItem({ id: 's2', title: 'queue: Fix the boat landing', agent: 'build', models: [{ id: 'q6', label: 'Q6' }], busy: false, updated: Date.now() }));
      const c = el(sessItem({ id: 's3', title: 'harness: planner (continued)', agent: 'planner-opus', models: [{ id: 'o', label: 'Claude Opus 5.5' }], busy: false, updated: Date.now() }));
      const line1 = (x) => x.querySelector('.row');
      return [
        line1(a).querySelector('.grow').textContent, line1(a).querySelectorAll('.kchip,.ikind').length, a.querySelectorAll('.ikind').length,
        a.querySelector('.snow').classList.contains('clamp1'), a.querySelector('.snow').title === doing,
        line1(b).querySelector('.grow').textContent, line1(b).querySelectorAll('.kchip,.ikind').length, b.querySelector('.ikind')?.textContent,
        b.querySelectorAll('.kchip').length, line1(c).querySelector('.grow').textContent, c.querySelectorAll('.ikind').length,
      ].join(' | ');
    });
    expect('project card session rows: step + role on line 1, chips on line 2, now on one line',
      srows, 'Step 4 · Coder | 0 | 0 | true | true | Fix the boat landing | 0 | build | 1 | Planner (continued) | 0');

    // Notifications (plan 2026-12-14-plodder-notifications): the bell, device sign-up rules, the tap link, the notifier.
    await p.goto(`${DASH}/#queue`); await p.waitForTimeout(1500);
    expect('bell in the header', await p.locator('#bell').isVisible(), true);
    await p.click('#bell'); await p.waitForTimeout(500);
    expect('bell opens the notifications dialog', await p.locator('#notif').isVisible(), true);
    const ntState = await p.locator('#nt-state').textContent();
    console.log('notifications dialog says:', JSON.stringify(ntState), await p.evaluate(async () => ({ push: 'PushManager' in window, perm: window.Notification?.permission, reg: !!(await navigator.serviceWorker?.getRegistration()) })));
    expect('dialog says it is off here', /^Off for this device|cannot receive|blocked/.test(ntState), true);
    await shot('notifications', p.locator('#notif'));
    await p.click('#nt-close');
    const errsBefore = errs.length;
    const pushApi = await p.evaluate(async () => {
      const post = async (a, b) => { const r = await fetch(`/api/push/${a}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-harness': '1' }, body: JSON.stringify(b) }); return [r.status, await r.json()]; };
      const keys = { p256dh: 'B' + 'A'.repeat(86), auth: 'A'.repeat(22) };
      const key = await (await fetch('/api/push/key')).json();
      const ok = await post('subscribe', { subscription: { endpoint: 'https://push.invalid/x', keys } });
      const local = await post('subscribe', { subscription: { endpoint: 'https://127.0.0.1:4097/x', keys } });
      const plain = await post('subscribe', { subscription: { endpoint: 'http://push.invalid/x', keys } });
      const off = await post('unsubscribe', { endpoint: 'https://push.invalid/x' });
      return { keyLen: key.publicKey.length, ok, local: local[0], plain: plain[0], off: off[1].devices };
    });
    errs.splice(errsBefore);   // the refused subscriptions above are this check's own 400s
    expect('push key is a P-256 point', pushApi.keyLen, 87);
    expect('a push service subscription is kept', `${pushApi.ok[0]} ${pushApi.ok[1].devices}`, '200 1');
    expect('a local endpoint is refused', pushApi.local, 400);
    expect('a plain http endpoint is refused', pushApi.plain, 400);
    expect('unsubscribe forgets the device', pushApi.off, 0);
    await p.goto(`${DASH}/?task=${t2.id}#queue`); await p.waitForTimeout(2500);
    expect('a notification link opens that chain', `${await p.evaluate(() => location.search)}|${await p.locator(`#q-${t2.id}`).getAttribute('class')}`.replace(/(card|jobpage) qcard\s*/, ''), '|hl');
    const slog = fs.readFileSync(path.join(env.tmp, 'logs', 'server.log'), 'utf8');
    console.log('notifier log:', slog.split('\n').filter((l) => l.startsWith('notify:')).join(' / ') || '(none)');
    expect('notifier announced a step or a chain end', /notify: .*(done|failed|stopped)/.test(slog), true);

    // Files tab API (plan 2026-12-16-plodder-files-tab, Task 2): owner-only, read-only, hidden paths refused.
    const FD = path.join(env.code, 'files-demo');
    const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');   // 1x1, a real image
    const demo = { 'src/app.js': "console.log('files')\n", '.env': 'K=1', 'notes #2 é.md': 'hi', 'img/p.png': PNG,
      'src/long.js': Array.from({ length: 400 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n') + '\n',
      'src/multi.js': '/* one\ntwo\nthree */\nconst x = "a";\n', 'src/huge.js': `const big = "${'x'.repeat(310000)}";\n` };
    for (let i = 0; i < 300; i++) demo[`.tmp/shots/s${String(i).padStart(3, '0')}.png`] = PNG;
    for (const [rel, body] of Object.entries(demo)) { fs.mkdirSync(path.dirname(path.join(FD, rel)), { recursive: true }); fs.writeFileSync(path.join(FD, rel), body); }
    const fapi = async (route, q, headers = {}) => {
      const r = await fetch(`${DASH}/api/files/${route}?${new URLSearchParams({ dir: FD, ...q })}`, { headers });
      const type = r.headers.get('content-type') ?? '';
      return { status: r.status, type, nosniff: r.headers.get('x-content-type-options'), body: type.includes('json') ? await r.json() : null };
    };
    const flist = await fapi('list', { path: '' });
    expect('files: the list shows src, img and the odd name, not .env', `${flist.status} ${flist.body?.entries?.map((e) => e.name).join(',')}`, '200 .tmp,img,src,notes #2 é.md');
    expect('files: read a text file', (await fapi('read', { path: 'src/app.js' })).body?.text, "console.log('files')\n");
    expect('files: .env is not found', (await fapi('read', { path: '.env' })).status, 404);
    expect('files: climbing out is not found', (await fapi('read', { path: '../..' })).status, 404);
    expect('files: a commit ref is not supported yet', (await fapi('list', { path: '', ref: 'abc123' })).status, 400);
    const fraw = await fapi('raw', { path: 'img/p.png' });
    expect('files: raw image', `${fraw.status} ${fraw.type} ${fraw.nosniff}`, '200 image/png nosniff');
    expect('files: raw refuses a text file', (await fapi('raw', { path: 'src/app.js' })).status, 404);
    expect('files: another tailnet user is refused', (await fapi('list', { path: '' }, { 'tailscale-user-login': 'someone@else.example' })).status, 403);
    expect('files: a folder outside the roots is not found', (await (await fetch(`${DASH}/api/files/list?dir=${encodeURIComponent(env.tmp)}&path=`)).status), 404);

    // Project servers API (plan 2026-12-16-plodder-servers, Task 3): owner-only, servers.json re-read per request, Serve off.
    const SD = path.join(env.code, 'servers-demo');
    fs.mkdirSync(SD, { recursive: true });
    fs.writeFileSync(path.join(SD, 'servers.json'), JSON.stringify({ servers: [
      { name: 'web', command: `node -e "require('http').createServer((q,s)=>s.end('hi')).listen(process.env.PORT,'127.0.0.1')"`, port: 5150 },
      { name: 'job', command: `node -e "console.log('built')"` },
    ] }));
    const sapi = async (route, body, headers = { 'x-harness': '1' }) => {
      const r = body === undefined
        ? await fetch(`${DASH}/api/servers${route}${route.includes('?') ? '&' : '?'}dir=${encodeURIComponent(SD)}`, { headers })
        : await fetch(`${DASH}/api/servers/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ dir: SD, ...body }) });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const states = (b) => (b?.servers ?? []).map((x) => `${x.name}:${x.state}`).join(',');
    const sl = await sapi('');
    expect('servers: both entries listed, stopped', `${sl.status} ${states(sl.body)} ${sl.body?.hasFile} ${sl.body?.errors?.length}`, '200 web:stopped,job:stopped true 0');
    const sw = await sapi('start', { name: 'web' });
    expect('servers: start web runs it', `${sw.status} ${sw.body?.state}`, '200 running');
    const hi = await fetch('http://127.0.0.1:5150/').then((r) => r.text()).catch((e) => 'ERR ' + e.message);
    expect('servers: the web server answers', hi, 'hi');
    expect('servers: no link with Serve off', sw.body?.url ?? null, null);
    const ss = await sapi('stop', { name: 'web' });
    expect('servers: stop web', `${ss.status} ${ss.body?.state}`, '200 stopped');
    const gone = await fetch('http://127.0.0.1:5150/').then(() => 'open').catch(() => 'refused');
    expect('servers: port 5150 is closed after stop', gone, 'refused');
    const sj = await sapi('start', { name: 'job' });
    expect('servers: start job', `${sj.status} ${sj.body?.state}`, '200 running');
    await new Promise((r) => setTimeout(r, 2000));
    const sj2 = (await sapi('')).body?.servers?.find((x) => x.name === 'job');
    expect('servers: the job exits with code 0', `${sj2?.state} ${sj2?.exitCode}`, 'exited 0');
    expect('servers: the job log has its output', /built/.test((await sapi('/log?name=job')).body?.text ?? ''), true);
    // Final review: a running entry that leaves servers.json is still listed and can be stopped, but not started.
    await sapi('start', { name: 'web' });
    const sfull = fs.readFileSync(path.join(SD, 'servers.json'), 'utf8');
    fs.writeFileSync(path.join(SD, 'servers.json'), JSON.stringify({ servers: [JSON.parse(sfull).servers[1]] }));
    const orph = (await sapi('')).body?.servers?.find((x) => x.name === 'web');
    expect('servers: a removed running entry is still listed', `${orph?.state} ${orph?.orphan}`, 'running true');
    expect('servers: a removed entry cannot be started', (await sapi('restart', { name: 'web' })).status, 404);
    expect('servers: a removed entry can be stopped', (await sapi('stop', { name: 'web' })).body?.state, 'stopped');
    expect('servers: once stopped it leaves the list', (await sapi('')).body?.servers?.map((x) => x.name).join(','), 'job');
    fs.writeFileSync(path.join(SD, 'servers.json'), sfull);
    expect('servers: another tailnet user is refused', (await sapi('', undefined, { 'tailscale-user-login': 'someone@else.example' })).status, 403);
    expect('servers: a POST from another tailnet user is refused', (await sapi('start', { name: 'web' }, { 'x-harness': '1', 'tailscale-user-login': 'someone@else.example' })).status, 403);
    expect('servers: a POST without x-harness is refused', (await sapi('start', { name: 'web' }, {})).status, 403);
    expect('servers: an unknown name is not found', (await sapi('start', { name: 'nope' })).status, 404);
    expect('servers: a folder outside the roots is not found', (await (await fetch(`${DASH}/api/servers?dir=${encodeURIComponent(env.tmp)}`)).status), 404);
    const nofile = path.join(env.code, 'no-servers'); fs.mkdirSync(nofile, { recursive: true });
    const nf = await (await fetch(`${DASH}/api/servers?dir=${encodeURIComponent(nofile)}`)).json().catch(() => null);
    expect('servers: no servers.json gives an empty list', `${nf?.hasFile} ${nf?.servers?.length}`, 'false 0');
    // A port held by a process Plodder did not start (plan 2026-12-19-server-port-holder): the card says a taken-over
    // server was started outside Plodder, names another holder, and "Stop it and start" sends replace.
    {
      const hp = await browser.newPage({ viewport: { width: 430, height: 900 } });
      hp.on('pageerror', (e) => errs.push('servers holder: ' + e.message));
      let sent = null;
      await hp.route('**/api/servers?*', (r) => r.fulfill({ json: { hasFile: true, errors: [], servers: [
        { name: 'web', command: 'node server.mjs', port: 5150, state: 'running', pid: 900, startedAt: Date.now() - 60000, outside: true },
        { name: 'job', command: 'node build.mjs', port: 5151, state: 'stopped', holder: { pid: 901, startedAt: Date.now() - 600000, command: 'python -m http.server 5151' },
          error: 'port 5151 is in use by python -m http.server 5151 (pid 901, since 10:37)' }] } }));
      await hp.route('**/api/servers/start', (r) => { sent = r.request().postDataJSON(); return r.fulfill({ json: { name: 'job', state: 'running', port: 5151 } }); });
      hp.on('dialog', (d) => d.accept());
      await hp.goto(`${DASH}/#projects/${encodeURIComponent('dir:' + SD)}`);
      await hp.waitForSelector('#servers .srvrow', { timeout: 10000 }).catch(() => {});
      const rowText = async (n) => (await hp.locator(`#servers .srvrow[data-name="${n}"]`).innerText().catch(() => '')).replace(/\s+/g, ' ');
      expect('servers: a taken-over server says it was started outside Plodder', /started outside Plodder/.test(await rowText('web')), true);
      expect('servers: a held port names its holder', /in use by python -m http\.server 5151 \(pid 901/.test(await rowText('job')), true);
      expect('servers: a held port offers Stop it and start', await hp.locator('#servers [data-srv="replace"][data-name="job"]').innerText().catch(() => ''), 'Stop it and start');
      await hp.click('#servers [data-srv="replace"][data-name="job"]').catch(() => {});
      await hp.waitForTimeout(800);
      expect('servers: Stop it and start sends replace', JSON.stringify(sent && { name: sent.name, replace: sent.replace }), '{"name":"job","replace":true}');
      await hp.close();
    }

    // Syntax colouring (Task 5): the vendored highlight.js files, and nothing else under /vendor.
    const vend = async (u) => { const r = await fetch(DASH + u); return `${r.status} ${r.status === 200 ? r.headers.get('content-type') : ''}`.trim(); };
    expect('hljs: core script served', await vend('/vendor/hljs/highlight.min.js'), '200 text/javascript');
    expect('hljs: powershell served', await vend('/vendor/hljs/powershell.min.js'), '200 text/javascript');
    expect('hljs: nothing else under /vendor', `${await vend('/vendor/hljs/..%2F..%2Fserver.ts')} ${await vend('/vendor/hljs/other.js')} ${await vend('/vendor/x.js')}`, '404 404 404');

    // Files tab UI (Task 3): two columns wide, one at a time on a phone, not repainted by the poll.
    const fhash = (rel = '', q = '') => `${DASH}/${q}#projects/${encodeURIComponent('dir:' + FD)}/files${rel ? '/' + encodeURIComponent(rel) : ''}`;
    const topNames = (pg) => pg.locator('#ftree .frow[data-d="0"] .fname').allTextContents();
    const shown = (pg, sel) => pg.locator(sel).first().isVisible().catch(() => false);
    const wide = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    wide.on('pageerror', (e) => errs.push('files wide: ' + e.message));
    await wide.goto(fhash('', '?poll=1000')); await wide.waitForSelector('#ftree .frow', { timeout: 10000 }).catch(() => {});
    expect('files: the tab shows for this PC', await wide.locator('.dtabs [data-dtab="files"]').count(), 1);
    expect('files: the tree lists the top level', (await topNames(wide)).join(','), '.tmp,img,src,notes #2 é.md');
    await wide.click('[data-fdir="src"]'); await wide.click('[data-ffile="src/app.js"]');
    await wide.waitForSelector('#fview .ln', { timeout: 5000 }).catch(() => {});
    expect('files: wide shows tree and file side by side', `${await shown(wide, '#ftree')} ${await shown(wide, '#fview .fcode')}`, 'true true');
    expect('files: line 1 is numbered', `${await wide.locator('#fview .ln').first().getAttribute('data-n')}|${await wide.locator('#fview .ln').first().textContent()}`, "1|console.log('files')");
    await wide.click('[data-ffile="src/long.js"]'); await wide.waitForSelector('#fview .ln[data-n="400"]', { timeout: 5000 }).catch(() => {});
    await wide.evaluate(() => { document.querySelector('#fview .ln[data-n="200"]').scrollIntoView(); document.querySelector('#fview .fcode').__kept = 1; });
    const y0 = await wide.evaluate(() => scrollY);
    await wide.waitForTimeout(3500);   // three polls at ?poll=1000
    expect('files: scroll survives a refresh and the file is not repainted', `${await wide.evaluate(() => scrollY) === y0 && y0 > 0} ${await wide.evaluate(() => document.querySelector('#fview .fcode')?.__kept === 1)}`, 'true true');
    await wide.screenshot({ path: path.join(OUT, 'files-wide.png') });
    const t0 = Date.now();
    await wide.click('[data-fdir=".tmp"]'); await wide.click('[data-fdir=".tmp/shots"]');
    await wide.waitForSelector('[data-ffile=".tmp/shots/s299.png"]', { timeout: 5000 }).catch(() => {});
    const t300 = Date.now() - t0;
    expect('files: a folder of 300 files opens in under 1 s', `${await wide.locator('[data-ffile^=".tmp/shots/"]').count()} ${t300 < 1000}`, '300 true');
    await wide.click('[data-ffile=".tmp/shots/s000.png"]'); await wide.waitForSelector('#fview img.fimg', { timeout: 5000 }).catch(() => {});
    expect('files: an image shows inline', await wide.locator('#fview img.fimg').evaluate((i) => i.complete && i.naturalWidth > 0).catch(() => false), true);
    // Syntax colouring (Task 6): coloured spans per line, a block comment coloured on every line, big files plain.
    const openF = async (rel, sel) => { await wide.click(`[data-ffile="${rel}"]`); if (sel) await wide.waitForSelector(sel, { timeout: 8000 }).catch(() => {}); else await wide.waitForTimeout(2000); };
    await openF('src/app.js', '#fview .ln .hljs-string');
    expect('hljs: a string is coloured', await wide.locator('#fview .ln .hljs-string').count() >= 1, true);
    await openF('src/long.js', '#fview .ln[data-n="1"] .hljs-keyword');
    expect('hljs: line numbers stay and keywords are coloured', `${await wide.locator('#fview .ln').count()} ${await wide.locator('#fview .ln[data-n="1"] .hljs-keyword').count()}`, '400 1');
    await openF('src/multi.js', '#fview .ln[data-n="3"] .hljs-comment');
    expect('hljs: a block comment is coloured on every line', await wide.evaluate(() => [1, 2, 3, 4].map((n) => document.querySelectorAll(`#fview .ln[data-n="${n}"] .hljs-comment`).length).join(',')), '1,1,1,0');
    expect('hljs: the comment text is intact', await wide.locator('#fview .ln[data-n="2"]').textContent(), 'two');
    await openF('src/huge.js');
    expect('hljs: a file over 300 KB stays plain', `${await wide.locator('#fview .ln').count()} ${await wide.locator('#fview [class*="hljs-"]').count()}`, '1 0');
    await wide.click('[data-ffile="src/multi.js"]'); await wide.waitForTimeout(800);
    await wide.screenshot({ path: path.join(OUT, 'files-hljs.png') });
    await wide.close();

    // Servers card (plan 2026-12-16-plodder-servers, Task 4): on the project Overview, owner only, phone-sized.
    const shash = (dir) => `${DASH}/?poll=1000#projects/${encodeURIComponent('dir:' + dir)}/overview`;
    const rowText = (pg, name) => pg.locator(`#servers .srvrow[data-name="${name}"]`).innerText().catch(() => '');
    const waitRow = async (pg, name, re, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (re.test(await rowText(pg, name))) return true; await pg.waitForTimeout(200); } return false; };
    const sv = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    sv.on('pageerror', (e) => errs.push('servers wide: ' + e.message));
    await sv.goto(shash(SD)); await sv.waitForSelector('#servers .srvrow', { timeout: 10000 }).catch(() => {});
    expect('servers card: two rows on the Overview', await sv.locator('#servers .srvrow').count(), 2);
    expect('servers card: the job shows its exit', await waitRow(sv, 'job', /Exited \(code 0\)/), true);
    await sv.click('#servers .srvrow[data-name="web"] [data-srv="start"]').catch(() => {});
    expect('servers card: Start makes web Running', await waitRow(sv, 'web', /Running/), true);
    expect('servers card: Stop and Restart while running', `${await sv.locator('.srvrow[data-name="web"] [data-srv="stop"]').count()} ${await sv.locator('.srvrow[data-name="web"] [data-srv="restart"]').count()} ${await sv.locator('.srvrow[data-name="web"] [data-srv="start"]').count()}`, '1 1 0');
    // Share publicly (follow-up): a fake cloudflared prints the link (PLODDER_TUNNEL_CMD in the dry-run env).
    await sv.click('.srvrow[data-name="web"] [data-srv="share"]').catch(() => {});
    const pub = await sv.waitForSelector('.srvrow[data-name="web"] .srvpub a', { timeout: 15000 }).then(() => true).catch(() => false);
    expect('servers card: Share publicly shows the public link', pub ? await sv.locator('.srvrow[data-name="web"] .srvpub a').getAttribute('href') : 'none', 'https://dry-run-demo.trycloudflare.com');
    expect('servers card: the public link says who can open it', /Anyone with this link can open it/.test(await sv.locator('.srvrow[data-name="web"] .srvpub').innerText().catch(() => '')), true);
    await sv.screenshot({ path: path.join(OUT, 'servers-share.png') });
    await sv.click('.srvrow[data-name="web"] [data-srv="unshare"]').catch(() => {});
    expect('servers card: Stop sharing ends the share', await sv.waitForSelector('.srvrow[data-name="web"] [data-srv="share"]', { timeout: 10000 }).then(async () => (await sv.locator('.srvrow[data-name="web"] .srvpub').count()) === 0).catch(() => false), true);
    await sv.click('#servers [data-srvlog="job"] summary').catch(() => {});
    await sv.waitForSelector('#servers [data-srvlog="job"] pre', { timeout: 5000 }).catch(() => {});
    expect('servers card: the job log opens', /built/.test(await sv.locator('#servers [data-srvlog="job"] pre').innerText().catch(() => '')), true);
    await sv.waitForTimeout(2500);   // two polls at ?poll=1000
    expect('servers card: the log stays open across polls', await sv.locator('#servers [data-srvlog="job"][open]').count(), 1);
    await sv.screenshot({ path: path.join(OUT, 'servers-wide.png') });
    await sv.click('#servers .srvrow[data-name="web"] [data-srv="stop"]').catch(() => {});
    expect('servers card: Stop returns web to Stopped', await waitRow(sv, 'web', /Stopped/), true);
    await sv.goto(shash(path.join(env.code, 'no-servers'))); await sv.waitForFunction(() => { const b = document.querySelector('#servers'); return b && /no-servers$/.test(b.dataset.dir) && !/Loading/.test(b.innerText); }, null, { timeout: 10000 }).catch(() => {});
    expect('servers card: a project without servers.json says how to add one', await sv.locator('#servers').innerText().catch(() => ''), 'Add servers.json to this project to run its servers from here.');
    await sv.close();
    const svp = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    svp.on('pageerror', (e) => errs.push('servers phone: ' + e.message));
    await svp.goto(shash(SD)); await svp.waitForSelector('#servers .srvrow', { timeout: 10000 }).catch(() => {});
    await svp.locator('#servers .srvrow[data-name="web"] [data-srv="start"]').tap().catch(() => {});
    expect('servers card: Start from the phone', await waitRow(svp, 'web', /Running/), true);
    expect('servers card: the command is readable on the phone', await svp.locator('.srvrow[data-name="job"] .srvcmd').isVisible().catch(() => false) && /console\.log\('built'\)/.test(await svp.locator('.srvrow[data-name="job"] .srvcmd').innerText().catch(() => '')), true);
    expect('servers card: no sideways scroll on a phone', await svp.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
    expect('servers card: rows are touch-sized', await svp.locator('#servers .srvrow').first().evaluate((r) => r.getBoundingClientRect().height >= 40, null, { timeout: 3000 }).catch(() => false), true);
    await svp.locator('#servers').scrollIntoViewIfNeeded().catch(() => {});
    await svp.screenshot({ path: path.join(OUT, 'servers-phone.png') });
    await svp.locator('#servers .srvrow[data-name="web"] [data-srv="stop"]').tap().catch(() => {});
    expect('servers card: Stop from the phone', await waitRow(svp, 'web', /Stopped/), true);
    await svp.close();
    const svg = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await svg.route('**/api/now', async (route) => { const r = await route.fetch(); const j = await r.json(); j.queue.canEdit = false; await route.fulfill({ response: r, json: j }); });
    await svg.route('**/api/queue', async (route) => { const r = await route.fetch(); const j = await r.json(); j.canEdit = false; await route.fulfill({ response: r, json: j }); });
    await svg.goto(shash(SD)); await svg.waitForTimeout(3000);
    expect('servers card: none without edit rights', await svg.locator('#servers').count(), 0);
    await svg.close();
    // Copy link (follow-up): a server with a link gets a Copy link button beside Open. Serve is off in the dry run, so the
    // answer is given a link here.
    const cctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'] });
    const sc = await cctx.newPage();
    await sc.route('**/api/servers?*', async (route) => { const r = await route.fetch(); const j = await r.json();
      for (const x of j.servers ?? []) if (x.name === 'web') Object.assign(x, { state: 'running', url: 'https://pc.example.ts.net:5150', startedAt: Date.now() });
      await route.fulfill({ response: r, json: j }); });
    await sc.goto(`${DASH}/#projects/${encodeURIComponent('dir:' + SD)}/overview`); await sc.waitForSelector('#servers [data-srvcopy]', { timeout: 10000 }).catch(() => {});
    await sc.click('#servers [data-srvcopy]').catch(() => {});
    await sc.waitForTimeout(300);
    expect('servers card: Copy link copies the link', `${await sc.locator('#servers [data-srvcopy]').first().textContent().catch(() => '')} ${await sc.evaluate(() => navigator.clipboard.readText()).catch(() => 'ERR')}`, 'Copied https://pc.example.ts.net:5150');
    await sc.screenshot({ path: path.join(OUT, 'servers-copy.png') });
    await cctx.close();

    // No cloud key (plan 2026-12-21-plodder-setup-plan): apply-config made only the local agents, so the presets put the
    // Planner and Judge on the local model, Visual change drops its Visual Review (Opus only), the + menu offers no agent
    // without a model and a Judge added there starts local.
    const reg = await (await fetch(`${DASH}/api/agents`)).json();
    expect('agents: the made ids are served', Array.isArray(reg.generated) && reg.generated.includes('judge-opus'), true);
    const nk = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    nk.on('pageerror', (e) => errs.push('no key: ' + e.message));
    await nk.route('**/api/agents', async (route) => { const r = await route.fetch(); const j = await r.json();
      j.generated = j.agents.flatMap((a) => Object.keys(a.models).filter((m) => !j.models[m]?.cloud).map((m) => `${a.key}-${m}`));
      await route.fulfill({ response: r, json: j }); });
    await nk.goto(`${DASH}/#queue`); await nk.waitForTimeout(2500);
    const nkChips = async () => (await nk.locator('#at-chain .stepchip').evaluateAll((els) => els.map((e) => {
      const sel = e.querySelector('select:not([data-seffort])'); const m = sel ? sel.options[sel.selectedIndex].text : (e.querySelector('.smodel')?.textContent ?? '');
      return e.querySelector('b').textContent + (m ? ` (${m})` : '');
    }))).join(' > ');
    await nk.locator('[data-addtask]').first().click(); await nk.waitForTimeout(800);
    for (const [k, want] of [['feature', 'Planner (Local) > Coder (Local) > Judge (Local) > Coder (Local)'],
      ['visual-change', 'Planner (Local) > Coder (Local) > Judge (Local) > Coder (Local)']]) {
      await nk.selectOption('#at-tpl', k); await nk.waitForTimeout(300);
      if (await nk.locator('#ask').evaluate((d) => d.open)) { await nk.locator('#ask-yes').click(); await nk.waitForTimeout(300); }
      expect(`no key: preset ${k}`, await nkChips(), want);
    }
    expect('no key: no Visual Review in the + menu', await nk.locator('#at-menu [data-sadd="visual-review"]').count(), 0);
    await nk.selectOption('#at-tpl', 'change'); await nk.waitForTimeout(300);
    if (await nk.locator('#ask').evaluate((d) => d.open)) { await nk.locator('#ask-yes').click(); await nk.waitForTimeout(300); }
    await nk.click('#at-plus'); await nk.click('#at-menu [data-sadd="judge"]'); await nk.waitForTimeout(300);
    expect('no key: a Judge from the menu starts local', await nkChips(), 'Coder (Local) > Judge (Local) > Coder (Local)');
    await nk.close();

    const ph = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    ph.on('pageerror', (e) => errs.push('files phone: ' + e.message));
    await ph.goto(fhash()); await ph.waitForSelector('#ftree .frow', { timeout: 10000 }).catch(() => {});
    const noSideways = () => ph.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    expect('files: phone shows the tree alone', `${await shown(ph, '#ftree .frow')} ${await shown(ph, '#fview')} ${await noSideways()}`, 'true false true');
    expect('files: phone rows are at least 40 px', await ph.locator('#ftree .frow').first().evaluate((r) => r.getBoundingClientRect().height >= 40), true);
    await ph.tap('[data-ffile="notes #2 é.md"]'); await ph.waitForSelector('#fview .ln', { timeout: 5000 }).catch(() => {});
    expect('files: phone opens the file alone with a back button', `${await shown(ph, '#ftree')} ${await shown(ph, '#fview .fback')} ${await noSideways()}`, 'false true true');
    expect('files: the hash round-trips the name', await ph.evaluate(() => decodeURIComponent(location.hash.split('/')[3] ?? '')), 'notes #2 é.md');
    await ph.reload(); await ph.waitForSelector('#fview .ln', { timeout: 10000 }).catch(() => {});
    expect('files: a reload reopens the file', await ph.locator('#fview .ln').first().textContent().catch(() => ''), 'hi');
    await ph.screenshot({ path: path.join(OUT, 'files-phone-file.png') });
    await ph.goBack(); await ph.waitForTimeout(1500);
    expect('files: back returns to the tree', `${await shown(ph, '#ftree .frow')} ${await shown(ph, '#fview')}`, 'true false');
    await ph.screenshot({ path: path.join(OUT, 'files-phone-tree.png') });
    // Final review: "‹ Projects" from the Files tab must return to the project list on a phone.
    await ph.tap('.detail [data-back]'); await ph.waitForTimeout(1500);
    expect('files: phone back from the Files tab shows the project list', `${await shown(ph, '.side')} ${await shown(ph, '#files')}`, 'true false');
    await ph.close();

    const guest = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await guest.route('**/api/now', async (route) => { const r = await route.fetch(); const j = await r.json(); j.queue.canEdit = false; await route.fulfill({ response: r, json: j }); });
    await guest.route('**/api/queue', async (route) => { const r = await route.fetch(); const j = await r.json(); j.canEdit = false; await route.fulfill({ response: r, json: j }); });
    await guest.goto(fhash()); await guest.waitForTimeout(3000);
    expect('files: no tab and no tree without edit rights', `${await guest.locator('[data-dtab="files"]').count()} ${await guest.locator('#files').count()}`, '0 0');
    await guest.close();

    const trace = path.join(env.calls, 'trace.jsonl');
    expect('nothing read opencode.json', fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').trim() : '', '');
    expect('page errors', errs.join(' | ') || 'none', 'none');
  } catch (e) {
    console.log('FAIL', e && e.stack || e);
    failures++;
  } finally {
    if (browser) await browser.close();
    const gone = child.exitCode !== null ? Promise.resolve() : new Promise((r) => child.on('exit', r));
    child.stdin.end();
    child.kill('SIGTERM');
    await gone;
    console.log(`screenshots in ${OUT}`);
    console.log(failures ? `${failures} FAILED` : 'ALL OK');
    process.exitCode = failures ? 1 : 0;
  }
})();
