// Per-item checks, value rules, what happens on failure, and calling a function.
const { security } = require('./helpers/file-policy');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const { runFlow } = require('../src/interpret');
const { buildFlow } = require('../src/ir');
const { validateFlow } = require('../src/flow-validate');
const { fieldProblem, numberIn } = require('../src/checks');
const { recordSite } = require('../src/record');
const { MARKER_PREFIX } = require('../src/constants');

const ITEMS = [['Apple', '₹ 1,234.50', 'ok'], ['Banana', 'N/A', 'ok'], ['Cherry', '$0', 'sold']];
const PAGE = `<style>#t{padding:24px;list-style:none}#t li{padding:8px;margin:4px 0;border:1px solid #ddd}</style><ul id="t">${ITEMS.map(([name, price, tag]) => `<li><b class="n">${name}</b> <i class="p">${price}</i> <span class="${tag}">${tag}</span></li>`).join('')}</ul>`;

let server;
let browser;
let base;
test.before(async () => {
  server = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); s.end(PAGE); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch();
});
test.after(async () => { await browser?.close(); server?.closeAllConnections(); server?.close(); });

const field = (key, selector) => ({ kind: 'extract', key, relativeSelectors: [selector] });
const valueCheck = (name, op, value, extra = {}) => ({
  kind: 'assert', scope: 'item', check: { type: 'field', field: name, op, ...(value !== undefined && { value }) }, ...extra,
});

async function run(body, options = {}) {
  const page = await browser.newPage();
  try {
    return await runFlow({
      siteId: 'x', startUrl: base,
      steps: [{ kind: 'foreach', parentSelectors: ['#t'], itemSelectors: ['li'], body: [field('name', '.n'), field('price', '.p'), ...body] }],
    }, { page, resolveWaitMs: 500, quietMs: 50, minDelayMs: 0, maxDelayMs: 0, ...options });
  } finally {
    await page.close();
  }
}
const names = (stats) => stats.records.map((r) => r.name);

test('numbers are read out of prices, not out of words', () => {
  assert.strictEqual(numberIn('₹ 1,234.50'), 1234.5);
  assert.strictEqual(numberIn('-3.5%'), -3.5);
  assert.strictEqual(numberIn('$12'), 12);
  for (const text of ['N/A', '12 left', '', '1.2.3']) assert.strictEqual(numberIn(text), null, text);
  assert.match(fieldProblem({ field: 'x', op: 'gt', value: 0 }, {}), /not been read/);
});

test('a failed value check fails the run and keeps the row', async () => {
  const stats = await run([valueCheck('price', 'number')]);
  assert.deepStrictEqual(stats.errors.map((e) => e.type), ['ASSERT_FAILED']);
  assert.match(stats.errors[0].message, /"price" should be a number, got "N\/A"/);
  assert.strictEqual(stats.records.length, 3);
});

test('onFail "warn" only warns', async () => {
  const stats = await run([valueCheck('price', 'gt', 0, { onFail: 'warn' })]);
  assert.deepStrictEqual(stats.errors, []);
  assert.strictEqual(stats.records.length, 3);
  assert.strictEqual(stats.warnings.filter((w) => w.type === 'check-failed').length, 2);
});

test('onFail "skip" leaves the item out and says so', async () => {
  const stats = await run([valueCheck('price', 'gt', 0, { onFail: 'skip' })]);
  assert.deepStrictEqual(stats.errors, []);
  assert.deepStrictEqual(names(stats), ['Apple']);
  assert.strictEqual(stats.skippedRows, 2);
  assert.strictEqual(stats.warnings.filter((w) => w.type === 'row-skipped').length, 2);
});

test('an element check on each item works with onFail', async () => {
  const stats = await run([{
    kind: 'assert', scope: 'item', relativeSelectors: ['.sold'], check: { type: 'count', op: 'eq', count: 0 }, onFail: 'skip',
    timeoutMs: 100,
  }]);
  assert.deepStrictEqual(names(stats), ['Apple', 'Banana']);
});

