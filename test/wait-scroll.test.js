// The toolbar's timed wait, minimum list size and scroll, from recording to replay.
require('./helpers/temp-home');
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { chromium } = require('playwright');

const { buildFlow } = require('../src/ir');
const { runFlow } = require('../src/interpret');
const { validateFlow } = require('../src/flow-validate');

const marker = (name) => ({ action: { name: 'click', selector: `internal:role=button[name="playright:${name}"i]` } });
const click = (selector) => ({ action: { name: 'click', selector }, url: 'http://x/' });
const picked = (type, id, result) => [{ type, armed: true, id }, { type, id, ...result }];

test('recording: a timed wait, a scroll and a minimum list size become steps', () => {
  const { flow, warnings } = buildFlow({
    siteId: 'x',
    startUrl: 'http://x/',
    actionLog: [
      marker('wait:pick'), marker('scroll:pick'), marker('wait:pick'), marker('R:start'), click('#next'),
      marker('wait:pick'), marker('R:end'),
    ],
    overlayEvents: [
      ...picked('wait', 'a', { state: 'pause', ms: 1500 }),
      ...picked('scroll', 'b', { to: 'element', selectors: ['#more'] }),
      ...picked('wait', 'c', { state: 'count', count: 20 }),
      ...picked('wait', 'd', { state: 'pause', ms: 100 }),
    ],
  });
  assert.deepStrictEqual(flow.steps.slice(0, 2), [{ kind: 'wait', ms: 1500 }, { kind: 'scroll', to: 'element', selectors: ['#more'] }]);
  const repeat = flow.steps[2];
  assert.strictEqual(repeat.untilGone, '#next', 'a wait after the next-page click does not hide it');
  assert.deepStrictEqual(warnings.map((w) => w.type).filter((t) => t.startsWith('wait')), ['wait-without-list']);
});

const PAGE = `<ul id="t"></ul><div style="height:3000px"></div><p id="end">end</p>
<script>setTimeout(()=>{for(let i=0;i<5;i++)t.insertAdjacentHTML('beforeend','<li>row'+i+'</li>')},1200)
addEventListener('scroll',()=>{window.scrolled=Math.max(window.scrolled||0,scrollY)})</script>`;
let server;
let browser;
let base;
test.before(async () => {
  server = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end(PAGE); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch();
});
test.after(async () => { await browser?.close(); server?.closeAllConnections(); server?.close(); });

async function run(steps) {
  const page = await browser.newPage();
  try {
    const stats = await runFlow({ siteId: 'x', startUrl: base, steps }, {
      page, resolveWaitMs: 3000, settleTimeoutMs: 2500, quietMs: 100, minDelayMs: 0, maxDelayMs: 0,
    });
    stats.scrolled = await page.evaluate(() => window.scrolled || 0);
    return stats;
  } finally {
    await page.close();
  }
}
const list = (extra = {}) => ({
  kind: 'foreach', parentSelectors: ['#t'], itemSelectors: ['li'],
  body: [{ kind: 'extract', key: 'name', relativeSelectors: [''] }], ...extra,
});

test('replay: a timed wait lets rows added by a timer arrive', async () => {
  const stats = await run([{ kind: 'wait', ms: 1600 }, list()]);
  assert.strictEqual(stats.records.length, 5);
});

test('replay: a minimum list size waits for the items, and fails without them', async () => {
  assert.strictEqual((await run([list({ minCount: 5 })])).records.length, 5);
  const short = await run([list({ minCount: 9 })]);
  assert.deepStrictEqual(short.errors.map((e) => e.type), ['LIST_INCOMPLETE']);
});

test('replay: scroll steps move the page', async () => {
  const stats = await run([{ kind: 'scroll', to: 'bottom' }, { kind: 'scroll', to: 'element', selectors: ['#end'] }]);
  assert.deepStrictEqual(stats.errors, []);
  assert.ok(stats.scrolled > 1000, `scrolled ${stats.scrolled}`);
});

test('validate refuses malformed wait and scroll steps', () => {
  const errors = (step) => validateFlow({ siteId: 'x', startUrl: base, steps: [step] }).errors.join('; ');
  assert.match(errors({ kind: 'wait' }), /"ms"/);
  assert.match(errors({ kind: 'scroll', to: 'sideways' }), /"to"/);
  assert.match(errors({ kind: 'scroll', to: 'element' }), /selectors/);
  assert.match(errors(list({ minCount: 0 })), /minCount/);
  assert.strictEqual(errors({ kind: 'wait', ms: 5 }), '');
});
