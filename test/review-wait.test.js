// Regressions from the review of automatic waiting and row-identity page turns.
// Local fixtures only (an intercepted origin, or a temp site directory).
const { security, allowFileUrls } = require('./helpers/file-policy');
allowFileUrls();
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { chromium } = require('playwright');

const { runFlow } = require('../src/interpret');
const { validateFlow } = require('../src/flow-validate');
const { loadConfig } = require('../src/config');
const { EXIT_CODE } = require('../src/constants');
const { makeListSite, goodRows } = require('./helpers/list-site');
const { sitesDir } = require('./helpers/temp-sites');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const ORIGIN = 'http://fixture.test';
const FAST = { security, minDelayMs: 0, maxDelayMs: 0, resolveWaitMs: 500, quietMs: 300, settleTimeoutMs: 3000 };

let browser;
test.before(async () => { browser = await chromium.launch({ headless: true }); });
test.after(async () => { await browser?.close(); });

// `pages` maps a path to html; /api?d=<ms> answers after that delay.
async function run(pages, steps, options = {}) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await context.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    const delay = Number(url.searchParams.get('d') || 0);
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const html = typeof pages === 'string' ? pages : (pages[url.pathname] ?? 'ok');
    await route.fulfill({ status: 200, contentType: 'text/html', body: `<!doctype html><meta charset="utf-8">${html}` })
      .catch(() => {});
  });
  const started = Date.now();
  try {
    const stats = await runFlow({ startUrl: `${ORIGIN}/`, steps }, { page, ...FAST, ...options });
    return { stats, elapsed: Date.now() - started };
  } finally {
    await context.close();
  }
}

const ex = (key, extra = {}) => ({ kind: 'extract', key, relativeSelectors: [`.${key}`], ...extra });
const each = (body, extra = {}) => ({ kind: 'foreach', parentSelectors: ['#list'], itemSelectors: ['li'], body, ...extra });
const click = (selector, extra = {}) => ({ kind: 'action', scope: 'page', selectors: [selector], action: { name: 'click' }, ...extra });
const itemClick = (selector, extra = {}) => ({ kind: 'action', scope: 'item', relativeSelectors: [selector], action: { name: 'click' }, ...extra });
const paged = (inner, extra = {}) => ({ kind: 'repeat', times: 10, untilGone: '#next', body: [inner, click('#next')], ...extra });
const column = (stats, key) => stats.records.map((r) => r[key]);
const types = (list) => list.map((e) => e.type);
const range = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));

// A client-side list. `row(p, i)` returns the inner HTML of row i on page p; `turn` is the
// body of the Next handler (default: replace the rows after `delay`, disable at the end).
function spa({ row, size = 4, pages = 3, delay = 100, extra = '', turn }) {
  return `<ul id="list"></ul><button id="next">Next</button><div id="ads"></div><script>
    const list = document.getElementById('list'), next = document.getElementById('next');
    const row = ${row};
    let page = 0;
    const rows = (p, from = 0, to = ${size}) => { for (let i = from; i < to; i += 1) list.insertAdjacentHTML('beforeend', '<li>' + row(p, i) + '</li>'); };
    rows(0);
    next.onclick = () => { ${turn ?? `if (page >= ${pages - 1}) return; const p = ++page;
      setTimeout(() => { list.innerHTML = ''; rows(p); if (p === ${pages - 1}) next.disabled = true; }, ${delay});`} };
    ${extra}
  </script>`;
}

const NAME_ROW = "(p, i) => '<span class=name>n' + p + '-' + i + '</span><span class=price>' + (100 + p * 10 + i) + '</span>'";
const NAMES = (pages, size = 4) => range(pages, (p) => range(size, (i) => `n${p}-${i}`)).flat();

// --- 2/3/4: row identity ------------------------------------------------------

test('titles that repeat on every page are told apart by the other fields', async () => {
  const html = spa({ row: "(p, i) => '<span class=name>Variant ' + i + '</span><span class=sku>sku-' + p + '-' + i + '</span>'" });
  const { stats } = await run(html, [paged(each([ex('name'), ex('sku')]))]);
  assert.strictEqual(stats.records.length, 12);
  assert.deepStrictEqual(stats.errors, []);
});

