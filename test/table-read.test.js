// Lists that change while they are being read, and pages that give too few rows.
require('./helpers/temp-home');
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const { chromium } = require('playwright');

const { runFlow } = require('../src/interpret');
const { buildProfile, evaluateQuality, nextBaseline } = require('../src/quality');

const NAMES = Array.from({ length: 30 }, (_, i) => `SYM${i}`);
const ROWS = NAMES.map((name, i) => `<tr><td class="s">${name}</td><td class="p">${i}</td></tr>`).join('');
const table = (script = '', rows = ROWS) => `<table><tbody id="t">${rows}</tbody></table><script>${script}</script>`;
const BUTTONS = NAMES.slice(0, 6)
  .map((name) => `<tr><td class="s">${name}</td><td><button>Open</button></td></tr>`).join('');

const PAGES = {
  // A live table that re-sorts itself far faster than it could be read cell by cell.
  '/resort': table('setInterval(()=>t.prepend(t.lastElementChild),15)'),
  // Re-renders every row from scratch.
  '/rerender': table('setInterval(()=>{t.innerHTML=t.innerHTML},20)'),
  // Prices arrive a moment after the rows.
  '/late': table(
    'setTimeout(()=>document.querySelectorAll(".p").forEach((c,i)=>c.textContent=i),900)',
    ROWS.replace(/<td class="p">\d+<\/td>/g, '<td class="p"></td>'),
  ),
  // Some prices are simply empty, while the others tick.
  '/gaps': table(
    'setInterval(()=>t.rows[0].cells[1].textContent=Math.random(),60)',
    ROWS.replace(/<td class="p">5<\/td>/, '<td class="p"></td>'),
  ),
  '/shadow': table(
    'document.querySelectorAll(".p span").forEach((c)=>{c.attachShadow({mode:"open"}).innerHTML="<b>"+c.textContent+"</b>"})',
    ROWS.replace(/<td class="p">(\d+)<\/td>/g, '<td class="p"><span>$1</span></td>'),
  ),
  // Each click moves the last row to the top.
  '/clickmoves': table('t.onclick=(e)=>{if(e.target.tagName==="BUTTON")t.prepend(t.lastElementChild)}', BUTTONS),
  // Each click on a row removes that row.
  '/clickremoves': table('t.onclick=(e)=>{if(e.target.tagName==="BUTTON")e.target.closest("tr").remove()}', BUTTONS),
  '/clickalike': table(
    't.onclick=(e)=>{if(e.target.tagName==="BUTTON")e.target.closest("tr").remove()}',
    '<tr><td><button>Open</button></td></tr>'.repeat(6),
  ),
  // The first click removes the row after the clicked one.
  '/clickloses': table(
    't.onclick=(e)=>{const row=e.target.closest("tr");if(row===t.rows[0]&&!t.done){t.done=true;row.nextElementSibling.remove()}}',
    BUTTONS,
  ),
};

let server;
let base;
let browser;
test.before(async () => {
  server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(PAGES[request.url] || '');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
});
test.after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
});

const field = (key, ...relativeSelectors) => ({ kind: 'extract', key, relativeSelectors });
const open = {
  kind: 'action', scope: 'item', relativeSelectors: ['button'], action: { name: 'click' },
};

async function read(route, body, options = {}) {
  const page = await browser.newPage();
  try {
    return await runFlow({
      siteId: 'x',
      startUrl: base + route,
      steps: [{
        kind: 'foreach', parentSelectors: ['#t'], itemSelectors: ['tr'], body,
      }],
    }, {
      page, resolveWaitMs: 2000, quietMs: 150, settleTimeoutMs: 1500, minDelayMs: 0, maxDelayMs: 0, ...options,
    });
  } finally {
    await page.close();
  }
}

const both = [field('name', '.s'), field('price', '.p')];
const assertWhole = (stats) => {
  assert.deepStrictEqual(stats.errors, []);
  assert.strictEqual(stats.records.length, NAMES.length);
  assert.strictEqual(new Set(stats.records.map((r) => r.name)).size, NAMES.length, 'every row once');
  for (const row of stats.records) assert.strictEqual(row.name, `SYM${row.price}`, 'values stay with their row');
};

for (const route of ['/resort', '/rerender']) {
  test(`a table that changes while read is copied whole: ${route}`, async () => {
    assertWhole(await read(route, both));
  });
}

