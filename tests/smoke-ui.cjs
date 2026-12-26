// Browser smoke test — the app, as a reader meets it, in headless Chromium.
//
//   node tests/smoke-ui.cjs            (or: npm run smoke)
//   node tests/smoke-ui.cjs --strict   fail, rather than skip, without Playwright
//
// run-tests.cjs proves the engine and reads the source; it never renders a
// page. This loads the BUILT pages (run tools/build.cjs first), clears the
// browser's storage so the app starts on its own built-in sample plan — never
// a real one — and walks it: every tab under every withdrawal strategy, across
// the looks, plus the handful of interactions that have broken before (a hidden
// panel coming back, the timeline playing, Sensitivity's figures, the strategy
// screens). Any page error or console error fails the run.
//
// Playwright is not a dependency of this repo. The script uses one already on
// the machine (`npm i -g playwright` and `npx playwright install chromium`),
// or skips with a message. PLAYWRIGHT_CHROMIUM points it at a Chromium binary.
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const STRICT = process.argv.includes('--strict');

let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  console.log('SKIPPED — Playwright is not installed. `npm i -g playwright && npx playwright install chromium`, then run again.');
  process.exit(STRICT ? 1 : 0);
}

// ── A static server for the repo, on a free port, local only ────────────────
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.woff2': 'font/woff2', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};
const serve = () => new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent((req.url || '/').split('?')[0]);
    const file = path.join(ROOT, url === '/' ? 'index.html' : url);
    // Only what the pages load: no exported plans, nothing outside the repo.
    if (!file.startsWith(ROOT + path.sep) || /retirement-plan-.*\.json$|-data\.json$/.test(file)
        || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); res.end(); return;
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  server.listen(0, '127.0.0.1', () => resolve(server));
});

const launch = async () => {
  const explicit = process.env.PLAYWRIGHT_CHROMIUM;
  if (explicit) return chromium.launch({ executablePath: explicit });
  try {
    return await chromium.launch();
  } catch (e) {
    // Cloud sessions ship a Chromium that a newer Playwright may not name.
    const fallback = '/opt/pw-browsers/chromium';
    if (fs.existsSync(fallback)) return chromium.launch({ executablePath: fallback });
    throw e;
  }
};

// ── Results ─────────────────────────────────────────────────────────────────
let pass = 0;
const failures = [];
const ok = (cond, label, detail) => {
  if (cond) { pass++; return; }
  failures.push(detail ? `${label} — ${detail}` : label);
  console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
};
const section = (name) => console.log(`\n${name}`);

