// Dialogs, downloads, new tabs, hover menus, uploads and the run time limit: record each
// against a local server, then check what the replay actually did - "it did not fail" is
// not enough, since every one of these used to pass or fail without doing the thing.
const { sitesDir, recordSite, sitePaths } = require('./helpers/temp-sites');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { chromium } = require('playwright');

const { runFlow } = require('../src/interpret');
const { validateFlow } = require('../src/flow-validate');
const { safeFileName } = require('../src/browser-events');
const { play } = require('../index');
const { EXIT_CODE } = require('../src/constants');

const PAGES = {
  '/popup': '<a href="/popup2" target="_blank">Open report</a><button onclick="this.textContent=\'stayed\'">Stay</button>',
  '/popup2': '<button onclick="this.textContent=\'done\'">Load report</button>',
  '/dialog': '<button onclick="r.textContent = confirm(\'Proceed?\') ? \'YES\' : \'NO\'">Delete</button><p id="r">-</p>',
  '/prompt': '<button onclick="r.textContent = String(prompt(\'Your name\'))">Ask</button><p id="r">-</p>',
  '/download': '<a href="/file" download>Export CSV</a>',
  '/nodownload': '<a href="#none">Export CSV</a>',
  '/hover': '<style>#m{display:none}#nav:hover #m{display:block}</style><div id="nav"><span>Products</span>'
    + '<div id="m"><button onclick="document.title=\'picked\'">Pricing</button></div></div>',
  '/upload': '<label>Pick <input type="file"></label>',
  '/list': '<ul id="items" style="padding:24px;width:300px"><li class="item" style="padding:16px"><a href="/detail" target="_blank">One</a></li>'
    + '<li class="item" style="padding:16px"><a href="/detail" target="_blank">Two</a></li></ul><button>Next</button>',
  '/detail': '<button onclick="this.textContent=\'shown\'">Show</button>',
  '/wide': '<style>#full{display:none}@media(min-width:1400px){#full{display:block}}</style>'
    + '<div id="full"><button onclick="document.title=\'picked\'">Reports</button></div><p>x</p>',
  '/banner': '<button>Search</button><div class="cookie-wall" style="position:fixed;inset:0">we use cookies</div>',
  '/suggest': '<input aria-label="City" id="c"><div id="s"></div><script>c.addEventListener("keyup",()=>{'
    + 's.innerHTML=c.value.length>2?"<button onclick=\\"document.title=\'picked\'\\">Paris</button>":""})</script>',
  '/values': '<ul id="l"><li class="i"><input value="12.50"><select><option>EUR</option><option selected>USD</option></select>'
    + '<textarea>note</textarea><img alt="Red shoe" src="data:,"><input type="checkbox" checked>'
    + '<input type="password" value="hunter2"><svg><text>vector</text></svg></li></ul>',
  '/signin': '<form><input type="password"><button>Sign in</button></form>',
  // Results that are only slow: every keystroke starts the three second search over.
  '/slowsuggest': '<input aria-label="City" id="c"><div id="s"></div><script>let t;c.addEventListener("input",()=>{'
    + 'clearTimeout(t);s.innerHTML="";t=setTimeout(()=>{s.innerHTML="<button>Paris</button>"},3000)})</script>',
  '/freeze': '<button onclick="setTimeout(() => { for (;;) {} }, 0)">Freeze</button><button>After</button>',
};