test('a failing check calls its function with the item, then does what onFail says', async () => {
  const calls = [];
  const handlers = { notify: async (ctx, args) => { calls.push([ctx.fields.name, args.failure]); } };
  const stats = await run([valueCheck('price', 'number', undefined, { onFail: 'warn', call: 'notify' })], { handlers });
  assert.deepStrictEqual(stats.errors, []);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0][0], 'Banana');
  assert.match(calls[0][1], /should be a number/);
});

test('a function named by a check must be provided before the run starts', async () => {
  await assert.rejects(run([valueCheck('price', 'number', undefined, { call: 'missing' })]), /missing/);
});

test('validate refuses malformed checks', () => {
  const errors = (step, loop = true) => validateFlow({
    siteId: 'x', startUrl: base,
    steps: loop ? [{ kind: 'foreach', parentSelectors: ['#t'], itemSelectors: ['li'], body: [field('a', 'b'), step] }] : [step],
  }).errors.join('; ');
  assert.strictEqual(errors(valueCheck('a', 'gt', '5')), '');
  assert.match(errors(valueCheck('a', 'above', 5)), /"op"/);
  assert.match(errors(valueCheck('a', 'gt', 'five')), /number/);
  assert.match(errors(valueCheck('a', 'matches', '(')), /pattern/);
  assert.match(errors(valueCheck('a', 'number', undefined, { onFail: 'ignore' })), /onFail/);
  assert.match(errors(valueCheck('a', 'number'), false), /inside a foreach/);
});

// recording ------------------------------------------------------------------------

test('the toolbar records value checks, item checks and function calls', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihop-checks-'));
  try {
    const marker = (page, meaning) => page.getByRole('button', { name: MARKER_PREFIX + meaning, exact: true });
    const control = (page, tag, name) => page.locator(`${tag}[aria-label="${MARKER_PREFIX}${name}"]`);
    const clickCenter = async (page, locator) => {
      const box = await locator.boundingBox();
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    };
    const { flow, warnings } = await recordSite({
      security,
      siteId: 'checks',
      url: base,
      headless: true,
      viewport: { width: 1280, height: 900 },
      sitesDir: path.join(tmp, 'sites'),
      userDataDir: fs.mkdtempSync(path.join(tmp, 'profile-')),
      handlerNames: ['notify'],
      drive: async (page) => {
        await marker(page, 'F:arm').click();
        const list = await page.locator('#t').boundingBox();
        await page.mouse.click(list.x + 6, list.y + 6);
        await clickCenter(page, page.locator('#t .n').first());
        await page.waitForTimeout(300);
        await marker(page, 'field:add').click();
        await control(page, 'input', 'field:input').fill('name');
        await page.locator(`button[aria-label^="${MARKER_PREFIX}field:pick:"]`).click();
        await clickCenter(page, page.locator('#t .n').first());
        await marker(page, 'ui:assert-toggle').click();
        await page.locator('select[data-pr="assert-type"]').selectOption('field');
        await control(page, 'input', 'ui:assert-field').fill('name');
        await control(page, 'select', 'ui:assert-fail').selectOption('skip');
        await control(page, 'input', 'ui:assert-call').fill('notify');
        await page.locator('button[data-pr="assert-capture-btn"]').click();
        await page.locator('select[data-pr="assert-type"]').selectOption('exists');
        await page.locator('button[data-pr="assert-pick-btn"]').click();
        await clickCenter(page, page.locator('#t .p').first());
        await marker(page, 'ui:call-toggle').click();
        await control(page, 'input', 'ui:call-name').fill('notify');
        await marker(page, 'call:pick').click();
        await marker(page, 'F:close').click();
        await page.waitForTimeout(400);
      },
    });
    const body = flow.steps[0].body;
    assert.deepStrictEqual(body.map((s) => s.kind), ['extract', 'assert', 'assert', 'call'], JSON.stringify({ flow, warnings }));
    assert.deepStrictEqual(body[1], {
      kind: 'assert', scope: 'item', check: { type: 'field', field: 'name', op: 'not-empty' }, onFail: 'skip', call: 'notify',
    });
    assert.strictEqual(body[2].scope, 'item');
    assert.ok(body[2].relativeSelectors.length, JSON.stringify(body[2]));
    assert.deepStrictEqual(body[3], { kind: 'call', scope: 'item', handler: 'notify' });
    assert.deepStrictEqual(validateFlow(flow).errors, []);
    assert.ok(!JSON.stringify(flow).includes(MARKER_PREFIX));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a value check recorded outside For each item is left out with a warning', () => {
  const { flow, warnings } = buildFlow({
    siteId: 'x', startUrl: 'http://x/',
    actionLog: [{ action: { name: 'click', selector: `internal:role=button[name="${MARKER_PREFIX}assert:pick"i]` } }],
    overlayEvents: [
      { type: 'assert', armed: true, id: 'a' },
      { type: 'assert', id: 'a', checkType: 'field', field: 'name', op: 'not-empty' },
    ],
  });
  assert.deepStrictEqual(flow.steps, []);
  assert.deepStrictEqual(warnings.map((w) => w.type), ['check-outside-foreach']);
});