const APP_VERSION = (/window\.APP_VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')) || [])[1];

// A fresh visit: empty storage, the sample plan, the full planner showing.
const visit = async (browser, base, { look = 'dark', strategy = null, page: pageName = 'index.html', viewport } = {}) => {
  const context = await browser.newContext({ viewport: viewport || { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  const requests = [];
  page.on('pageerror', (e) => errors.push(e.message.split('\n')[0]));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().split('\n')[0]); });
  page.on('request', (r) => requests.push(r.url()));
  await page.goto(`${base}/${pageName}`);
  await page.evaluate((l) => {
    localStorage.clear();
    localStorage.setItem('retirement_planner_tour_seen', '1');
    localStorage.setItem('retirement_planner_theme', l);
  }, look);
  await page.reload();
  if (pageName === 'index.html') {
    await page.waitForSelector('main');
    const explore = await page.$('text=Explore with sample data');
    if (explore) await explore.click();
    await page.click('text=No thanks', { timeout: 1500 }).catch(() => {});
    await page.click('aside >> text=Show everything', { timeout: 1500 }).catch(() => {});
    if (strategy) {
      await page.click('aside >> text=Personal Info');
      await page.selectOption('select[aria-label="Withdrawal strategy"]', strategy);
      await page.waitForTimeout(300);
    }
  }
  return { page, errors, requests, close: () => context.close() };
};
const mainText = (page) => page.evaluate(() => (document.querySelector('main') || document.body).innerText || '');
// The sidebar's tabs carry data-tab; the buttons below them (Guided Setup,
// the tour, Reports…) open dialogs and are not tabs. A tab reads
// "<icon>\n<label>", so it is matched on the label alone.
const tabList = (page) => page.$$eval('aside nav [data-tab]', (bs) =>
  bs.map((b) => ({ id: b.dataset.tab, label: b.innerText.trim().split('\n').pop().trim() })));
const tab = async (page, label) => {
  const t = (await tabList(page)).find((x) => x.label === label || x.id === label);
  if (!t) throw new Error(`no "${label}" tab`);
  await page.click(`aside nav [data-tab="${t.id}"]`);
  await page.waitForTimeout(600);
  return t.id;
};

// One visit per check. A failed assertion or a thrown error is recorded, the
// page is closed and the run moves on, so one broken screen cannot hide the
// rest — and every check ends by asking whether the page logged an error.
// --only=<regex> runs just the checks whose names match, while working on one.
const ONLY = (process.argv.find((a) => a.startsWith('--only=')) || '').slice(7);
const check = async (browser, base, name, opts, fn) => {
  if (ONLY && !new RegExp(ONLY, 'i').test(name)) return;
  let v;
  try {
    v = await visit(browser, base, opts);
    await fn(v);
    ok(v.errors.length === 0, `${name}: no page or console errors`, v.errors.slice(0, 3).join(' | '));
  } catch (e) {
    ok(false, `${name}: ran to the end`, String((e && e.message) || e).split('\n')[0]);
  } finally {
    if (v) await v.close().catch(() => {});
  }
};

(async () => {
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await launch();
  const t0 = Date.now();
  try {
    // ── 1. Every tab, under every strategy, across the looks ─────────────────
    section('Every tab renders, under every withdrawal strategy');
    const combos = [['target', 'dark'], ['guardrails', 'light'], ['constant', 'observatory'], ['percent', 'neon'],
      ['rmd', 'aurora'], ['vanguard', 'ember'], ['vpw', 'prism']];
    for (const [strategy, look] of combos) {
      await check(browser, base, `${strategy}/${look}`, { look, strategy }, async (v) => {
        const lookAttr = await v.page.evaluate(() => document.documentElement.getAttribute('data-look'));
        if (look !== 'dark' && look !== 'light') ok(lookAttr === look, `${look}: the look is applied`, `data-look=${lookAttr}`);
        const tabs = await tabList(v.page);
        ok(tabs.length >= 11, `${strategy}/${look}: the full planner lists its eleven tabs`, `${tabs.length} tabs`);
        for (const t of tabs) {
          await tab(v.page, t.id);
          const current = await v.page.evaluate(() => (document.querySelector('aside nav [data-tab][aria-current="page"]') || {}).dataset?.tab);
          const len = (await mainText(v.page)).length;
          ok(current === t.id && len > 50, `${strategy}/${look}: "${t.label}" opens and renders`, `current=${current}, ${len} characters`);
          // A tab that crashed takes the sidebar with it; stop here rather
          // than report every later tab as missing.
          if (current !== t.id) break;
        }
      });
    }

    // ── 2. The Dashboard's own interactions ──────────────────────────────────
    section('Dashboard: the version, the timeline, a hidden panel');
    await check(browser, base, 'Dashboard', {}, async (v) => {
      const side = await v.page.evaluate(() => document.querySelector('aside').innerText);
      ok(APP_VERSION && side.includes(`v${APP_VERSION}`), 'the sidebar shows the built version', APP_VERSION);
      await tab(v.page, 'Dashboard');
      const slider = v.page.locator('[role="slider"][aria-label="Year of the plan"]');
      ok(await slider.count() === 1, 'the year-by-year timeline is on the Dashboard');
      if (await slider.count() === 1) {
        const before = Number(await slider.getAttribute('aria-valuenow'));
        await v.page.click('[aria-label="Play the plan year by year"]');
        await v.page.waitForTimeout(1200);
        await v.page.click('[aria-label="Pause"]').catch(() => {});
        const after = Number(await slider.getAttribute('aria-valuenow'));
        ok(after > before, 'play steps through the years', `${before} → ${after}`);
      }
      const hides = v.page.locator('main button:text-is("Hide")');
      const panelsBefore = await hides.count();
      ok(panelsBefore > 0, 'Dashboard panels can be hidden');
      if (panelsBefore > 0) {
        await hides.first().click();
        await v.page.waitForTimeout(300);
        const again = v.page.locator('button:text-is("Show it again")');
        ok(await again.count() === 1, 'a hidden panel leaves a way back');
        if (await again.count() === 1) {
          await again.click();
          await v.page.waitForTimeout(300);
          ok(await hides.count() === panelsBefore, 'and "Show it again" brings it back', `${await hides.count()} of ${panelsBefore}`);
        }
      }
    });

    // ── 2b. The what-if card scrolls away; a slim strip stands in for it ────
    section('Dashboard: the what-if strip');
    await check(browser, base, 'What-if strip', {}, async (v) => {
      await tab(v.page, 'Dashboard');
      const card = '[data-tour="whatif-levers"]';
      await v.page.click(`${card} button[aria-expanded]`);   // open the card
      await v.page.waitForTimeout(300);
      ok(await v.page.locator('[data-whatif-strip]').count() === 0, 'while the card is on screen there is no strip');
      // Move a slider, so the page shows a what-if.
      const slider = v.page.locator(`${card} input[type="range"]`).first();
      await slider.focus();
      await v.page.keyboard.press('ArrowLeft');
      await v.page.waitForTimeout(400);
      // Scroll well past the card.
      await v.page.evaluate(() => {
        const m = document.querySelector('main');
        const el = (m && m.scrollHeight > m.clientHeight) ? m : document.scrollingElement;
        el.scrollTop = 2000;
      });
      await v.page.waitForTimeout(500);
      const cardTop = await v.page.$eval(card, (el) => el.getBoundingClientRect().bottom);
      ok(cardTop < 0, 'the card scrolls away with the page', `bottom at ${Math.round(cardTop)}px`);
      const strip = v.page.locator('[data-whatif-strip]');
      ok(await strip.count() === 1, 'and a strip takes its place');
      if (await strip.count() === 1) {
        const box = await strip.boundingBox();
        ok(box.height < 70 && box.y >= 0 && box.y < 40, 'pinned at the top, one line high', `${Math.round(box.height)}px at y=${Math.round(box.y)}`);
        ok(/retire at|I retire at/.test(await strip.innerText()), 'naming what has changed');
        await strip.locator('button:has-text("Sliders")').click();
        await v.page.waitForTimeout(250);
        ok(await strip.locator('input[type="range"]').count() >= 4, 'the sliders come down on demand');
        await strip.locator('button:has-text("Back to my plan")').click();
        await v.page.waitForTimeout(400);
        ok(/following your plan/.test(await strip.innerText()), 'and Back to my plan undoes the what-if', await strip.innerText());
      }
    });

    // ── 2c. Planning for the Social Security shortfall ─────────────────────
    section('About you: the Social Security shortfall');
    await check(browser, base, 'SS shortfall', {}, async (v) => {
      await tab(v.page, 'personal');
      ok(/Chance at least one of you is alive at \d+: \d+%/.test(await v.page.$eval('[data-longevity-odds]', (el) => el.innerText)),
        'the planning age shows the odds of reaching it');
      await v.page.selectOption('select[aria-label="Social Security shortfall"]', 'oasi');
      await v.page.waitForTimeout(400);
      ok(/Every Social Security payment in the plan/.test(await v.page.$eval('[data-ss-shortfall]', (el) => el.innerText)),
        'choosing the Trustees’ cut says what it does');
      // The Assumptions tab lists what the plan rests on, from the live plan.
      await tab(v.page, 'faq');
      const card = await v.page.$eval('[data-plan-assumptions]', (el) => el.innerText);
      ok(/Inflation: 3\.0% a year/.test(card) && /Investment growth: \d+\.\d% a year/.test(card),
        'the Assumptions tab opens with what the plan assumes');
      ok(/Benefits: cut to 78% from 2033/.test(card), 'and follows the plan: the Social Security cut just chosen');
      ok(/Source: 2026 Social Security Trustees Report/.test(card), 'with the source of each outside figure');
    });

    // ── 3. The look picker ───────────────────────────────────────────────────
    section('The look picker');
    await check(browser, base, 'Looks', {}, async (v) => {
      await v.page.click('aside >> text=Classic dark');
      await v.page.click('[role="radiogroup"][aria-label="Look"] >> role=radio[name=/Abyss/]');
      await v.page.waitForTimeout(300);
      ok(await v.page.evaluate(() => document.documentElement.getAttribute('data-look')) === 'abyss', 'choosing a look applies it');
      ok(await v.page.evaluate(() => localStorage.getItem('retirement_planner_theme')) === 'abyss', 'and remembers it in this browser');
    });

    // ── 4. Sensitivity, under a target and under a strategy ─────────────────
    section('Will it last? → What matters most');
    for (const strategy of ['target', 'percent']) {
      await check(browser, base, `Sensitivity (${strategy})`, { strategy }, async (v) => {
        await tab(v.page, 'Will it last?');
        await v.page.click('text=What matters most');
        await v.page.click('text=Run Sensitivity Analysis');
        await v.page.waitForSelector('text=Impact Ranking', { timeout: 60000 });
        await v.page.waitForTimeout(500);
        const text = await mainText(v.page);
        const ranges = [...text.matchAll(/Range: \$([\d,]+)/g)].map((m) => Number(m[1].replace(/,/g, '')));
        // The sample couple's life expectancies end the plan before its legacy
        // age; reading a row at the legacy age put $0 in every range.
        ok(ranges.length > 3 && ranges.some((r) => r > 0), `${strategy}: the ranges are real figures`, ranges.slice(0, 4).join(', '));
        if (strategy === 'percent') {
          ok(text.includes('Withdrawal Rate') && !text.includes('Annual Spending Goal'),
            'percent: the spending lever is the withdrawal rate');
        } else {
          ok(text.includes('Annual Spending Goal'), 'target: the spending lever is the spending goal');
        }
      });
    }

    // ── 5. Every strategy, compared on the same markets ─────────────────────
    section('Will it last? → compare all seven strategies');
    await check(browser, base, 'Strategy comparison', {}, async (v) => {
      await tab(v.page, 'Will it last?');
      await v.page.click('text=Compare all seven');
      await v.page.waitForSelector('th:text-is("Money lasts")', { timeout: 120000 });
      const rows = await v.page.$$eval('table', (ts) => {
        const t = ts.find((x) => x.innerText.includes('Money lasts'));
        return t ? t.querySelectorAll('tbody tr').length : 0;
      });
      ok(rows === 7, 'one row per strategy', `${rows} rows`);
    });

    // ── 6. Reports ───────────────────────────────────────────────────────────
    section('Reports');
    for (const strategy of ['target', 'percent']) {
      await check(browser, base, `Reports (${strategy})`, { strategy }, async (v) => {
        for (const [button, title] of [['Plan Summary Report', 'Retirement Plan Summary'], ['What Breaks First', 'What Breaks First']]) {
          await v.page.click('aside >> text=Reports');
          await v.page.click(`button:has-text("${button}")`);
          await v.page.waitForSelector('#report-print', { timeout: 30000 });
          const text = await v.page.evaluate(() => document.getElementById('report-print').innerText);
          ok(text.includes(title), `${strategy}: ${button} opens`);
          if (button === 'What Breaks First') {
            ok(strategy === 'percent' ? text.includes('Spending has no row') : /\nSpending\t/.test(text),
              `${strategy}: the spending edge is ${strategy === 'percent' ? 'left out, with the reason' : 'measured'}`);
          } else {
            ok(/What the Plan Assumes/.test(text) && /Money has to last/.test(text), `${strategy}: the summary lists what the plan assumes`);
            if (strategy === 'percent') ok(/Withdrawal Strategy/i.test(text) && text.includes('Fixed percentage'), 'percent: the summary names the strategy');
          }
          await v.page.click('#report-print >> button:text-is("Close")');
          await v.page.waitForTimeout(200);
        }
      });
    }

    // ── 7. The AI assistant sends nothing until it has a key ────────────────
    section('AI Assistant');
    await check(browser, base, 'AI Assistant', {}, async (v) => {
      await tab(v.page, 'AI Assistant');
      ok((await mainText(v.page)).includes('AI Assistant'), 'the tab renders its key setup');
      ok(!v.requests.some((u) => u.includes('anthropic.com')), 'and makes no request without a key');
    });

    // ── 7b. Saved plans are not lost ─────────────────────────────────────────
    section('Saved plans');
    const KEY = 'retirement_planner_data';
    const stored = (p) => p.evaluate((k) => localStorage.getItem(k), KEY);
    const incomeOf = async (p) => JSON.parse(await stored(p)).personalInfo;
    const dialog = (p, name) => p.waitForSelector(`[role=dialog][aria-label="${name}"]`, { timeout: 8000 }).then(() => true, () => false);
    // Replace the saved plan from a page that is not the app, then open the app.
    const openWith = async (v, change, arg) => {
      await v.page.waitForTimeout(900);
      const raw = await stored(v.page);
      await v.page.goto(`${base}/app.css`);
      const next = change(raw, arg);
      await v.page.evaluate(([k, t]) => localStorage.setItem(k, t), [KEY, next]);
      await v.page.goto(`${base}/index.html`);
      return next;
    };
    const edited = (raw, f) => { const d = JSON.parse(raw); f(d); return JSON.stringify(d); };
    await check(browser, base, 'A new year', {}, async (v) => {
      await openWith(v, (raw) => edited(raw, (d) => {
        const y = new Date().getFullYear();
        Object.assign(d.personalInfo, { filingStatus: 'married_joint', myAge: 50, myBirthYear: y - 51, spouseAge: 48, spouseBirthYear: y - 49 });
      }));
      ok(await dialog(v.page, 'Update your ages'), 'an age from last year is asked about');
      await v.page.click('button:text-is("Update ages")');
      await v.page.waitForTimeout(900);
      const pi = await incomeOf(v.page);
      ok(pi.myAge === 51 && pi.spouseAge === 49, 'and updated for both', `${pi.myAge}, ${pi.spouseAge}`);
    });
    for (const [what, change] of [
      ['a newer version', (raw) => edited(raw, (d) => { d.schemaVersion = 99; })],
      ['a damaged save', (raw) => raw.slice(0, 400)],
    ]) {
      await check(browser, base, what, {}, async (v) => {
        const text = await openWith(v, change);
        ok(await dialog(v.page, 'Your saved plan could not be opened'), `${what}: the page says so`);
        await v.page.waitForTimeout(1200);
        ok(await stored(v.page) === text, `${what}: and leaves it untouched`);
        await v.page.click('button:text-is("Start a new plan")');
        await v.page.waitForTimeout(900);
        const kept = await v.page.evaluate((t) => JSON.parse(localStorage.getItem('retirement_planner_snapshots')).some((s) => s.body === t), text);
        ok(kept && await stored(v.page) !== text, `${what}: starting over keeps a copy in the history`);
      }).catch((e) => ok(false, what, e.message.split('\n')[0]));
    }
    await check(browser, base, 'Leaving straight after an edit', {}, async (v) => {
      await tab(v.page, 'Personal Info');
      await v.page.waitForTimeout(1200);
      await v.page.selectOption('select[aria-label="Withdrawal strategy"]', 'vpw');
      await v.page.goto(`${base}/app.css`);
      ok((await incomeOf(v.page)).withdrawalStrategy === 'vpw', 'the edit is saved');
    });
    await check(browser, base, 'Two tabs', {}, async (v) => {
      const strategyIn = async (p, id) => {
        await p.click('aside >> text=Personal Info');
        await p.selectOption('select[aria-label="Withdrawal strategy"]', id);
        await p.waitForTimeout(1300);
      };
      await v.page.waitForTimeout(900);
      const other = await v.page.context().newPage();
      await other.goto(`${base}/index.html`);
      await other.waitForSelector('main');
      await other.waitForTimeout(1200);
      ok(!(await v.page.$('[role=dialog][aria-label="Plan changed in another tab"]')), 'opening a second tab changes nothing in the first');
      await strategyIn(other, 'percent');
      ok(await dialog(v.page, 'Plan changed in another tab'), 'an edit in one is announced in the other');
      ok((await incomeOf(v.page)).withdrawalStrategy === 'percent', 'and not overwritten');
      await v.page.click('button:text-is("Load the latest")');
      await v.page.waitForSelector('main');
      await strategyIn(v.page, 'vpw');
      ok(await dialog(other, 'Plan changed in another tab'), 'and the same the other way round');
      await other.click('button:has-text("Keep this tab")');
      await other.waitForTimeout(500);
      const kept = await other.evaluate(() => JSON.parse(localStorage.getItem('retirement_planner_snapshots')).some((s) => s.reason === 'from your other tab' && s.body.includes('"withdrawalStrategy":"vpw"')));
      ok((await incomeOf(other)).withdrawalStrategy === 'percent' && kept, 'keeping this tab saves it, with the other in the history');
    });
    await check(browser, base, 'Phone: a new year', { page: 'mobile.html', viewport: { width: 390, height: 844 } }, async (v) => {
      await v.page.waitForTimeout(900);
      await v.page.evaluate(() => {
        const k = 'retirementWhatIf_mobile_v1';
        const y = new Date().getFullYear();
        window.__seed = JSON.stringify({ ...JSON.parse(localStorage.getItem(k)), currentAge: 58, ageYear: y - 1 });
        localStorage.setItem(k, window.__seed);
      });
      await v.page.reload();
      await v.page.click('text=Update to 59');
      // Left before the save timer fires.
      await v.page.goto(`${base}/app.css`);
      const m = await v.page.evaluate(() => JSON.parse(localStorage.getItem('retirementWhatIf_mobile_v1')));
      ok(m.currentAge === 59, 'the phone asks too, and saves on the way out', String(m.currentAge));
    });

    // ── 8. The phone page ────────────────────────────────────────────────────
    section('mobile.html');
    await check(browser, base, 'mobile.html', { page: 'mobile.html', viewport: { width: 390, height: 844 } }, async (v) => {
      await v.page.waitForTimeout(1500);
      const len = (await v.page.evaluate(() => document.body.innerText)).length;
      ok(len > 200, 'the phone page renders', `${len} characters`);
      const wide = await v.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      ok(wide <= 1, 'with no sideways scroll at phone width', `${wide}px over`);
      // Every strategy runs on the phone; the five that set spending say so.
      const ids = await v.page.$$eval('select[aria-label="Withdrawal strategy"] option', (os) => os.map((o) => o.value));
      ok(ids.join(',') === 'target,guardrails,constant,percent,rmd,vanguard,vpw', 'the phone offers all seven strategies', ids.join(','));
      for (const id of ids) {
        await v.page.selectOption('select[aria-label="Withdrawal strategy"]', id);
        await v.page.waitForTimeout(250);
        const text = await v.page.evaluate(() => document.body.innerText);
        const leads = ['constant', 'percent', 'rmd', 'vanguard', 'vpw'].includes(id);
        ok(leads ? /First-year spending/i.test(text) && /Not used while/.test(text) : /Sustainable spending/i.test(text),
          `phone, ${id}: the spending card ${leads ? 'shows the strategy’s first year' : 'is the 4% capacity'}`);
      }
      // Every input re-runs the plan. Switching to % of salary and moving its
      // slider once left the results on the old projection.
      const atRetirement = () => v.page.evaluate(() => {
        const card = [...document.querySelectorAll('section div')].find((d) => /^Portfolio at retirement/i.test(d.innerText.trim()));
        return card ? card.innerText : '';
      });
      const fixed = await atRetirement();
      await v.page.click('button:text-is("% of salary")');
      await v.page.waitForTimeout(250);
      const percent = await atRetirement();
      ok(percent !== fixed && percent !== '', 'phone: switching to % of salary re-runs the plan', `${fixed.split('\n')[1]} → ${percent.split('\n')[1]}`);
      await v.page.locator('input[type="range"]').nth(3).fill('20');
      await v.page.waitForTimeout(250);
      const raised = await atRetirement();
      ok(raised !== percent, 'phone: so does moving the contribution percent', `${percent.split('\n')[1]} → ${raised.split('\n')[1]}`);
      // A reload keeps the choice: it is saved with the other inputs.
      await v.page.selectOption('select[aria-label="Withdrawal strategy"]', 'vpw');
      await v.page.waitForTimeout(1200);
      await v.page.reload();
      await v.page.waitForTimeout(1200);
      ok(await v.page.$eval('select[aria-label="Withdrawal strategy"]', (el) => el.value) === 'vpw', 'phone: the strategy is remembered');
    });

    section('Current Year: tax forms, and a year already filed');
    await check(browser, base, 'Tax forms', {}, async (v) => {
      const { W2, pdf } = require('./paystub-fixture.cjs');
      await v.page.clock.setFixedTime(new Date('2026-12-23T12:00:00'));
      await v.page.reload(); await v.page.waitForSelector('main');
      await tab(v.page, 'currentyear');
      await v.page.click('button:text-is("Add 2025")');
      await v.page.waitForSelector('text=Current Year (2025)');
      ok(await v.page.locator('text=What to do about it').count() === 0, 'a finished year offers no December decisions');
      const upload = (files) => v.page.setInputFiles('input[aria-label="Upload tax forms"]', files.map(([name, buffer]) => ({ name, mimeType: 'application/pdf', buffer })));
      await upload([['w2.pdf', pdf(W2)], ['scan.pdf', pdf([['Holiday newsletter', 40, 40]])]]);
      const card = v.page.locator('[aria-label="Check your tax form"]');
      await card.waitFor();
      ok(/match the wages/.test(await card.innerText()), 'a W-2 is read and its own taxes agree');
      ok(/Nothing could be read from scan\.pdf/.test(await mainText(v.page)), 'and a file that could not be read is named');
      await card.locator('button:text-is("Use this form")').click();
      await v.page.waitForTimeout(400);
      const text = await mainText(v.page);
      ok(/W-2 · Example Widgets LLC/.test(text), 'the form is listed');
      ok(/1z\s+Wages, salaries, tips\s+\$120,000/.test(text) && /11a\s+Adjusted gross income\s+\$120,000/.test(text), 'and lands on the 2025 line numbers');
      ok(/Standard deduction \(standard\)\s+\$31,500|\$31,500/.test(text), 'with the 2025 standard deduction');
      const saved = await v.page.evaluate(() => JSON.stringify(localStorage));
      ok(!/Sample Road|Anytown/.test(saved), 'the address on the form is not kept');
      await v.page.locator('button:text-is("Compare")').click();
      const filed = v.page.locator('[aria-label="Filed return comparison"]');
      await filed.locator('input[aria-label="Filed line 1z"]').fill('121000');
      await filed.locator('input[aria-label="Filed line 1z"]').blur();
      await v.page.waitForTimeout(300);
      ok(/Start with line 1z/.test(await filed.innerText()), 'the comparison points to the first line that differs', (await filed.innerText()).slice(0, 200));
      await filed.locator('input[aria-label="Filed line 1z"]').fill('120000');
      await filed.locator('input[aria-label="Filed line 1z"]').blur();
      await v.page.waitForTimeout(300);
      ok(/you entered matches/.test(await filed.innerText()), 'and says when they agree');
      await v.page.locator('select[aria-label="Add a form"]').selectOption('1099int');
      await v.page.waitForTimeout(200);
      ok(/These add to the amounts/.test(await mainText(v.page)), 'a form can be typed in by hand');
      await v.page.click('button:text-is("2026")');
      await v.page.waitForSelector('text=Current Year (2026)');
      ok(!/Example Widgets/.test(await mainText(v.page)), 'and 2026 keeps its own forms');
    });

    section('Current Year: a paystub from a PDF, and the next year');
    await check(browser, base, 'Paystub upload', {}, async (v) => {
      const { STUB, pdf } = require('./paystub-fixture.cjs');
      await v.page.clock.setFixedTime(new Date('2026-12-23T12:00:00'));
      await v.page.reload(); await v.page.waitForSelector('main');
      await tab(v.page, 'currentyear');
      ok(!v.requests.some((u) => /pdf/.test(u)), 'the PDF reader is not fetched until it is needed');
      const upload = (buffer, name = 'stub.pdf') =>
        v.page.setInputFiles('input[aria-label="Upload paystub"]', { name, mimeType: 'application/pdf', buffer });
      await upload(Buffer.from('not a pdf'));
      await v.page.waitForSelector('text=That file could not be read');
      ok(true, 'a file that is not a PDF is refused in words');
      await upload(pdf(STUB));
      const card = v.page.locator('[aria-label="Check your paystub"]');
      await card.waitFor();
      const seen = await card.innerText();
      ok(/match the Medicare tax/.test(seen), 'the figures are read and checked', seen.slice(0, 200));
      ok(/17 of 26 paychecks done/.test(seen), 'and the checks counted from the pay date', seen);
      ok(await card.locator('input[aria-label="Pay date"]').inputValue() === '2026-08-14', 'the pay date is filled in');
      await card.locator('text=This is my last paycheck of the year').click();
      ok(/the year ends at \$68,680/.test(await card.innerText()), 'the last paycheck adds nothing more');
      await card.locator('text=This is my last paycheck of the year').click();
      await v.page.click('button:text-is("Use these figures")');
      await v.page.waitForTimeout(400);
      ok(/9 left/.test(await mainText(v.page)), 'the figures become the employer’s row');
      ok(!v.requests.some((u) => !u.startsWith(base) && !/^(blob|data):/.test(u)), 'nothing left the site',
        v.requests.filter((u) => !u.startsWith(base)).join(' '));

      await v.page.click('button:text-is("+ Add K-1")');
      const box1 = v.page.locator('div:has(> label:text-is("1 — Ordinary business income")) input');
      await box1.fill('50000'); await box1.blur();
      await v.page.waitForTimeout(300);
      ok(/No QBI deduction is being counted/.test(await mainText(v.page)), 'a K-1 with only box 1 says no QBI deduction is counted');
      await v.page.click('text=This business qualifies for the QBI deduction');
      await v.page.waitForTimeout(300);
      ok(/line 13b\): \$10,000/.test(await mainText(v.page)), 'and ticking the box counts it',
        await v.page.locator('[aria-label="QBI deduction"]').innerText());
      await box1.fill('900000'); await box1.blur();
      await v.page.waitForTimeout(300);
      ok(/depends on each business.s W-2 wages/.test(await mainText(v.page)), 'at high income it asks for W-2 wages');
      await box1.fill('50000'); await box1.blur();
      const federal = v.page.locator('[aria-label="federal estimated payments"] input');
      ok(await federal.count() === 4 && /due Jan 15, 2027/.test(await mainText(v.page)), 'estimated payments have a section, with due dates');
      await federal.nth(3).fill('2500'); await federal.nth(3).blur();
      const alState = v.page.locator('[aria-label="state estimated payments"] input');
      if (await alState.count()) { await alState.nth(3).fill('300'); await alState.nth(3).blur(); }
      await v.page.waitForTimeout(1200);
      const paid = await v.page.evaluate(() => JSON.parse(Object.values(localStorage).find((x) => x.includes('"currentYear"'))).currentYear.estimatedPayments);
      ok(paid.federal[3] === 2500 && paid.state[3] === 300, 'and both are saved without a button', JSON.stringify(paid));
      ok(/Federal estimated payments so far\s*\$2,500/.test(await mainText(v.page)), 'and counted');
      ok(/saves by itself/.test(await mainText(v.page)), 'the page says it saves itself');
      await v.page.locator('[aria-label="federal estimated payments"]').scrollIntoViewIfNeeded();
      await v.page.click('button:text-is("Start 2027")');
      await v.page.waitForTimeout(400);
      let text = await mainText(v.page);
      ok(/Current Year \(2027\)/.test(text) && /Estimated from your 2026 pay/.test(text), '2027 starts from 2026’s pay');
      await upload(pdf(STUB));
      await card.waitFor();
      ok(/This stub is from 2026/.test(await card.innerText())
        && await v.page.isDisabled('button:text-is("Use these figures")'), 'a 2026 stub is not taken for 2027');
      await v.page.click('[aria-label="Tax year"] >> button:text-is("2026")');
      await v.page.waitForTimeout(300);
      text = await mainText(v.page);
      ok(/Current Year \(2026\)/.test(text) && /9 left/.test(text), 'and 2026 is still there to finish');
      await v.page.waitForTimeout(1200);
      await v.page.reload(); await v.page.waitForSelector('main');
      const saved = await v.page.evaluate(() => Object.values(localStorage).find((x) => x.includes('"currentYear"')));
      ok(/"otherYears":\{"2027"/.test(saved) && !/%PDF/.test(saved), 'both years are saved, and the file is not');
    });
  } finally {
    await browser.close();
    server.close();
  }

  console.log(`\n${'─'.repeat(60)}`);
  const secs = Math.round((Date.now() - t0) / 1000);
  if (failures.length === 0) {
    console.log(`✓ ALL ${pass} BROWSER CHECKS PASSED (${secs}s)`);
    process.exit(0);
  }
  console.log(`✗ ${failures.length} FAILED, ${pass} passed (${secs}s)\n\nFailures:`);
  failures.forEach((f) => console.log(`  ✗ ${f}`));
  process.exit(1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
