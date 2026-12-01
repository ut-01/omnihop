// Automatic waiting, per-step wait keys, and the config that tunes them. Everything is
// served from an intercepted origin or a temp dir - nothing leaves the machine.
require('./helpers/file-policy').allowFileUrls();
const { security } = require('./helpers/file-policy');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

const { runFlow } = require('../src/interpret');
const { loadConfig } = require('../src/config');
const { validateFlow } = require('../src/flow-validate');
const { play } = require('../index');

const FAST = { security, minDelayMs: 0, maxDelayMs: 0, resolveWaitMs: 400, quietMs: 250 };
const ORIGIN = 'http://fixture.test';

let browser;
test.before(async () => { browser = await chromium.launch({ headless: true }); });
test.after(async () => { await browser?.close(); });

// Serves `html` at ORIGIN/, and ORIGIN/data after `dataDelayMs`.
async function run(html, steps, { options = {}, dataDelayMs = 0 } = {}) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.route(`${ORIGIN}/**`, async (route) => {
    if (route.request().url().includes('/data')) {
      await new Promise((resolve) => setTimeout(resolve, dataDelayMs));
      await route.fulfill({ status: 200, contentType: 'text/plain', body: 'done' }).catch(() => {});
      return;
    }
    await route.fulfill({ status: 200, contentType: 'text/html', body: `<!doctype html><meta charset="utf-8">${html}` });
  });
  const started = Date.now();
  try {
    const stats = await runFlow({ startUrl: `${ORIGIN}/`, steps }, { page, ...FAST, ...options });
    return { stats, elapsed: Date.now() - started };
  } finally {
    await context.close();
  }
}

const click = (selector, extra = {}) => ({
  kind: 'action', scope: 'page', selectors: [selector], action: { name: 'click' }, ...extra,
});
const assertText = (selector, value, extra = {}) => ({
  kind: 'assert', scope: 'page', selectors: [selector], check: { type: 'text-equals', value }, ...extra,
});
const listFlow = (keys = ['name'], foreachExtra = {}, extractExtra = {}) => [{
  kind: 'foreach',
  parentSelectors: ['ul'],
  itemSelectors: ['li'],
  ...foreachExtra,
  body: keys.map((key) => ({ kind: 'extract', key, relativeSelectors: [`.${key}`], ...extractExtra })),
}];
const column = (stats, key) => stats.records.map((r) => r[key]);
const warningsOf = (stats, type) => stats.warnings.filter((w) => w.type === type);

// --- after every action -------------------------------------------------------

const FETCH_PAGE = `<button id="go">go</button><p id="status">idle</p>
<script>document.getElementById('go').onclick = async () => {
  const r = await fetch('/data'); document.getElementById('status').textContent = await r.text();
};</script>`;

test('an action is followed by a wait for the fetch it started', async () => {
  const { stats } = await run(FETCH_PAGE, [click('#go'), assertText('#status', 'done')], { dataDelayMs: 1200 });
  assert.strictEqual(stats.actions, 2);
  assert.deepStrictEqual(stats.warnings, []);
});

test('a constantly polling, constantly changing page does not hang the run - it only warns', async () => {
  const html = `<button id="go">go</button><div id="feed"></div>
  <script>
    setInterval(() => fetch('/data'), 100);
    setInterval(() => {
      const feed = document.getElementById('feed');
      if (feed.children.length % 2) feed.lastChild.remove(); else feed.appendChild(document.createElement('i'));
    }, 60);
  </script>`;
  const { stats, elapsed } = await run(html, [click('#go'), click('#go')], {
    dataDelayMs: 300, options: { settleTimeoutMs: 800 },
  });
  assert.strictEqual(stats.actions, 2);
  assert.deepStrictEqual(stats.errors, []);
  assert.ok(elapsed < 6000, `took ${elapsed}ms`);
  const [warning] = warningsOf(stats, 'quiet-timeout');
  assert.ok(warning, JSON.stringify(stats.warnings));
  assert.strictEqual(warning.path, '0:');
  assert.match(warning.message, /800ms|\d+ms/);
  assert.match(warning.message, /timeouts\.quietMs|timeouts\.settleMs/);
});

