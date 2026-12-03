// Common site patterns, replayed against local pages. This is the measure of what works:
// a `todo` is a pattern that does not, and says why. Flows are written by hand here; the
// recorder is covered by its own tests.
require('./helpers/temp-home');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const { runFlow } = require('../src/interpret');

const range = (a, b) => Array.from({ length: b - a }, (_, i) => a + i);
const items = (a, b) => range(a, b).map((i) => `<li><b class="n">P${i}</b> <i class="p">${i}</i></li>`).join('');
const list = (a, b, id = 't') => `<ul id="${id}">${items(a, b)}</ul>`;
const names = (n) => range(0, n).map((i) => `P${i}`);
const page = (body, script = '') => `<!doctype html><meta charset="utf-8">${body}<script>${script}</script>`;
const FEED = `const row=(i)=>'<li><b class="n">P'+i+'</b> <i class="p">'+i+'</i></li>';`;

const PAGES = {
  '/table': page(`<table><tbody id="t">${range(0, 25).map((i) => `<tr><td class="n">P${i}</td><td class="p">${i}</td></tr>`).join('')}</tbody></table>`),
  '/cards': page(`<div id="t">${range(0, 12).map((i) => `<article><h2 class="n">P${i}</h2><img alt="photo ${i}"><a href="/d?i=${i}">more</a></article>`).join('')}</div>`),
  '/next': page(`${list(0, 5)}<button id="next">Next</button>`, `${FEED}let p=0;next.onclick=()=>{p++;t.innerHTML=[0,1,2,3,4].map(k=>row(p*5+k)).join('');if(p===2)next.disabled=true}`),
  '/numbered': page(`${list(0, 5)}<nav><a class="next" href="/numbered2">Next</a></nav>`),
  '/numbered2': page(`${list(5, 10)}<nav></nav>`),
  '/more': page(`${list(0, 5)}<button id="more">Load more</button>`, `${FEED}let n=5;more.onclick=()=>{for(let k=0;k<5;k++)t.insertAdjacentHTML('beforeend',row(n++));if(n===15)more.remove()}`),
  '/infinite': page(`${list(0, 30)}<div style="height:900px"></div>`, `${FEED}let n=30;addEventListener('scroll',()=>{if(n<90&&innerHeight+scrollY>=t.lastElementChild.offsetTop){const a=n;n+=30;setTimeout(()=>{for(let i=a;i<a+30;i++)t.insertAdjacentHTML('beforeend',row(i))},80)}})`),
  '/windowed': page('<div id="box" style="height:300px;overflow:auto"><ul id="t" style="position:relative;height:3000px;margin:0;padding:0"></ul></div>', 'function draw(){const f=Math.floor(box.scrollTop/30);let h="";for(let i=f;i<Math.min(100,f+14);i++)h+=\'<li style="position:absolute;top:\'+i*30+\'px;height:30px"><b class="n">P\'+i+\'</b> <i class="p">\'+i+\'</i></li>\';t.innerHTML=h}box.onscroll=draw;draw()'),
  '/slow': page('<ul id="t"></ul>', "fetch('/slowdata').then(r=>r.text()).then(h=>t.innerHTML=h)"),
  '/search': page(`<input id="q" aria-label="Search"><ul id="t"></ul>`, `${FEED}q.onkeydown=(e)=>{if(e.key==='Enter')t.innerHTML=q.value==='shoes'?[0,1,2].map(row).join(''):''}`),
  '/filter': page(`<select id="s"><option value="">All</option><option value="few">Few</option></select>${list(0, 8)}`, `${FEED}s.onchange=()=>t.innerHTML=[0,1].map(row).join('')`),
  '/reveal': page(`<ul id="t">${range(0, 4).map((i) => `<li><b class="n">P${i}</b><button>Details</button></li>`).join('')}</ul>`, "t.onclick=(e)=>{if(e.target.tagName==='BUTTON'&&!e.target.nextElementSibling)e.target.insertAdjacentHTML('afterend','<i class=\"p\">'+e.target.previousElementSibling.textContent.slice(1)+'</i>')}"),
  '/banner': page(`<div id="b" style="position:fixed;inset:0;background:#fff"><button id="ok">Accept</button></div><button id="show">Show</button><ul id="t"></ul>`, `${FEED}ok.onclick=()=>b.remove();show.onclick=()=>t.innerHTML=[0,1,2].map(row).join('')`),
  '/login': page('<form id="f"><input id="u"><input id="w" type="password"><button>Sign in</button></form><ul id="t"></ul>', `${FEED}f.onsubmit=(e)=>{e.preventDefault();if(w.value==='pw-123456')t.innerHTML=[0,1].map(row).join('')}`),
  '/confirm': page('<button id="go">Show</button><ul id="t"></ul>', `${FEED}go.onclick=()=>{if(confirm('sure?'))t.innerHTML=[0,1].map(row).join('')}`),
  '/download': page(`${list(0, 2)}<a id="dl" href="/file" download="report.csv">Download</a>`),
  '/hover': page('<style>#m button{display:none}#m:hover button{display:block}</style><div id="m">Menu<button id="go">Show</button></div><ul id="t"></ul>', `${FEED}go.onclick=()=>t.innerHTML=[0,1].map(row).join('')`),
  '/shadow': page('<div id="host"></div>', `host.attachShadow({mode:'open'}).innerHTML='<ul id="t">${items(0, 6)}</ul>'`),
  '/nested': page(`<ul id="t">${range(0, 3).map((g) => `<li class="g"><h3>G${g}</h3><ol>${items(g * 2, g * 2 + 2).replace(/<li>/g, '<li class="x">')}</ol></li>`).join('')}</ul>`),
  '/lateinner': page(`<ul id="t"><li class="g"><h3>G0</h3><ol><li class="x"><b class="n">a1</b></li></ol></li><li class="g"><h3>G1</h3></li></ul>`, "setTimeout(()=>document.querySelectorAll('li.g')[1].insertAdjacentHTML('beforeend','<ol><li class=\"x\"><b class=\"n\">b1</b></li></ol>'),700)"),
  '/forms': page('<table><tbody id="t"><tr><td><input class="n" value="P0"></td><td><select class="p"><option selected>0</option></select></td></tr></tbody></table>'),
  '/detail': page(`<h1 id="shop">Acme</h1><ul id="t">${range(0, 3).map((i) => `<li><a class="n" href="/d?i=${i}">P${i}</a></li>`).join('')}</ul>`),
  '/frame': page('<iframe src="/table"></iframe>'),
  '/sale': page(`<ul id="t">${range(0, 4).map((i) => `<li><b class="n">P${i}</b> <i class="p">${i}</i>${i % 2 ? '<s>sale</s>' : ''}<button>Flag</button></li>`).join('')}</ul>`),
};