let server;
const hits = {};
let base;
let browser;
test.before(async () => {
  server = http.createServer((request, response) => {
    if (request.url.startsWith('/flaky/')) {
      const key = request.url;
      hits[key] = (hits[key] || 0) + 1;
      const ok = key === '/flaky/recovers' && hits[key] > 2;
      if (key === '/flaky/drops' && hits[key] === 1) return request.socket.destroy();
      response.writeHead(ok || key === '/flaky/drops' ? 200 : 503, { 'content-type': 'text/html' });
      return response.end(ok || key === '/flaky/drops' ? '<button>Stay</button>' : 'busy');
    }
    if (request.url === '/file') {
      response.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="report.csv"' });
      return response.end('a,b\n1,2\n');
    }
    response.writeHead(PAGES[request.url] ? 200 : 404, { 'content-type': 'text/html' });
    return response.end(PAGES[request.url] || 'not found');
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

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'omnihop-events-'));

function record(siteId, route, drive) {
  return recordSite({
    siteId,
    url: base + route,
    headless: true,
    userDataDir: tmp(),
    drive: async (page, context) => {
      await drive(page, context);
      await page.waitForTimeout(500);
    },
  });
}

async function replay(flow, options = {}) {
  const context = await browser.newContext(options.context);
  const page = await context.newPage();
  try {
    const stats = await runFlow(flow, { page, resolveWaitMs: 3000, minDelayMs: 0, maxDelayMs: 0, ...options });
    return {
      stats,
      url: page.url(),
      title: await page.title().catch(() => null),
      text: options.read ? await page.locator(options.read).textContent() : null,
    };
  } finally {
    await context.close().catch(() => {});
  }
}

const click = (name, extra = {}) => ({
  kind: 'action', scope: 'page', selectors: [`text=${name}`], action: { name: 'click' }, ...extra,
});
const flowFor = (route, steps) => ({ siteId: 'x', startUrl: base + route, steps });
const types = (entries) => entries.map((e) => e.type);

test('a click that opens a new tab replays on the new address', async () => {
  const { flow } = await record('popup', '/popup', async (page, context) => {
    const [tab] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: 'Open report' }).click()]);
    await tab.waitForLoadState();
    await tab.waitForTimeout(500);
    await tab.getByRole('button', { name: 'Load report' }).click();
  });
  assert.strictEqual(flow.steps[0].opensTab, true);
  assert.deepStrictEqual(validateFlow(flow).errors, []);
  const result = await replay(flow, { read: 'button' });
  assert.deepStrictEqual(result.stats.errors, []);
  assert.strictEqual(result.url, `${base}/popup2`);
  assert.strictEqual(result.text, 'done');
});

test('going back to the first tab replays as going back a page', async () => {
  const { flow } = await record('popupback', '/popup', async (page, context) => {
    const [tab] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: 'Open report' }).click()]);
    await tab.waitForLoadState();
    await tab.waitForTimeout(500);
    await tab.getByRole('button', { name: 'Load report' }).click();
    await tab.waitForTimeout(300);
    await tab.close();
    await page.getByRole('button', { name: 'Stay' }).click();
  });
  assert.deepStrictEqual(flow.steps.map((s) => s.action.name), ['click', 'click', 'goBack', 'click']);
  const result = await replay(flow, { read: 'button' });
  assert.deepStrictEqual(result.stats.errors, []);
  assert.strictEqual(result.url, `${base}/popup`);
  assert.strictEqual(result.text, 'stayed');
});

test('closing an item tab does not turn its last step into "return to the list"', async () => {
  const { flow } = await record('itemtab', '/list', async (page, context) => {
    await page.getByRole('button', { name: 'playright:F:arm' }).click();
    const list = await page.locator('#items').boundingBox();
    await page.mouse.click(list.x + 6, list.y + 6);
    const item = await page.locator('.item').first().boundingBox();
    await page.mouse.click(item.x + item.width / 2, item.y + item.height / 2);
    const [tab] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: 'One' }).click()]);
    await tab.waitForLoadState();
    await tab.waitForTimeout(500);
    await tab.getByRole('button', { name: 'Show' }).click();
    await tab.waitForTimeout(300);
    await tab.close();
    await page.getByRole('button', { name: 'playright:F:close' }).click();
    await page.getByRole('button', { name: 'Next' }).click();
  });
  const [each, next] = flow.steps;
  assert.strictEqual(each.kind, 'foreach', JSON.stringify(flow.steps));
  assert.deepStrictEqual(each.body.map((s) => [!!s.opensDetail, !!s.returnsToList, !!s.opensTab]), [
    [true, false, false], [false, false, false],
  ]);
  assert.strictEqual(next.opensTab, undefined);
  assert.strictEqual(flow.steps.length, 2, 'no goBack step');
  const result = await replay(flow);
  assert.deepStrictEqual(result.stats.errors, []);
  assert.strictEqual(result.stats.steps.filter((s) => s.selector && /Show/.test(s.selector)).length, 2);
});