test('a fast static page pays no material delay per action', async () => {
  const steps = Array.from({ length: 10 }, () => click('#go'));
  const { stats, elapsed } = await run('<button id="go">go</button>', steps, { options: { quietMs: 2000 } });
  assert.strictEqual(stats.actions, 10);
  assert.ok(elapsed < 5000, `10 no-op clicks took ${elapsed}ms with quietMs=2000`);
});

// --- before reading a list ----------------------------------------------------

test('a list is read only once its row count has stopped moving', async () => {
  const html = `<ul></ul><script>
    let n = 0;
    const add = () => { n += 1; document.querySelector('ul').insertAdjacentHTML('beforeend', '<li><span class="name">row ' + n + '</span></li>');
      if (n < 8) setTimeout(add, 100); };
    add();
  </script>`;
  const { stats } = await run(html, listFlow(), { options: { quietMs: 400 } });
  assert.strictEqual(stats.records.length, 8);
});

test('a list is not read while it only holds a loading placeholder', async () => {
  const html = `<ul><li><span class="name">Loading...</span></li></ul><script>
    setTimeout(() => { document.querySelector('ul').innerHTML =
      ['a', 'b', 'c'].map((v) => '<li><span class="name">' + v + '</span></li>').join(''); }, 1200);
  </script>`;
  const { stats } = await run(html, listFlow());
  assert.deepStrictEqual(column(stats, 'name'), ['a', 'b', 'c']);
});

// --- before reading a field ---------------------------------------------------

test('a field that fills in shortly after its row appears is waited for', async () => {
  const html = `<ul><li><span class="name">a</span><span class="price"></span></li>
    <li><span class="name">b</span><span class="price"></span></li></ul><script>
    setTimeout(() => document.querySelectorAll('.price').forEach((el, i) => { el.textContent = 'p' + i; }), 900);
  </script>`;
  const { stats } = await run(html, listFlow(['name', 'price']));
  assert.deepStrictEqual(column(stats, 'price'), ['p0', 'p1']);
});

test('legitimately empty and missing fields do not each cost a full timeout', async () => {
  const rows = Array.from({ length: 30 }, (_, i) => `<li><span class="name">n${i}</span><span class="note"></span></li>`).join('');
  const { stats, elapsed } = await run(`<ul>${rows}</ul>`, listFlow(['name', 'note', 'absent']), {
    options: { resolveWaitMs: 1000 },
  });
  assert.strictEqual(stats.records.length, 30);
  assert.deepStrictEqual([...new Set(column(stats, 'note'))], ['']);
  assert.deepStrictEqual([...new Set(column(stats, 'absent'))], [null]);
  // Once per list in full, then a small shared budget: nowhere near 30 rows x 1s+.
  assert.ok(elapsed < 10000, `30 rows took ${elapsed}ms`);
});

// --- per-step timeoutMs -------------------------------------------------------

const LATE_BUTTON = `<p id="status">idle</p><script>setTimeout(() => {
  document.body.insertAdjacentHTML('beforeend', '<button id="late">late</button>');
}, 1500);</script>`;

test('timeoutMs extends the wait for an action target', async () => {
  const { stats } = await run(LATE_BUTTON, [click('#late', { timeoutMs: 5000 })]);
  assert.strictEqual(stats.actions, 1);
});

// A failed top-level step ends the run and is reported as its one error.
async function onlyError(...args) {
  const { stats } = await run(...args);
  assert.strictEqual(stats.errors.length, 1, JSON.stringify(stats.errors));
  return stats.errors[0];
}

test('a target timeout names the step, the time waited and the setting to change', async () => {
  const error = await onlyError(LATE_BUTTON, [click('#never', { timeoutMs: 600 })]);
  assert.strictEqual(error.type, 'SELECTOR_UNRESOLVED');
  assert.strictEqual(error.path, '0:');
  assert.match(error.message, /600ms/);
  assert.match(error.message, /timeoutMs/);
  assert.match(error.message, /timeouts\.resolveWaitMs/);
});