test('cells that fill in late are waited for', async () => {
  assertWhole(await read('/late', both));
});

test('an empty cell does not hold up a table whose other cells keep changing', async () => {
  const started = Date.now();
  const stats = await read('/gaps', both, { resolveWaitMs: 8000, settleTimeoutMs: 10000 });
  assert.strictEqual(stats.records.length, NAMES.length);
  assert.strictEqual(stats.records.find((r) => r.name === 'SYM5').price, '');
  assert.ok(Date.now() - started < 6000, `took ${Date.now() - started}ms`);
});

test('content the copy cannot reach is read row by row as before', async () => {
  assertWhole(await read('/shadow', [field('name', '.s'), field('price', '.p b')]));
});

test('selectors only Playwright understands are read row by row as before', async () => {
  assertWhole(await read('/rerender', [field('name', 'td:has-text("SYM"):nth-child(1)'), field('price', '.p')]));
});

test('rows that move between clicks are each read once', async () => {
  const stats = await read('/clickmoves', [open, field('name', '.s')]);
  assert.deepStrictEqual(stats.errors, []);
  assert.deepStrictEqual(stats.records.map((r) => r.name).sort(), NAMES.slice(0, 6));
});

test('a click that removes its own row does not make the next one be skipped', async () => {
  const stats = await read('/clickremoves', [field('name', '.s'), open]);
  assert.deepStrictEqual(stats.records.map((r) => r.name), NAMES.slice(0, 6));
});

test('a row that disappears before it is read fails the run', async () => {
  const stats = await read('/clickloses', [open, field('name', '.s')]);
  assert.deepStrictEqual(stats.errors.map((e) => e.type), ['LIST_CHANGED']);
  assert.deepStrictEqual(stats.records.map((r) => r.name), ['SYM0', 'SYM2', 'SYM3', 'SYM4', 'SYM5']);
});

test('rows that look alike are taken by position and never read again', async () => {
  const stats = await read('/clickalike', [open]);
  assert.strictEqual(stats.foreachIterations, 3);
});

// page sizes ---------------------------------------------------------------------------

const profile = (pages) => {
  const records = Array.from({ length: pages.reduce((a, b) => a + b, 0) }, (_, i) => ({ name: `n${i}` }));
  return buildProfile(records, ['name'], { pageRows: { '0:': pages } });
};
const codes = (pages, baseline = null) => evaluateQuality(profile(pages), baseline)
  .issues.filter((i) => i.severity === 'FAIL').map((i) => i.code);

test('a page shorter than the other full pages is suspect on a first run', () => {
  assert.deepStrictEqual(codes([50, 37, 50, 12]), ['short-page']);
  assert.deepStrictEqual(codes([37, 50, 50, 50]), ['short-page']);
});

test('a short last page and a list without a regular size are not', () => {
  assert.deepStrictEqual(codes([50, 50, 50, 3]), []);
  assert.deepStrictEqual(codes([50, 50, 50, 3, 0]), []);
  assert.deepStrictEqual(codes([20, 31, 17, 4]), []);
  assert.deepStrictEqual(codes([50, 12]), []);
  assert.deepStrictEqual(codes([50]), []);
});

test('pages smaller than in earlier good runs are suspect', () => {
  const baseline = nextBaseline(profile([15, 15, 15, 4]), null);
  assert.deepStrictEqual(codes([9, 9, 9, 4], baseline), ['short-page']);
  assert.deepStrictEqual(codes([15, 15, 15, 1], baseline), []);
  assert.deepStrictEqual(codes([20, 20, 20, 1], baseline), []);
});

test('a short run keeps the page size already known', () => {
  const first = nextBaseline(profile([15, 15, 4]), null);
  const second = nextBaseline(profile([15, 4]), first);
  assert.strictEqual(second.lists['0:'].full, 15);
});

test('approving a list with differing page sizes stops it being judged, for good', () => {
  const approved = nextBaseline(profile([50, 50, 49, 50, 3]), null);
  assert.strictEqual(approved.lists['0:'].full, null);
  assert.deepStrictEqual(codes([50, 48, 50, 50, 3], approved), []);
  const later = nextBaseline(profile([50, 50, 50, 3]), approved);
  assert.deepStrictEqual(codes([50, 48, 50, 50, 3], later), []);
});
