// Lists that change while they are being read, and pages that give too few rows.
require('./helpers/temp-home');
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const { chromium } = require('playwright');

const { runFlow } = require('../src/interpret');
const { mergeWindow, parseStated } = require('../src/list-reader');
const { buildProfile, evaluateQuality } = require('../src/quality');

const NAMES = Array.from({ length: 30 }, (_, i) => `SYM${i}`);
const ROWS = NAMES.map((name, i) => `<tr><td class="s">${name}</td><td class="p">${i}</td></tr>`).join('');
const table = (script = '', rows = ROWS) => `<table><tbody id="t">${rows}</tbody></table><script>${script}</script>`;
const BUTTONS = NAMES.slice(0, 6)
  .map((name) => `<tr><td class="s">${name}</td><td><button>Open</button></td></tr>`).join('');

const PAGES = {
  '/gone-still': table(),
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
    const [path, query] = request.url.split('?');
    if (path === '/data') {
      // ?page=0.. feeds the endless list; without it, or from 1, the slow second half.
      const page = Number(query?.split('=')[1] ?? 1);
      const feed = request.headers.referer?.endsWith('/endless');
      setTimeout(() => response.end(feed ? Array.from({ length: 10 }, (_, i) => `<div class="r"><span class="s">SYM${page * 10 + i}</span></div>`).join('')
        : rowsFrom(10, 30)), page ? 1200 : 100);
      return;
    }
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

test('selectors only Playwright understands are read', async () => {
  assertWhole(await read('/gone-still', [field('name', 'td:has-text("SYM"):nth-child(1)'), field('price', '.p')]));
});

test('an unused Playwright-only fallback does not stop a changing table being copied', async () => {
  assertWhole(await read('/resort', [field('name', '.s', 'td:has-text("SYM"):nth-child(1)'), field('price', '.p')]));
});

test('a table re-rendering under such a selector is read whole or fails, never mixed', async () => {
  const body = [field('name', 'td:has-text("SYM"):nth-child(1)'), field('price', '.p')];
  const result = await read('/rerender', body).catch((err) => err);
  if (result instanceof Error) assert.strictEqual(result.code, 'LIST_INCOMPLETE');
  else if (!result.errors.length) assertWhole(result);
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

test('rows that look alike are each acted on, even when acting removes them', async () => {
  const stats = await read('/clickalike', [open]);
  assert.deepStrictEqual(stats.errors, []);
  assert.strictEqual(stats.foreachIterations, 6);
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

test('a list marked as differing in page size is not judged', () => {
  const marked = buildProfile([{ name: 'a' }], ['name'], { pageRows: { '0:': null } });
  assert.deepStrictEqual(evaluateQuality(marked, null).issues.filter((i) => i.code === 'short-page'), []);
});

// completeness -------------------------------------------------------------------------

const rowsFrom = (a, b) => Array.from({ length: b - a }, (_, i) => `<tr><td class="s">SYM${a + i}</td><td class="p">${a + i}</td></tr>`).join('');
const windowed = (extra = '') => `<div id="box" style="height:300px;overflow:auto"><div id="t" style="position:relative;height:6000px"></div></div>
<script>function draw(){const first=Math.floor(box.scrollTop/30);let h='';for(let i=first;i<Math.min(200,first+14);i++)h+='<div class="r" style="position:absolute;top:'+i*30+'px;height:30px"><span class="s">SYM'+i+'</span> <span class="p">'+i+'</span>${extra}</div>';t.innerHTML=h}
box.onscroll=()=>requestAnimationFrame(draw);draw()</script>`;

Object.assign(PAGES, {
  '/slowfetch': table("fetch('/data').then((r)=>r.text()).then((h)=>t.insertAdjacentHTML('beforeend',h))", rowsFrom(0, 10)),
  '/stated': `<p>Showing 1 to 30 of 30 entries</p>${table(`setTimeout(()=>t.insertAdjacentHTML('beforeend',\`${rowsFrom(10, 30)}\`),900)`, rowsFrom(0, 10))}`,
  '/statednever': `<p>Showing 1-30 of 90 results</p>${table('', rowsFrom(0, 10))}`,
  '/busy': `<div aria-busy="true">${table()}</div>`,
  '/lazy': `${table(`let n=30;addEventListener('scroll',()=>{if(n<90&&innerHeight+scrollY>=t.rows[n-1].offsetTop){const a=n;n+=30;setTimeout(()=>{for(let i=a;i<a+30;i++)t.insertAdjacentHTML('beforeend','<tr><td class="s">SYM'+i+'</td><td class="p">'+i+'</td></tr>')},100)}})`)}<div style="height:2000px"></div>`,
  '/windowed': windowed(),
  '/windowedclick': `${windowed(' <button>Open</button>')}<script>window.clicks=[];box.addEventListener('click',(e)=>{if(e.target.tagName==='BUTTON')clicks.push(e.target.parentElement.querySelector('.s').textContent)})</script>`,
});

const names = (n) => Array.from({ length: n }, (_, i) => `SYM${i}`);
async function readRows(route, body = both, itemSelector = 'tr', options = {}, step = {}) {
  const page = await browser.newPage();
  try {
    const stats = await runFlow({
      siteId: 'x',
      startUrl: base + route,
      steps: [{
        kind: 'foreach', parentSelectors: ['#t'], itemSelectors: [itemSelector], body, ...step,
      }],
    }, {
      page, resolveWaitMs: 4000, quietMs: 150, settleTimeoutMs: 5000, minDelayMs: 0, maxDelayMs: 0, ...options,
    });
    stats.clicked = await page.evaluate(() => window.clicks);
    return stats;
  } finally {
    await page.close();
  }
}
const outcome = (...args) => readRows(...args).then(
  (stats) => stats.errors.map((e) => `${e.type} ${e.message}`).join('; '),
  (err) => `${err.code} ${err.message}`,
);
const got = (stats) => stats.records.map((r) => r.name);

test('rows still being fetched are waited for', async () => {
  assert.deepStrictEqual(got(await readRows('/slowfetch')), names(30));
});

test('a list is waited for until it holds what the page says it shows', async () => {
  assert.deepStrictEqual(got(await readRows('/stated')), names(30));
});

test('a list that never reaches the stated count fails, unless told to ignore it', async () => {
  const short = { settleTimeoutMs: 1000 };
  assert.match(await outcome('/statednever', both, 'tr', short), /LIST_INCOMPLETE.*1-30 of 90.*statedCount/s);
  assert.deepStrictEqual(got(await readRows('/statednever', both, 'tr', short, { statedCount: 'ignore' })), names(10));
});

test('a list the page keeps marked busy fails', async () => {
  assert.match(await outcome('/busy', both, 'tr', { settleTimeoutMs: 800 }), /LIST_INCOMPLETE.*busy/s);
});

test('rows that load on scrolling are all read', async () => {
  assert.deepStrictEqual(got(await readRows('/lazy')), names(90));
});

test('scroll: false reads only what is there', async () => {
  assert.deepStrictEqual(got(await readRows('/lazy', both, 'tr', {}, { scroll: false })), names(30));
});

test('a list that keeps only visible rows is collected whole', async () => {
  const stats = await readRows('/windowed', both, '.r');
  assert.deepStrictEqual(got(stats), names(200));
  for (const row of stats.records) assert.strictEqual(row.name, `SYM${row.price}`);
});

test('every row of a list that keeps only visible rows can be clicked', async () => {
  const body = [field('name', '.s'), open, field('price', '.p')];
  const stats = await readRows('/windowedclick', body, '.r');
  assert.deepStrictEqual(stats.errors, []);
  assert.deepStrictEqual(got(stats), names(200));
  for (const row of stats.records) assert.strictEqual(row.name, `SYM${row.price}`);
  assert.deepStrictEqual(stats.clicked, names(200));
});

test('fields stay with the row that was clicked, though the click moves rows', async () => {
  const stats = await readRows('/clickmoves', [field('name', '.s'), open, field('price', '.s')]);
  assert.deepStrictEqual(stats.errors, []);
  for (const row of stats.records) assert.strictEqual(row.price, row.name);
  assert.strictEqual(new Set(got(stats)).size, 6);
});

test('late cells are waited for however slowly they arrive one by one', async () => {
  PAGES['/trickle'] = table(
    'let i=0;const c=document.querySelectorAll(".p");const k=setInterval(()=>{c[i].textContent=i;if(++i===c.length)clearInterval(k)},150)',
    ROWS.replace(/<td class="p">\d+<\/td>/g, '<td class="p"></td>'),
  );
  assertWhole(await readRows('/trickle', both, 'tr', { resolveWaitMs: 1000, settleTimeoutMs: 1000 }));
});

test('a scroll-only list with a field its rows lack is not waited out at every scroll', async () => {
  const started = Date.now();
  const stats = await readRows('/windowed', [...both, field('missing', '.nothing')], '.r', { resolveWaitMs: 2000 });
  assert.deepStrictEqual(got(stats), names(200));
  assert.ok(Date.now() - started < 45000, `took ${Date.now() - started}ms`);
});

test('a changing value does not make every later row slow to find', async () => {
  PAGES['/ticking'] = table(
    't.onclick=(e)=>{if(e.target.tagName==="BUTTON"){t.prepend(t.lastElementChild);for(const c of t.querySelectorAll(".p"))c.textContent=Math.random().toFixed(3)+" USD"}}',
    BUTTONS.replace(/<td><button>/g, '<td class="p">1 USD</td><td><button>'),
  );
  const started = Date.now();
  const stats = await readRows('/ticking', [...both, open]);
  assert.deepStrictEqual(got(stats), NAMES.slice(0, 6));
  assert.ok(Date.now() - started < 8000, `took ${Date.now() - started}ms`);
});

// found by review ------------------------------------------------------------------------

// A virtualiser that pads for the rows above by an estimate, with rows of differing heights.
const padded = (nameOf) => `<div id="box" style="height:300px;overflow:auto"><div id="t"></div></div><script>
const n=200,H=(i)=>i%3?30:55,name=${nameOf};let last=-1;
function draw(){const first=Math.max(0,Math.floor(box.scrollTop/40)-2);if(first===last)return;last=first;let h='';
for(let i=first;i<Math.min(n,first+14);i++)h+='<div class="r" style="height:'+H(i)+'px"><span class="s">'+name(i)+'</span></div>';
t.innerHTML=h;t.style.paddingTop=first*40+'px';t.style.paddingBottom=Math.max(0,n-first-14)*40+'px'}
box.onscroll=draw;draw()</script>`;
const pageWindow = (footer) => `<div style="height:100px"></div><div id="t" style="position:relative;height:6000px"></div><div style="height:${footer}px"></div>
<script>function draw(){const first=Math.max(0,Math.floor((scrollY-100)/30)-3);let h='';for(let i=first;i<Math.min(200,first+Math.ceil(innerHeight/30)+6);i++)h+='<div class="r" style="position:absolute;top:'+i*30+'px;height:30px"><span class="s">SYM'+i+'</span></div>';t.innerHTML=h}
addEventListener('scroll',draw);draw()</script>`;
const endless = `<div id="t"></div><div style="height:1200px">footer</div><script>let p=0,busy=false;async function add(){if(busy||p>=4)return;busy=true;const r=await fetch('/data?page='+p);t.insertAdjacentHTML('beforeend',(await r.text()));p++;busy=false}add();
addEventListener('scroll',()=>{if(innerHeight+scrollY>=document.body.scrollHeight-200)add()})</script>`;

Object.assign(PAGES, {
  '/padded': padded('(i)=>"SYM"+i'),
  '/paddedalike': padded('(i)=>i%2?"Coffee":"Tea"'),
  '/paddedmostly': padded('(i)=>i%17?"Coffee":"SYM"+i'),
  '/pagewindow': pageWindow(0),
  '/pagefooter': pageWindow(1500),
  '/bottom': `${windowed()}<script>box.scrollTop=6000;draw()</script>`,
  '/endless': endless,
  '/pinned': windowed().replace('let h=\'\';', 'let h=\'<div class="r" style="position:sticky;top:0;height:30px;background:#fff"><span class="s">HEAD</span></div>\';'),
  '/otherlist': `<ul id="t"><li>SYM0</li><li>SYM1</li></ul><p>Showing 1-25 of 90</p><div>${'<p>x</p>'.repeat(25)}</div>`,
  '/cv': table('', Array.from({ length: 60 }, (_, i) => `<tr style="display:block;content-visibility:auto;contain-intrinsic-size:30px;height:200px"><td class="s">SYM${i}</td></tr>`).join('')),
  // Re-renders and moves the clicked row to the end; two rows share a name.
  '/rotate': table(
    'window.clicks=[];t.onclick=(e)=>{if(e.target.tagName!=="BUTTON")return;const r=e.target.closest("tr");clicks.push(r.cells[0].textContent+r.cells[1].textContent);t.append(r);t.innerHTML=t.innerHTML}',
    ['Flat:1', 'Loft:2', 'Barn:3', 'Flat:4', 'Hut:5', 'Villa:6'].map((row) => `<tr><td class="s">${row.split(':')[0]}</td><td class="p">${row.split(':')[1]}</td><td><button>Open</button></td></tr>`).join(''),
  ),
  // The row's element is reused for the next task.
  '/reuse': table(
    't.onclick=(e)=>{if(e.target.tagName==="BUTTON")e.target.closest("tr").cells[0].textContent="Z"+Math.random()}',
    ['Alpha', 'Beta'].map((n) => `<tr><td class="s">${n}</td><td><button>Open</button></td></tr>`).join(''),
  ),
  '/nested': '<ul id="t"><li class="row"><div class="inner" style="height:90px;overflow:auto"><div style="position:relative;height:900px" class="sizer"></div></div></li></ul><script>const box=document.querySelector(".inner"),s=box.firstElementChild;function draw(){const first=Math.floor(box.scrollTop/30);let h="";for(let i=first;i<Math.min(30,first+5);i++)h+="<p style=\\"position:absolute;margin:0;height:30px;top:"+i*30+"px\\">SYM"+i+"</p>";s.innerHTML=h}box.onscroll=draw;draw()</script>',
});

for (const route of ['/padded', '/pagewindow', '/pagefooter', '/bottom']) {
  test(`a windowed list is collected whole: ${route}`, async () => {
    assert.deepStrictEqual(got(await readRows(route, [field('name', '.s')], '.r')), names(200));
  });
}

for (const route of ['/paddedalike', '/paddedmostly']) {
  test(`look-alike rows at uneven heights are all read or the run fails: ${route}`, async () => {
    const stats = await readRows(route, [field('name', '.s')], '.r');
    if (stats.errors.length) assert.strictEqual(stats.errors[0].type, 'LIST_INCOMPLETE');
    else assert.strictEqual(stats.records.length, 200);
  });
}

test('rows asked for page by page on scrolling are all waited for, footer or not', async () => {
  assert.deepStrictEqual(got(await readRows('/endless', [field('name', '.s')], '.r')), names(40));
});

test('rows the browser has not drawn yet are not read blank', async () => {
  assert.deepStrictEqual(got(await readRows('/cv', [field('name', '.s')])), names(60));
});

test('rows sharing a name are told apart by their other values when the list is rebuilt', async () => {
  const stats = await readRows('/rotate', [field('name', '.s'), field('price', '.p'), open]);
  assert.deepStrictEqual(stats.errors, []);
  const read = stats.records.map((r) => r.name + r.price);
  assert.deepStrictEqual([...read].sort(), ['Barn3', 'Flat1', 'Flat4', 'Hut5', 'Loft2', 'Villa6']);
  assert.deepStrictEqual(stats.clicked, read);
});

test('an element reused for another entry is not read as the same row', async () => {
  const stats = await readRows('/reuse', [open, field('name', '.s')], 'tr', { resolveWaitMs: 1500 });
  assert.deepStrictEqual(stats.errors.map((e) => e.type), ['LIST_CHANGED', 'LIST_CHANGED']);
});

test('a list inside a row that draws only some entries is collected', async () => {
  const stats = await readRows('/nested', [{
    kind: 'foreach', parentSelectors: ['.sizer'], itemSelectors: ['p'], body: [field('name', '')],
  }], '.row');
  assert.deepStrictEqual(got(stats).filter(Boolean), names(30));
});

test('a slow request is waited for although its address was asked for before', async () => {
  PAGES['/paged'] = table(
    "(async()=>{for(const p of [1,2,3]){const r=await fetch('/data?page='+p);const h=await r.text();if(p===3)t.insertAdjacentHTML('beforeend',h)}})()",
    rowsFrom(0, 10),
  );
  assert.deepStrictEqual(got(await readRows('/paged')), names(30));
});

// A row is matched to the rows before it only when there is one way to do it.
test('windows are joined only where there is exactly one way', () => {
  const at = (pos, text, index) => ({ pos, cross: 0, text, ...(index !== undefined && { index }) });
  const join = (a, b) => mergeWindow(a, b)?.map((r) => r.text).join('');
  // overlap by text and place
  assert.strictEqual(join([at(0, 'a'), at(1e1, 'b')], [at(1e1, 'b'), at(2e1, 'c')]), 'abc');
  // rows skipped
  assert.strictEqual(join([at(0, 'a'), at(10, 'b')], [at(50, 'f'), at(60, 'g')]), undefined);
  // look-alikes whose places have shifted allow several joins
  const same = [at(0, 'x'), at(10, 'x'), at(20, 'x')];
  assert.strictEqual(join(same, [at(105, 'x'), at(115, 'x')]), undefined);
  // look-alikes whose places hold are joined by place
  assert.strictEqual(join(same, [at(10, 'x'), at(20, 'x'), at(30, 'x')]), 'xxxx');
  // one look-alike in common proves nothing once places have shifted
  assert.strictEqual(join([at(0, 'a'), at(10, 'x')], [at(95, 'x'), at(105, 'x')]), undefined);
  // values that tick are joined by place, over more than one row
  assert.strictEqual(join([at(0, 'a1'), at(10, 'b1'), at(20, 'c1')], [at(10, 'b2'), at(20, 'c2'), at(30, 'd2')]), 'a1b2c2d2');
  assert.strictEqual(join([at(0, 'a1'), at(10, 'b1')], [at(10, 'b2'), at(20, 'c2')]), undefined);
  // numbered rows are joined by number, and a missing number is a gap
  assert.strictEqual(join([at(0, 'a', 1), at(0, 'b', 2)], [at(0, 'c', 3)]), 'abc');
  assert.strictEqual(join([at(0, 'a', 1)], [at(0, 'c', 3)]), undefined);
});

test('the stated count is found only when the nearby text says one thing', () => {
  assert.deepStrictEqual(parseStated('Showing 1 to 50 of 1,250 entries').map((s) => s.rows), [50]);
  assert.deepStrictEqual(parseStated('26-50 of 90 results').map((s) => s.rows), [25]);
  assert.deepStrictEqual(parseStated('Step 1 of 3, pages 2-4').length, 0);
  assert.strictEqual(parseStated('Showing 1-5 of 9 items. Showing 1-2 of 3 items').length, 2);
  const started = Date.now();
  parseStated(`showing ${'1'.repeat(80000)}`);
  assert.ok(Date.now() - started < 1000);
});

test('a row pinned above a windowed list does not stop it being collected', async () => {
  assert.deepStrictEqual(got(await readRows('/pinned', [field('name', '.s')], '.r')), ['HEAD', ...names(200)]);
});

test('a stated count that belongs to another list is ignored', async () => {
  assert.deepStrictEqual(got(await readRows('/otherlist', [field('name', '')], 'li', { settleTimeoutMs: 1000 })), names(2));
});