test('when no extracted field tells rows apart, the whole row text does', async () => {
  const html = spa({ row: "(p, i) => '<span class=name>' + (i % 2 ? 'Open' : 'Closed') + '</span> <b>sku-' + p + '-' + i + '</b>'" });
  const { stats } = await run(html, [paged(each([ex('name')]))]);
  assert.strictEqual(stats.records.length, 12);
  assert.deepStrictEqual(stats.errors, []);
});

test('a ticking price extracted FIRST neither duplicates nor drops pages', async () => {
  for (const tick of [120, 450]) {
    const html = spa({
      row: NAME_ROW,
      delay: 900,
      extra: `let t = 0; setInterval(() => { t += 1; document.querySelectorAll('.price').forEach((el, i) => { el.textContent = t * 100 + i; }); }, ${tick});`,
    });
    const { stats } = await run(html, [paged(each([ex('price'), ex('name')]))]);
    assert.deepStrictEqual(column(stats, 'name'), NAMES(3), `tick ${tick}`);
    assert.deepStrictEqual(stats.errors, []);
  }
});

test('values that never hold still are not a page turn', async () => {
  const html = spa({
    row: "(p, i) => '<span class=price>' + i + '00</span>'",
    turn: '',
    extra: "let t = 0; setInterval(() => { t += 1; document.querySelectorAll('.price').forEach((el, i) => { el.textContent = t * 100 + i; }); }, 40);",
  });
  const { stats } = await run(html, [paged(each([ex('price')]))], { settleTimeoutMs: 1500 });
  assert.strictEqual(stats.records.length, 4);
  assert.deepStrictEqual(types(stats.errors), ['page-turn-failed']);
});

const loadMore = (onClick) => spa({
  row: NAME_ROW,
  turn: `if (page >= 2) return; const p = ++page; ${onClick} rows(p); if (p === 2) next.disabled = true;`,
});

test('"Load More" resumes by rows already seen even when an earlier row changed', async () => {
  const html = loadMore("list.children[2].querySelector('.name').textContent = 'n0-2 (viewed)';");
  const { stats } = await run(html, [paged(each([ex('name')]))]);
  assert.deepStrictEqual(column(stats, 'name'), NAMES(3));
  assert.ok(types(stats.warnings).includes('list-changed'), JSON.stringify(stats.warnings));
});

test('"Load More" is not confused by relative ages rewritten on every row', async () => {
  const html = loadMore("list.querySelectorAll('.name').forEach((el) => { el.textContent = el.textContent.split(' · ')[0] + ' · ' + p + 'm ago'; });");
  const { stats } = await run(html, [paged(each([ex('name')]))]);
  assert.deepStrictEqual(column(stats, 'name').map((n) => n.split(' · ')[0]), NAMES(3));
});

test('"Load More" reads a row prepended above the ones already seen', async () => {
  const html = loadMore("list.insertAdjacentHTML('afterbegin', '<li><span class=name>fresh-' + p + '</span></li>');");
  const { stats } = await run(html, [paged(each([ex('name')]))]);
  assert.deepStrictEqual([...column(stats, 'name')].sort(), [...NAMES(3), 'fresh-1', 'fresh-2'].sort());
});

test('a grown list in which nothing is recognised restarts with a warning', async () => {
  const html = loadMore("list.querySelectorAll('.name').forEach((el) => { el.textContent = 'renamed-' + p + el.textContent; });");
  const { stats } = await run(html, [paged(each([ex('name')]))]);
  assert.ok(types(stats.warnings).includes('list-restart'), JSON.stringify(stats.warnings));
});

// --- 5/8: stalls and truncation -----------------------------------------------

const INERT_LAST = spa({
  row: NAME_ROW,
  turn: 'if (page >= 1) return; const p = ++page; list.innerHTML = ""; rows(p);',
});

test('an enabled control with no turn is an error by default, even after earlier turns', async () => {
  const { stats } = await run(INERT_LAST, [paged(each([ex('name')]))], { settleTimeoutMs: 900 });
  assert.deepStrictEqual(column(stats, 'name'), NAMES(2));
  assert.deepStrictEqual(types(stats.errors), ['page-turn-failed']);
  assert.match(stats.errors[0].message, /allowNoopAdvance/);
});