test('an accepted confirm() is recorded and accepted again on replay', async () => {
  const { flow } = await record('confirm', '/dialog', async (page) => {
    page.on('dialog', (dialog) => dialog.accept());
    await page.getByRole('button', { name: 'Delete' }).click();
  });
  assert.deepStrictEqual(flow.steps[0].dialogs, [{ accept: true }]);
  const result = await replay(flow, { read: '#r' });
  assert.strictEqual(result.text, 'YES');
  assert.deepStrictEqual(result.stats.warnings, []);
});

test('the text typed into a prompt() is replayed', async () => {
  const { flow } = await record('prompt', '/prompt', async (page) => {
    page.on('dialog', (dialog) => dialog.accept('Ada'));
    await page.getByRole('button', { name: 'Ask' }).click();
  });
  assert.deepStrictEqual(flow.steps[0].dialogs, [{ accept: true, text: 'Ada' }]);
  assert.strictEqual((await replay(flow, { read: '#r' })).text, 'Ada');
});

test('a confirm() the flow says nothing about is cancelled, and that is reported', async () => {
  const result = await replay(flowFor('/dialog', [click('Delete')]), { read: '#r' });
  assert.strictEqual(result.text, 'NO');
  assert.deepStrictEqual(types(result.stats.warnings), ['dialog-dismissed']);
});

test('a recorded dialog that no longer appears is reported', async () => {
  const result = await replay(flowFor('/popup', [click('Stay', { dialogs: [{ accept: true }] })]));
  assert.deepStrictEqual(types(result.stats.warnings), ['dialog-missing']);
});

test('a download is recorded and saved on replay', async () => {
  const { flow } = await record('download', '/download', async (page) => {
    await page.getByRole('link', { name: 'Export CSV' }).click();
    await page.waitForTimeout(500);
  });
  assert.strictEqual(flow.steps[0].download, true);
  const downloadsDir = tmp();
  const { stats } = await replay(flow, { downloadsDir });
  assert.deepStrictEqual(stats.errors, []);
  assert.deepStrictEqual(stats.downloads.map((d) => d.name), ['report.csv']);
  assert.strictEqual(fs.readFileSync(path.join(downloadsDir, 'report.csv'), 'utf8'), 'a,b\n1,2\n');
});

test('a step that should download and does not fails the run', async () => {
  const { stats } = await replay(flowFor('/nodownload', [click('Export CSV', { download: true, timeoutMs: 1500 })]));
  assert.deepStrictEqual(types(stats.errors), ['WAIT_TIMEOUT']);
});

test('play puts downloads in downloads/ only when the run passes', async () => {
  const dir = sitePaths('dl').dir;
  fs.mkdirSync(dir, { recursive: true });
  const write = (steps) => fs.writeFileSync(
    path.join(dir, 'flow.json'),
    JSON.stringify({ ...flowFor('/download', steps), siteId: 'dl', verified: true }),
  );
  write([click('Export CSV', { download: true })]);
  const passed = await play({ siteId: 'dl', sitesDir, headless: true });
  assert.strictEqual(passed.exitCode, 0);
  assert.deepStrictEqual(passed.downloads, [path.join(dir, 'downloads', 'report.csv')]);

  fs.writeFileSync(path.join(dir, 'downloads', 'report.csv'), 'previous');
  write([click('Export CSV', { download: true }), click('Not on this page', { timeoutMs: 500 })]);
  const failed = await play({ siteId: 'dl', sitesDir, headless: true });
  assert.notStrictEqual(failed.exitCode, 0);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'downloads', 'report.csv'), 'utf8'), 'previous');
  assert.match(failed.downloads[0], /downloads[/\\]rejected\./);
  assert.ok(!fs.readdirSync(path.join(dir, 'downloads')).some((name) => name.startsWith('.partial-')));
});

test('a download name from the server cannot leave the folder', () => {
  assert.strictEqual(safeFileName('../../etc/passwd'), 'passwd');
  assert.strictEqual(safeFileName('..\\..\\evil.exe'), 'evil.exe');
  assert.strictEqual(safeFileName('.bashrc'), 'bashrc');
  assert.strictEqual(safeFileName('..'), 'download');
});

test('an item of a hover menu can be clicked', async () => {
  const { flow } = await record('hover', '/hover', async (page) => {
    await page.getByText('Products').hover();
    await page.getByRole('button', { name: 'Pricing' }).click();
  });
  const result = await replay(flow);
  assert.deepStrictEqual(result.stats.errors, []);
  assert.strictEqual(result.title, 'picked');
  assert.deepStrictEqual(types(result.stats.warnings), ['revealed-by-hover']);
});