let server;
let browser;
let base;
test.before(async () => {
  server = http.createServer((request, response) => {
    const route = request.url.split('?')[0];
    if (route === '/slowdata') { setTimeout(() => response.end(items(0, 6)), 1500); return; }
    if (route === '/file') {
      response.writeHead(200, { 'content-disposition': 'attachment; filename="report.csv"' });
      response.end('a,b');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (route === '/d') {
      const who = new URL(request.url, 'http://x').searchParams.get('i');
      response.end(page(`<h1 id="price">42</h1><h2 id="who">Item ${who}</h2><button id="buy">Check stock</button>`));
      return;
    }
    response.end(PAGES[route] || '');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
});
test.after(async () => { await browser?.close(); server?.closeAllConnections(); server?.close(); });

const field = (key, selector) => ({ kind: 'extract', key, relativeSelectors: [selector] });
const BOTH = [field('name', '.n'), field('price', '.p')];
const each = (body = BOTH, item = 'li', parent = '#t', extra = {}) => ({
  kind: 'foreach', parentSelectors: [parent], itemSelectors: [item], body, ...extra,
});
const click = (selector, extra = {}) => ({ kind: 'action', scope: 'page', selectors: [selector], action: { name: 'click' }, ...extra });
const inItem = (selector, extra = {}) => ({ kind: 'action', scope: 'item', relativeSelectors: [selector], action: { name: 'click' }, ...extra });
const act = (selector, action) => ({ kind: 'action', scope: 'page', selectors: [selector], action });
const pages = (advance, body = [each()]) => ({ kind: 'repeat', times: 10, untilGone: advance, body: [...body, click(advance)] });

async function run(route, steps, options = {}) {
  const context = await browser.newContext({ acceptDownloads: true });
  const tab = await context.newPage();
  try {
    const stats = await runFlow({ siteId: 'x', startUrl: base + route, steps }, {
      page: tab, resolveWaitMs: 2500, settleTimeoutMs: 5000, quietMs: 150, minDelayMs: 0, maxDelayMs: 0, ...options,
    });
    assert.deepStrictEqual(stats.errors, []);
    return stats;
  } finally {
    await context.close();
  }
}
const column = (stats, key = 'name') => stats.records.map((r) => r[key]);
const gets = (title, route, steps, expected, options) => test(title, async () => {
  assert.deepStrictEqual(column(await run(route, steps, options)), expected);
});

// extracting ----------------------------------------------------------------------
gets('extract: a table', '/table', [each(BOTH, 'tr')], names(25));
gets('extract: cards, with a picture\'s description', '/cards', [each([field('name', '.n'), field('photo', 'img')], 'article')], names(12));
gets('extract: pages with a Next button', '/next', [pages('#next')], names(15));
gets('extract: pages with a Next link', '/numbered', [pages('a.next')], names(10));
gets('extract: "Load more"', '/more', [pages('#more')], names(15));
gets('extract: endless scrolling that ends', '/infinite', [each()], names(90));
gets('extract: a list that keeps only visible rows', '/windowed', [each()], names(100));
gets('extract: rows from a slow request', '/slow', [each()], names(6));
gets('extract: after a search', '/search', [act('#q', { name: 'fill', text: 'shoes' }), act('#q', { name: 'press', key: 'Enter' }), each()], names(3));
gets('extract: after choosing a filter', '/filter', [act('#s', { name: 'select', options: ['few'] }), each()], names(2));
gets('extract: after opening something on each item', '/reveal', [each([inItem('button'), ...BOTH])], names(4));
gets('extract: behind a cookie banner', '/banner', [click('#ok', { optional: true }), click('#show'), each()], names(3));
gets('extract: after a confirm box', '/confirm', [click('#go', { dialogs: [{ accept: true }] }), each()], names(2));
gets('extract: after a hover menu', '/hover', [click('#go'), each()], names(2));
gets('extract: inside web components (shadow DOM)', '/shadow', [each()], names(6));
gets('extract: lists inside lists', '/nested', [each([each([field('name', '.n')], '.x', 'ol')], '.g')], names(6));
test('extract: a list inside an item that shows up late is that item\'s own', async () => {
  const stats = await run('/lateinner', [each([each([field('name', '.n')], '.x', 'ol')], '.g')]);
  assert.deepStrictEqual(column(stats), ['a1', 'b1']);
});
gets('extract: values of boxes and dropdowns', '/forms', [each(BOTH, 'tr')], ['P0']);

test('extract: behind a sign-in, with the password from the environment', async () => {
  const steps = [act('#u', { name: 'fill', text: 'ada' }), act('#w', { name: 'fill', text: '{{env:SHOP_PW}}' }), click('button'), each()];
  const stats = await run('/login', steps, {
    env: { SHOP_PW: 'pw-123456' }, security: { env: { SHOP_PW: [{ origin: base, anyField: true }] } },
  });
  assert.deepStrictEqual(column(stats), names(2));
});

test('extract: a downloaded file', async () => {
  const downloadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-'));
  const stats = await run('/download', [click('#dl', { download: true }), each()], { downloadsDir });
  assert.strictEqual(stats.downloads.length, 1);
});

test('extract: visit each item\'s own page and come back', async () => {
  const stats = await run('/detail', [each([
    field('name', '.n'),
    inItem('a', { opensDetail: true }),
    { kind: 'assert', scope: 'detail', selectors: ['#price'], check: { type: 'text-equals', value: '42' } },
    { kind: 'action', scope: 'page', selectors: [], action: { name: 'goBack' }, returnsToList: true },
  ])]);
  assert.deepStrictEqual(column(stats), names(3));
});

const ofPage = (key, selector, scope = 'page') => ({ kind: 'extract', key, scope, selectors: [selector] });
const OPEN_ITEM = [inItem('a', { opensDetail: true })];
const BACK = { kind: 'action', scope: 'page', selectors: [], action: { name: 'goBack' }, returnsToList: true };

test('extract: a value from each item\'s own page', async () => {
  const stats = await run('/detail', [each([field('name', '.n'), ...OPEN_ITEM, ofPage('who', '#who', 'detail'), ofPage('price', '#price', 'detail'), BACK])]);
  assert.deepStrictEqual(stats.records, names(3).map((name, i) => ({ name, who: `Item ${i}`, price: '42' })));
});

test('extract: a value of the page on every row', async () => {
  const stats = await run('/detail', [each([field('name', '.n'), ofPage('shop', '#shop')])]);
  assert.deepStrictEqual(stats.records, names(3).map((name) => ({ name, shop: 'Acme' })));
});

test('extract: a page with no list, one row', async () => {
  const stats = await run('/d?i=7', [ofPage('who', '#who'), ofPage('price', '#price')]);
  assert.deepStrictEqual(stats.records, [{ who: 'Item 7', price: '42' }]);
});

test('extract: a value of each page of a paged flow, one row per page', async () => {
  const stats = await run('/next', [pages('#next', [each(), ofPage('label', '#next')])]);
  const own = stats.records.filter((row) => 'label' in row);
  assert.strictEqual(own.length, stats.repeatIterations);
  assert.ok(own.every((row) => row.label === 'Next'));
  assert.strictEqual(stats.records.length - own.length, 15);
});

test('extract: a value from the item\'s own page that was not opened is empty and warned', async () => {
  const stats = await run('/detail', [each([field('name', '.n'), ofPage('who', '#who', 'detail')])]);
  assert.deepStrictEqual(stats.records.map((row) => row.who), [null, null, null]);
  assert.ok(stats.warnings.some((w) => w.type === 'extract-unresolved'));
});

// validating ----------------------------------------------------------------------
const check = (extra) => ({ kind: 'assert', scope: 'item', ...extra });

test('validate: a value on every item, leaving failures out', async () => {
  const stats = await run('/sale', [each([...BOTH, check({ check: { type: 'field', field: 'price', op: 'gte', value: '2' }, onFail: 'skip' })])]);
  assert.deepStrictEqual(column(stats), ['P2', 'P3']);
});

test('validate: an element on every item', async () => {
  const stats = await run('/sale', [each([...BOTH, check({
    relativeSelectors: ['s'], check: { type: 'count', op: 'eq', count: 0 }, onFail: 'warn', timeoutMs: 100,
  })])]);
  assert.strictEqual(stats.warnings.filter((w) => w.type === 'check-failed').length, 2);
});

test('validate: the page address and a minimum number of items', async () => {
  const stats = await run('/table', [{ kind: 'assert', check: { type: 'url', op: 'contains', value: '/table' } }, each(BOTH, 'tr', '#t', { minCount: 25 })]);
  assert.strictEqual(stats.records.length, 25);
});

// calling code ---------------------------------------------------------------------
test('call: when a check fails', async () => {
  const seen = [];
  await run('/sale', [each([...BOTH, check({
    check: { type: 'field', field: 'price', op: 'lt', value: '3' }, onFail: 'warn', call: 'alert',
  })])], { handlers: { alert: async (ctx) => { seen.push(ctx.fields.name); } } });
  assert.deepStrictEqual(seen, ['P3']);
});

test('call: for each item, only where something is on it', async () => {
  const seen = [];
  await run('/sale', [each([...BOTH, {
    kind: 'if', condition: { type: 'exists', relativeSelectors: ['s'], timeoutMs: 100 },
    then: [{ kind: 'call', scope: 'item', handler: 'flag' }],
  }])], { handlers: { flag: async (ctx) => { seen.push(ctx.fields.name); } } });
  assert.deepStrictEqual(seen, ['P1', 'P3']);
});

// known gaps ------------------------------------------------------------------------
test.todo('extract: a list inside an embedded frame (picking and reading inside iframes)');
test.todo('act: uploading a file');
test.todo('extract: rows added only by a timer need a Wait set by hand');