test('allowNoopAdvance accepts an inert final "Next" with a warning', async () => {
  const { stats } = await run(INERT_LAST, [paged(each([ex('name')]), { allowNoopAdvance: true })], { settleTimeoutMs: 900 });
  assert.deepStrictEqual(column(stats, 'name'), NAMES(2));
  assert.deepStrictEqual(stats.errors, []);
  assert.ok(types(stats.warnings).includes('advance-no-op'));
});

test('the times limit on an inert final page is not reported as truncated', async () => {
  const { stats } = await run(INERT_LAST, [paged(each([ex('name')]), { times: 2, allowNoopAdvance: true })], { settleTimeoutMs: 900 });
  assert.deepStrictEqual(stats.errors, []);
  assert.ok(!types(stats.warnings).includes('truncated'), JSON.stringify(stats.warnings));
});

// --- 6: later rows ------------------------------------------------------------

for (const mode of ['missing', 'blank']) {
  test(`later rows still get a short wait for a ${mode} field`, async () => {
    const slot = mode === 'blank' ? '<span class=extra></span>' : '';
    const html = spa({
      size: 6,
      row: `(p, i) => '<span class=name>n' + i + '</span>${slot}<button class=more>more</button>'`,
      extra: `list.querySelectorAll('li').forEach((li, i) => { li.querySelector('.more').onclick = () => setTimeout(() => {
        if (i === 0) return;
        let el = li.querySelector('.extra');
        if (!el) { el = document.createElement('span'); el.className = 'extra'; li.append(el); }
        el.textContent = 'X' + i;
      }, 300); });`,
    });
    const { stats } = await run(html, [each([ex('name'), itemClick('.more'), ex('extra')])]);
    assert.deepStrictEqual(column(stats, 'extra').slice(1), ['X1', 'X2', 'X3', 'X4', 'X5']);
  });
}

// --- 7: performance -----------------------------------------------------------

// Waiting the quiet window (500ms) on each of 60 rows would take over 30s; anything under
// half that shows it is not happening, and leaves room for a busy machine.
const PER_ROW_WAIT_LIMIT_MS = 10000;

const EXPANDING = (extra = '') => spa({
  size: 60,
  row: "(p, i) => '<span class=name>n' + i + '</span><button class=more>more</button>'",
  extra: `list.querySelectorAll('li').forEach((li) => { li.querySelector('.more').onclick = () => li.insertAdjacentHTML('beforeend', '<em>details</em>'); }); ${extra}`,
});

test('item clicks that only change the DOM cost milliseconds each', async () => {
  const { stats, elapsed } = await run(EXPANDING(), [each([itemClick('.more'), ex('name')])], { quietMs: 500 });
  assert.strictEqual(stats.records.length, 60);
  assert.ok(elapsed < PER_ROW_WAIT_LIMIT_MS, `60 rows took ${elapsed}ms`);
});

test('churn elsewhere on the page does not slow item actions', async () => {
  const churn = "setInterval(() => { document.getElementById('ads').innerHTML = '<i></i>'.repeat(1 + (Date.now() % 9)); }, 50);";
  const { stats, elapsed } = await run(EXPANDING(churn), [each([itemClick('.more'), ex('name')])], { quietMs: 500 });
  assert.deepStrictEqual(stats.warnings, []);
  assert.ok(elapsed < PER_ROW_WAIT_LIMIT_MS, `60 rows took ${elapsed}ms`);
});

test('after one noisy timeout, later iterations of the step barely wait', async () => {
  const poll = "setInterval(() => fetch('/api?d=50'), 100);";
  const { stats, elapsed } = await run(EXPANDING(poll), [each([itemClick('.more'), ex('name')])], {
    quietMs: 500, settleTimeoutMs: 1500,
  });
  assert.strictEqual(stats.records.length, 60);
  assert.ok(elapsed < 15000, `60 rows took ${elapsed}ms`);
});

test('a page turn is not followed by a second full quiet window', async () => {
  const html = spa({ row: NAME_ROW, pages: 5, delay: 0 });
  const { stats, elapsed } = await run(html, [paged(each([ex('name')]))], { quietMs: 500 });
  assert.deepStrictEqual(column(stats, 'name'), NAMES(5));
  assert.ok(elapsed < 2500, `5 instant pages took ${elapsed}ms`);
});

// --- 9: expectedCount ---------------------------------------------------------