test('timeoutMs bounds how long an action waits for its target to become actionable', async () => {
  const started = Date.now();
  const error = await onlyError('<button id="off" disabled>off</button>', [click('#off', { timeoutMs: 600 })]);
  assert.match(error.message, /600ms.*timeoutMs/);
  assert.ok(Date.now() - started < 10000);
});

test('timeoutMs applies to assert, foreach and extract targets', async () => {
  const html = `<div id="root"></div><script>setTimeout(() => {
    document.getElementById('root').innerHTML = '<b id="n">1</b><ul><li><span class="name">a</span></li></ul>';
  }, 1200);</script>`;
  const asserted = await run(html, [{
    kind: 'assert', scope: 'page', selectors: ['#n'], check: { type: 'count', op: 'eq', count: 1 }, timeoutMs: 5000,
  }]);
  assert.strictEqual(asserted.stats.actions, 1);

  const listed = await run(html, listFlow(['name'], { timeoutMs: 5000 }));
  assert.deepStrictEqual(column(listed.stats, 'name'), ['a']);

  const lateField = `<ul><li>row</li></ul><script>setTimeout(() => {
    document.querySelector('li').innerHTML = '<span class="name">late</span>';
  }, 3000);</script>`;
  const extracted = await run(lateField, listFlow(['name'], {}, { timeoutMs: 6000 }));
  assert.deepStrictEqual(column(extracted.stats, 'name'), ['late']);
});

// --- waitFor ------------------------------------------------------------------

const REVEAL = `<button id="go">go</button><p id="spin">working</p><p id="value">before</p>
<script>document.getElementById('go').onclick = () => setTimeout(() => {
  document.getElementById('spin').style.display = 'none';
  document.getElementById('value').textContent = 'after';
  document.body.insertAdjacentHTML('beforeend', '<p id="result">ready</p>');
}, 900);</script>`;

for (const [state, selector] of [['visible', '#result'], ['hidden', '#spin'], ['changed', '#value']]) {
  test(`waitFor "${state}" holds the run until it happens`, async () => {
    const { stats } = await run(REVEAL, [
      click('#go', { waitFor: { selector, state, timeoutMs: 5000 } }),
      assertText('#value', 'after'),
    ]);
    assert.strictEqual(stats.actions, 2);
  });
}

test('waitFor "changed" sees a change that happens synchronously with the action', async () => {
  const html = `<button id="go">go</button><p id="value">before</p>
  <script>document.getElementById('go').onclick = () => { document.getElementById('value').textContent = 'after'; };</script>`;
  const { stats } = await run(html, [click('#go', { waitFor: { selector: '#value', state: 'changed', timeoutMs: 2000 } })]);
  assert.strictEqual(stats.actions, 1);
});