test('choosing a file warns while recording', async () => {
  const file = path.join(tmp(), 'up.txt');
  fs.writeFileSync(file, 'x');
  const { warnings } = await record('upload', '/upload', async (page) => {
    await page.locator('input[type=file]').setInputFiles(file);
  });
  assert.ok(types(warnings).includes('upload-unsupported'), JSON.stringify(warnings));
});

test('a frozen page is stopped at the time limit, publishing nothing', async () => {
  const dir = sitePaths('freeze').dir;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'flow.json'), JSON.stringify({
    ...flowFor('/freeze', [click('Freeze'), click('After')]), siteId: 'freeze', verified: true,
  }));
  const started = Date.now();
  const result = await play({ siteId: 'freeze', sitesDir, headless: true, maxRunMs: 4000 });
  assert.strictEqual(result.exitCode, EXIT_CODE.ABORTED, JSON.stringify(result.reasons));
  assert.match(result.stats.aborted, /took longer than 4000ms/);
  assert.ok(Date.now() - started < 30000, `took ${Date.now() - started}ms`);
  assert.ok(!fs.existsSync(path.join(dir, '.run.lock')), 'the site lock is released');
});

test('a page that is briefly unavailable is loaded again', async () => {
  const { stats } = await replay(flowFor('/flaky/recovers', [click('Stay')]), { retryDelayMs: 10 });
  assert.deepStrictEqual(stats.errors, []);
  assert.deepStrictEqual(types(stats.warnings), ['page-retry', 'page-retry']);
});

test('a dropped connection is retried', async () => {
  const { stats } = await replay(flowFor('/flaky/drops', [click('Stay')]), { retryDelayMs: 10 });
  assert.deepStrictEqual(stats.errors, []);
  assert.ok(hits['/flaky/drops'] >= 2);
});

test('a page that stays unavailable is named as the reason', async () => {
  const { stats } = await replay(
    flowFor('/flaky/down', [click('Stay', { timeoutMs: 300 })]),
    { retryDelayMs: 10 },
  );
  assert.strictEqual(hits['/flaky/down'], 3);
  assert.deepStrictEqual(types(stats.warnings), ['page-retry', 'page-retry', 'page-error-status']);
  assert.strictEqual(stats.errors.length, 1);
});

test('a browser closed part way through does not pass', async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  setTimeout(() => page.close(), 700);
  const stats = await runFlow(flowFor('/popup', [click('Stay', { pauseMs: 1500 })]), { page, minDelayMs: 0, maxDelayMs: 0 });
  await context.close();
  assert.match(stats.aborted, /browser was closed/);
});

test('a play told to stop exits at once, publishing nothing and holding no lock', async () => {
  const dir = sitePaths('stop').dir;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'flow.json'), JSON.stringify({
    ...flowFor('/popup', [click('Stay', { pauseMs: 30000 })]), siteId: 'stop', verified: true,
  }));
  const child = spawn(process.execPath, [
    path.join(__dirname, '..', 'src', 'cli.js'), 'play', '--id=stop', `--sites-dir=${sitesDir}`, '--headless',
  ]);
  const exited = new Promise((resolve) => child.on('exit', resolve));
  // The lock appears once the run has started.
  while (!fs.existsSync(path.join(dir, '.run.lock'))) await new Promise((resolve) => setTimeout(resolve, 50));
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const sent = Date.now();
  child.kill('SIGTERM');
  assert.strictEqual(await exited, 143);
  assert.ok(Date.now() - sent < 10000);
  assert.ok(!fs.existsSync(path.join(dir, '.run.lock')));
  assert.ok(!fs.existsSync(path.join(dir, 'fingerprint.json')));
});

