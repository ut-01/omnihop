// Page turns judged by row identity, not "some text under the list changed".
const { security } = require('./helpers/file-policy');
const test = require('node:test');
const http = require('node:http');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

const { runFlow } = require('../src/interpret');

const FAST = { security, minDelayMs: 0, maxDelayMs: 0, resolveWaitMs: 500, quietMs: 150 };
const fixtureUrl = (file) => pathToFileURL(path.join(__dirname, 'fixtures', 'ticking', file)).href;

let browser;
test.before(async () => { browser = await chromium.launch({ headless: true }); });
test.after(async () => { await browser?.close(); });

async function run(flow, options = {}) {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    return await runFlow(flow, { page, ...FAST, ...options });
  } finally {
    await context.close();
  }
}

// The real-world shape: repeat > foreach over tbody rows with extracts, then Next.
function tableFlow(query, { times = 10, settleMs = 4000, allowNoopAdvance = false } = {}) {
  return {
    siteId: 'fixture-ticking',
    startUrl: `${fixtureUrl('index.html')}?${query}`,
    steps: [{
      kind: 'repeat',
      times,
      untilGone: '#next1',
      allowNoopAdvance,
      settle: { selector: 'tbody', timeoutMs: settleMs },
      body: [
        {
          kind: 'foreach',
          parentSelectors: ['tbody'],
          itemSelectors: ['tr'],
          body: [
            { kind: 'extract', key: 'Name', relativeSelectors: ['td.name'] },
            { kind: 'extract', key: 'Price', relativeSelectors: ['td.price'] },
          ],
        },
        { kind: 'action', scope: 'page', selectors: ['#next1'], action: { name: 'click' } },
      ],
    }],
  };
}

const names = (stats) => stats.records.map((r) => r.Name);
const allNames = (pages, size = 5) => Array.from({ length: pages }, (_, p) => (
  Array.from({ length: size }, (_, i) => `P${p + 1}-R${i}`))).flat();
const warningsOf = (stats, type) => stats.warnings.filter((w) => w.type === type);

test('a ticking cell does not count as a page turn: every page is collected once', async () => {
  const stats = await run(tableFlow('pages=4&delay=1500&tick=600&tickrow=2'));
  assert.deepStrictEqual(names(stats), allNames(4));
  assert.deepStrictEqual(stats.errors, []);
});

test('every cell ticking, including the first row, neither duplicates nor drops pages', async () => {
  const stats = await run(tableFlow('pages=3&delay=1200&tick=350&tickrow=all'));
  assert.deepStrictEqual(names(stats), allNames(3));
  assert.deepStrictEqual(stats.errors, []);
});

test('a "Loading..." row between pages is not mistaken for the next page', async () => {
  const stats = await run(tableFlow('pages=3&delay=1200&tick=0&loading=1'));
  assert.deepStrictEqual(names(stats), allNames(3));
  assert.deepStrictEqual(stats.errors, []);
});

test('Next that never changes the rows while still enabled is a step error', async () => {
  const stats = await run(tableFlow('mode=stuck&tick=300', { settleMs: 900 }));
  assert.deepStrictEqual(names(stats), allNames(1));
  assert.strictEqual(stats.repeatIterations, 1);
  assert.strictEqual(stats.errors.length, 1, JSON.stringify(stats.errors));
  assert.strictEqual(stats.errors[0].type, 'page-turn-failed');
  assert.match(stats.errors[0].message, /900ms/);
  assert.match(stats.errors[0].message, /settle\.timeoutMs.*timeouts\.settleMs/);
});

test('an enabled-but-inert Next on the final page, after real turns, ends with a warning', async () => {
  const stats = await run(tableFlow('mode=noop&pages=3&delay=100&tick=300', { settleMs: 900, allowNoopAdvance: true }));
  assert.deepStrictEqual(names(stats), allNames(3));
  assert.deepStrictEqual(stats.errors, []);
  assert.strictEqual(warningsOf(stats, 'advance-no-op').length, 1, JSON.stringify(stats.warnings));
  assert.strictEqual(warningsOf(stats, 'truncated').length, 0);
});

test('hitting the times limit with the advance control still enabled warns "truncated"', async () => {
  const stats = await run(tableFlow('pages=4&delay=300&tick=0', { times: 2 }));
  assert.deepStrictEqual(names(stats), allNames(2));
  assert.strictEqual(warningsOf(stats, 'truncated').length, 1, JSON.stringify(stats.warnings));
  assert.match(warningsOf(stats, 'truncated')[0].message, /times/);
});

test('hitting the limit exactly on the last page is not truncated', async () => {
  const stats = await run(tableFlow('pages=2&delay=100&tick=0', { times: 2 }));
  assert.deepStrictEqual(names(stats), allNames(2));
  assert.strictEqual(warningsOf(stats, 'truncated').length, 0, JSON.stringify(stats.warnings));
});

test('a hand-edited untilGone that differs from the clicked selector still waits for the turn', async () => {
  // 'noop' keeps the button enabled: an unlinked untilGone cannot skip a disabled click.
  const flow = tableFlow('mode=noop&pages=3&delay=1200&tick=300', { settleMs: 2500, allowNoopAdvance: true });
  flow.steps[0].untilGone = 'button#next1';
  const stats = await run(flow);
  assert.deepStrictEqual(names(stats), allNames(3));
  assert.deepStrictEqual(stats.errors, []);
});

test('a repeat that advances BEFORE reading its list does not wait for a second turn', async () => {
  const flow = tableFlow('pages=4&delay=100&tick=0', { times: 3, settleMs: 6000 });
  const repeat = flow.steps[0];
  repeat.body.reverse();
  delete repeat.untilGone;
  const started = Date.now();
  const stats = await run(flow);
  assert.strictEqual(stats.repeatIterations, 3);
  assert.deepStrictEqual(stats.warnings, []);
  assert.ok(Date.now() - started < 6000);
});

test('a list with no text to identify rows by still follows "Load More"', async (t) => {
  const html = `<ul><li><i></i></li><li><i></i></li></ul><button id="more">More</button><script>
    let left = 2;
    more.onclick = () => { document.querySelector('ul').insertAdjacentHTML('beforeend', '<li><i></i></li>');
      if (--left === 0) more.disabled = true; };
  </script>`;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const stats = await run({
    startUrl: `http://127.0.0.1:${server.address().port}/`,
    steps: [{
      kind: 'repeat',
      times: 5,
      untilGone: '#more',
      settle: { selector: 'ul', timeoutMs: 600 },
      body: [
        {
          kind: 'foreach',
          parentSelectors: ['ul'],
          itemSelectors: ['li'],
          body: [{ kind: 'action', scope: 'item', relativeSelectors: [''], action: { name: 'hover' } }],
        },
        { kind: 'action', scope: 'page', selectors: ['#more'], action: { name: 'click' } },
      ],
    }],
  });
  assert.strictEqual(stats.foreachIterations, 4);
  assert.deepStrictEqual(stats.errors, []);
});

test('a restarting 1..N row counter as the first field does not hide a page turn', async () => {
  const flow = tableFlow('', { settleMs: 2000 });
  flow.startUrl = fixtureUrl('counter.html');
  const stats = await run(flow);
  assert.deepStrictEqual(stats.records.map((r) => r.Price), ['A1', 'A2', 'A3', 'B1', 'B2', 'B3']);
  assert.deepStrictEqual(stats.errors, []);
});