test('a waitFor timeout fails the step and says what to change', async () => {
  const error = await onlyError(REVEAL, [click('#go', { waitFor: { selector: '#never', state: 'visible', timeoutMs: 500 } })]);
  assert.strictEqual(error.type, 'WAIT_TIMEOUT');
  assert.strictEqual(error.path, '0:');
  assert.match(error.message, /#never/);
  assert.match(error.message, /500ms/);
  assert.match(error.message, /waitFor\.timeoutMs/);
});

test('a waitFor timeout inside a loop is recorded as a step error', async () => {
  const { stats } = await run(REVEAL, [{
    kind: 'repeat',
    times: 1,
    body: [click('#go', { waitFor: { selector: '#value', state: 'hidden', timeoutMs: 300 } })],
  }]);
  assert.strictEqual(stats.errors.length, 1, JSON.stringify(stats.errors));
  assert.strictEqual(stats.errors[0].type, 'WAIT_TIMEOUT');
});

test('pauseMs adds a fixed pause after the step', async () => {
  const { elapsed } = await run('<button id="go">go</button>', [click('#go', { pauseMs: 1500 })]);
  assert.ok(elapsed >= 1500, `took ${elapsed}ms`);
});

// --- validation ---------------------------------------------------------------

const validate = (step) => validateFlow({ startUrl: ORIGIN, steps: [step] }).errors;

test('validate accepts well-formed wait keys', () => {
  assert.deepStrictEqual(validate(click('#a', {
    timeoutMs: 1, pauseMs: 0, waitFor: { selector: '#b', state: 'changed', timeoutMs: 100 },
  })), []);
});

test('validate rejects unknown states and negative or non-numeric values', () => {
  const bad = [
    { waitFor: { selector: '#b', state: 'gone' } },
    { waitFor: { selector: '#b' } },
    { waitFor: { state: 'visible' } },
    { waitFor: 'visible' },
    { waitFor: { selector: '#b', state: 'visible', timeoutMs: -1 } },
    { waitFor: { selector: '#b', state: 'visible', timeoutMs: '100' } },
    { timeoutMs: -5 },
    { timeoutMs: 'soon' },
    { pauseMs: -1 },
    { pauseMs: null },
  ];
  for (const extra of bad) {
    assert.strictEqual(validate(click('#a', extra)).length, 1, `expected one error for ${JSON.stringify(extra)}`);
  }
});

test('an unknown waitFor state fails at replay rather than passing silently', async () => {
  await assert.rejects(
    run('<button id="go">go</button>', [click('#go', { waitFor: { selector: '#go', state: 'gone' } })]),
    /unknown waitFor state/,
  );
});

// --- config -------------------------------------------------------------------

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'omnihop-waiting-'));
const load = (options) => loadConfig({ cwd: tmp(), searchUp: false, env: {}, ...options });

test('timeouts.quietMs and delays.* have defaults and layer like any other key', () => {
  const defaults = load({});
  assert.strictEqual(defaults.timeouts.quietMs, 500);
  assert.deepStrictEqual(defaults.delays, { minMs: 500, maxMs: 1500 });

  const fromEnv = load({ env: { REPLAYRIGHT_TIMEOUTS_QUIET_MS: '50', REPLAYRIGHT_DELAYS_MIN_MS: '10' } });
  assert.strictEqual(fromEnv.timeouts.quietMs, 50);
  assert.strictEqual(fromEnv.delays.minMs, 10);

  const fromFlow = load({ flow: { config: { delays: { minMs: 1, maxMs: 2 }, timeouts: { quietMs: 3 } } } });
  assert.deepStrictEqual(fromFlow.delays, { minMs: 1, maxMs: 2 });
  assert.strictEqual(fromFlow.timeouts.quietMs, 3);

  assert.throws(() => load({ cliOverrides: { delays: { minMs: 100, maxMs: 50 } } }), /delays\.minMs.*delays\.maxMs/);
});

// A navigate action pays the politeness delay, so a large flow.config delay is
// measurable through the real entry points.
function slowDelaySite() {
  const sitesDir = tmp();
  const dir = path.join(sitesDir, '_test_delays');
  fs.mkdirSync(dir, { recursive: true });
  const url = (n) => pathToFileURL(path.join(__dirname, 'fixtures', 'paged', `page${n}.html`)).href;
  fs.writeFileSync(path.join(dir, 'flow.json'), JSON.stringify({
    siteId: '_test_delays',
    startUrl: url(1),
    verified: true,
    config: { delays: { minMs: 5000, maxMs: 5000 } },
    steps: [{ kind: 'action', action: { name: 'navigate', url: url(2) } }],
  }));
  return sitesDir;
}

test('index.js play() passes the configured delays to the run', async () => {
  const sitesDir = slowDelaySite();
  const started = Date.now();
  const result = await play({ siteId: '_test_delays', sitesDir, headless: true });
  assert.strictEqual(result.stats.actions, 1);
  assert.ok(Date.now() - started >= 5000);
});

test('cli.js play passes the configured delays to the run', () => {
  const sitesDir = slowDelaySite();
  const started = Date.now();
  const result = spawnSync(process.execPath, [
    path.join(__dirname, '..', 'src', 'cli.js'), 'play', '--id=_test_delays', `--sites-dir=${sitesDir}`,
  ], { cwd: sitesDir, encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.ok(Date.now() - started >= 5000);
});