test('the window size of a recording is kept and used to replay it', async () => {
  const { flow } = await recordSite({
    siteId: 'wide',
    url: `${base}/wide`,
    headless: true,
    viewport: { width: 1600, height: 900 },
    userDataDir: tmp(),
    drive: async (page) => {
      await page.getByRole('button', { name: 'Reports' }).click();
      await page.waitForTimeout(500);
    },
  });
  assert.deepStrictEqual(flow.viewport, { width: 1600, height: 900 });
  // runFlow launching its own browser.
  const stats = await runFlow(flow, { resolveWaitMs: 3000 });
  assert.deepStrictEqual(stats.errors, []);
  // A configured size wins.
  const narrow = await runFlow(
    { ...flow, steps: flow.steps.map((s) => ({ ...s, timeoutMs: 500 })) },
    { browser: { viewport: { width: 800, height: 600 } } },
  );
  assert.strictEqual(narrow.errors.length, 1);
});

test('a covered button names what is covering it', async () => {
  const { stats } = await replay(flowFor('/banner', [click('Search', { timeoutMs: 1500 })]));
  assert.match(stats.errors[0].message, /cookie-wall.*is covering it/);
});

test('suggestions that need real typing are brought up by typing again', async () => {
  const fill = {
    kind: 'action', scope: 'page', selectors: ['#c'], action: { name: 'fill', text: 'Par' },
  };
  const result = await replay(flowFor('/suggest', [fill, click('Paris')]));
  assert.deepStrictEqual(result.stats.errors, []);
  assert.strictEqual(result.title, 'picked');
  assert.deepStrictEqual(types(result.stats.warnings), ['retyped']);
});

test('recording again keeps the earlier file, its tags and its settings', async () => {
  const drive = async (page) => page.getByRole('button', { name: 'Stay' }).click();
  await record('again', '/popup', drive);
  const file = sitePaths('again').flow;
  const first = {
    ...JSON.parse(fs.readFileSync(file, 'utf8')),
    tags: ['daily'], config: { timeouts: { settleMs: 20000 } }, requiresHeaded: true, requiresHeadedSetByUser: true,
  };
  fs.writeFileSync(file, JSON.stringify(first));

  // Nothing captured: nothing is replaced.
  await record('again', '/popup', async () => {});
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), first);

  const { flow } = await record('again', '/popup', drive);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const key of ['tags', 'config', 'requiresHeaded', 'requiresHeadedSetByUser']) {
    assert.deepStrictEqual(saved[key], first[key], key);
    assert.deepStrictEqual(flow[key], first[key], key);
  }
  const backup = path.join(path.dirname(file), 'flow.previous.json');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(backup, 'utf8')), first);
});

test('a tagged batch does not pass over a flow it cannot read', async () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'broken'));
  fs.writeFileSync(path.join(root, 'broken', 'flow.json'), '{ not json');
  const child = spawn(process.execPath, [
    path.join(__dirname, '..', 'src', 'cli.js'), 'run', '--all', '--tag=daily', `--sites-dir=${root}`,
  ]);
  let output = '';
  child.stdout.on('data', (data) => { output += data; });
  child.stderr.on('data', (data) => { output += data; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.strictEqual(code, 1, output);
  assert.match(output, /broken: exit=1/);
});

test('fields read what is shown in boxes, dropdowns and pictures, never passwords', async () => {
  const field = (key, selector) => ({ kind: 'extract', key, relativeSelectors: [selector] });
  const { stats } = await replay(flowFor('/values', [{
    kind: 'foreach',
    parentSelectors: ['#l'],
    itemSelectors: ['li.i'],
    body: [
      field('box', 'input:not([type])'), field('choice', 'select'), field('note', 'textarea'), field('picture', 'img'),
      field('ticked', 'input[type=checkbox]'), field('secret', 'input[type=password]'), field('drawing', 'svg text'),
    ],
  }]), { quietMs: 100 });
  assert.deepStrictEqual({ ...stats.records[0] }, {
    box: '12.50', choice: 'USD', note: 'note', picture: 'Red shoe', ticked: 'true', secret: '', drawing: 'vector',
  });
});

test('a missing element on a sign-in page says the login may have expired', async () => {
  const { stats } = await replay(flowFor('/signin', [click('My reports', { timeoutMs: 500 })]));
  assert.match(stats.errors[0].message, /sign-in form/);
});

test('typing again does not cost slow suggestions their wait', async () => {
  const fill = {
    kind: 'action', scope: 'page', selectors: ['#c'], action: { name: 'fill', text: 'Par' },
  };
  const { stats } = await replay(flowFor('/slowsuggest', [fill, click('Paris', { timeoutMs: 4000 })]));
  assert.deepStrictEqual(stats.errors, []);
});