test('a list shorter than expectedCount is given longer to fill', async () => {
  const html = `<ul id="list"></ul><script>let n = 0;
    const add = () => { for (let i = 0; i < 4; i += 1) { n += 1; list.insertAdjacentHTML('beforeend', '<li><span class=name>r' + n + '</span></li>'); }
      if (n < 12) setTimeout(add, 700); }; add();</script>`;
  const { stats } = await run(html, [each([ex('name')], { expectedCount: 12 })], { settleTimeoutMs: 8000 });
  assert.strictEqual(stats.records.length, 12);
});

test('a next page shorter than the last one is given longer to stream in, without expectedCount', async () => {
  const html = spa({
    row: NAME_ROW,
    size: 12,
    turn: `if (page >= 2) return; const p = ++page; list.innerHTML = ''; let n = 0;
      const add = () => { rows(p, n, n + 4); n += 4; if (n < 12) setTimeout(add, 500); else if (p === 2) next.disabled = true; }; add();`,
  });
  const { stats } = await run(html, [paged(each([ex('name')]))]);
  assert.deepStrictEqual(column(stats, 'name'), NAMES(3, 12));
  assert.deepStrictEqual(stats.errors, []);
});

// --- 10: top-level step errors ------------------------------------------------

test('a failing top-level step is reported in the stats and stops the run', async () => {
  const { stats } = await run('<button id="go">go</button>', [click('#gone'), click('#go')]);
  assert.deepStrictEqual(types(stats.errors), ['SELECTOR_UNRESOLVED']);
  assert.strictEqual(stats.errors[0].path, '0:');
  assert.ok(stats.aborted);
  assert.strictEqual(stats.actions, 0);
});

// --- 11: messages -------------------------------------------------------------

test('a message names its step exactly once', async () => {
  const { stats } = await run('<button id="go">go</button>', [{
    kind: 'repeat', times: 1, body: [click('#go', { waitFor: { selector: '#never', state: 'visible', timeoutMs: 300 } })],
  }]);
  const [error] = stats.errors;
  assert.strictEqual(error.path, '0:repeat[0]/0:');
  assert.doesNotMatch(error.message, /repeat\[0\]/);
});

test('navigate and detail-tab timeouts name the step and the setting', async () => {
  const pages = { '/': '<a id="job" href="/slow?d=3000">job</a><ul id="list"><li><a href="/slow?d=3000">j</a></li></ul>' };
  const navigated = await run(pages, [{
    kind: 'action', timeoutMs: 300, action: { name: 'navigate', url: `${ORIGIN}/slow?d=3000` },
  }]);
  const detail = await run(pages, [each([{ ...itemClick('a'), opensDetail: true, timeoutMs: 300 }])]);
  for (const [{ stats }, what, stepPath] of [[navigated, 'navigate', '0:'], [detail, 'detail', '0:foreach[0]/0:']]) {
    const [error] = stats.errors;
    assert.ok(error, `${what}: expected an error, got ${JSON.stringify(stats)}`);
    assert.strictEqual(error.path, stepPath);
    assert.match(error.message, new RegExp(what));
    assert.match(error.message, /300ms.*timeoutMs/);
  }
});

const validate = (step) => validateFlow({ startUrl: ORIGIN, steps: [step] }).errors;

test('validate rejects unknown and misspelt keys, suggesting the right one', () => {
  for (const [extra, expected] of [
    [{ timeoutMS: 5 }, /"timeoutMS".*"timeoutMs"/],
    [{ waitfor: {} }, /"waitfor".*"waitFor"/],
    [{ pausems: 5 }, /"pausems".*"pauseMs"/],
    [{ retries: 2 }, /unknown key "retries"/],
    [{ waitFor: { selector: '#a', state: 'visible', timeout: 5 } }, /"timeout".*"timeoutMs"/],
    [{ pauseMs: '5' }, /pauseMs/],
    [{ timeoutMs: 0 }, /timeoutMs.*greater than 0/],
  ]) {
    const errors = validate(click('#a', extra));
    assert.strictEqual(errors.length, 1, `${JSON.stringify(extra)} -> ${JSON.stringify(errors)}`);
    assert.match(errors[0], expected);
  }
  assert.deepStrictEqual(validate(click('#a', { comment: 'free text', pauseMs: 0 })), []);
});