test('numbers: a comma is a decimal mark before 1-2 digits and groups thousands before 3', () => {
  const read = ['12,5', '€ 12,99', '1.234,50', '1,234.50', '1,234', '1,234,567'].map(numberIn);
  assert.deepStrictEqual(read, [12.5, 12.99, 1234.5, 1234.5, 1234, 1234567]);
  assert.strictEqual(numberIn('1,2,3'), null);
  assert.strictEqual(fieldProblem({ field: 'p', op: 'lt', value: '100' }, { p: '99,5' }), null);
  assert.ok(fieldProblem({ field: 'p', op: 'gt', value: '20' }, { p: '2,5' }));
});

test('a pattern that backtracks without end fails the check quickly instead of stalling the run', () => {
  const started = Date.now();
  const problem = fieldProblem({ field: 'p', op: 'matches', value: '^(a+)+$' }, { p: `${'a'.repeat(40)}!` });
  assert.match(problem, /too much backtracking/);
  assert.ok(Date.now() - started < 2000);
});

test('a check names only fields this item has, never inherited ones', () => {
  assert.match(fieldProblem({ field: 'constructor', op: 'not-empty' }, {}), /has not been read/);
});

test('steps pressed on an item\'s own page do not take the item click\'s place or get a page of their own', () => {
  const P = 'playright:';
  const click = (name, url) => ({ action: { name: 'click', selector: `internal:role=button[name="${name}"i]`, clickCount: 1 }, url, tab: 't1' });
  const [L, D] = ['https://x.test/list', 'https://x.test/d/1'];
  const actionLog = [
    click(`${P}F:arm`, L), click('Card A', L), click(`${P}wait:pick`, D), click('Apply', D),
    click(`${P}scroll:pick`, D), click(`${P}F:close`, D),
  ].map((entry, seq) => ({ seq, ...entry }));
  const { flow } = buildFlow({
    siteId: 's', startUrl: L, url: L, actionLog,
    overlayEvents: [
      { type: 'F', phase: 'scope', parents: ['#r'], items: ['li.card'], count: 3 },
      { type: 'F', phase: 'bodyEvent', n: 0, inItem: true, text: 'Card A', rel: [''] },
      { type: 'F', phase: 'bodyEvent', n: 1, inItem: false, text: 'Apply', rel: null },
      { type: 'wait', state: 'pause', ms: 2000 },
      { type: 'scroll', to: 'bottom' },
    ],
  });
  const body = flow.steps[0].body;
  assert.deepStrictEqual(body.map((s) => [s.kind, s.opensDetail, s.scope]), [
    ['action', true, 'item'], ['wait', undefined, undefined], ['action', undefined, 'detail'], ['scroll', undefined, 'detail'],
  ]);
  assert.deepStrictEqual(validateFlow(flow).errors, []);
});