test('validate rejects timeoutMs on a repeat and checks the new repeat and extract flags', () => {
  const repeat = { kind: 'repeat', times: 1, body: [click('#a')] };
  assert.match(validate({ ...repeat, timeoutMs: 5 })[0], /settle\.timeoutMs/);
  assert.deepStrictEqual(validate({ ...repeat, allowNoopAdvance: true }), []);
  assert.match(validate({ ...repeat, allowNoopAdvance: 'yes' })[0], /allowNoopAdvance.*boolean/);

  const list = (extra) => each([ex('name', extra)]);
  assert.deepStrictEqual(validate(list({ optional: true })), []);
  assert.match(validate(list({ optional: 'true' }))[0], /optional.*boolean/);
});

test('replay refuses a flow with a bad step key before doing anything', async () => {
  for (const extra of [{ timeoutMS: 5 }, { pauseMs: '5' }, { timeoutMs: 0 }]) {
    await assert.rejects(run('<button id="go">go</button>', [click('#go', extra)]), /steps\[0\]/);
  }
});

test('lowering only delays.maxMs below the default minimum lowers the minimum too', () => {
  const load = (options) => loadConfig({ cwd: sitesDir, searchUp: false, env: {}, ...options });
  assert.deepStrictEqual(load({ flow: { config: { delays: { maxMs: 100 } } } }).delays, { minMs: 100, maxMs: 100 });
  assert.deepStrictEqual(load({ env: { REPLAYRIGHT_DELAYS_MAX_MS: '0' } }).delays, { minMs: 0, maxMs: 0 });
  assert.throws(() => load({ cliOverrides: { delays: { minMs: 100, maxMs: 50 } } }), /delays\.minMs.*delays\.maxMs/);
});

// --- 1 and 10 through the CLI -------------------------------------------------

function cliPlay(steps) {
  const site = makeListSite({ flowExtra: { config: { timeouts: { resolveWaitMs: 300, settleMs: 900 } } } });
  site.setRows(goodRows(3));
  const flow = site.json('flow.json');
  const [list] = flow.steps;
  flow.steps = steps(list);
  fs.writeFileSync(site.file('flow.json'), JSON.stringify(flow));
  fs.appendFileSync(path.join(site.root, 'page.html'), '<button id="next">Next</button>');
  const result = spawnSync('node', [CLI, 'play', `--id=${site.id}`, '--headless=true', `--sites-dir=${site.sitesDir}`], {
    cwd: site.root, encoding: 'utf8', timeout: 60000,
  });
  return { site, status: result.status, text: result.stdout + result.stderr };
}

function assertRejected({ site, status, text }, code, exitCode) {
  try {
    assert.strictEqual(status, exitCode, text);
    assert.match(text, new RegExp(`run failed.*${code}`));
    assert.ok(!site.exists('output.csv'), 'nothing may be published');
    assert.ok(!site.exists('fingerprint.json'), 'the baseline must not move');
    const [record] = fs.readdirSync(site.file('runs'));
    assert.strictEqual(site.json(path.join('runs', record)).exitCode, exitCode);
  } finally {
    site.cleanup();
  }
}

const never = { waitFor: { selector: '#never', state: 'visible', timeoutMs: 200 } };

test('CLI play publishes nothing after page-turn-failed', () => {
  const result = cliPlay((list) => [{ kind: 'repeat', times: 5, untilGone: '#next', body: [list, click('#next')] }]);
  assertRejected(result, 'page-turn-failed', EXIT_CODE.ABORTED);
});

test('CLI play publishes nothing after a WAIT_TIMEOUT in a loop', () => {
  const result = cliPlay((list) => [{ ...list, body: [...list.body, itemClick('.name', never)] }]);
  assertRejected(result, 'WAIT_TIMEOUT', EXIT_CODE.ABORTED);
});

test('CLI play gives a top-level WAIT_TIMEOUT a coded exit and a run record', () => {
  assertRejected(cliPlay((list) => [list, click('#next', never)]), 'WAIT_TIMEOUT', EXIT_CODE.ABORTED);
});

test('CLI play gives a top-level unresolved target exit 11', () => {
  assertRejected(cliPlay((list) => [list, click('#gone')]), 'SELECTOR_UNRESOLVED', EXIT_CODE.SELECTOR_UNRESOLVED);
});
