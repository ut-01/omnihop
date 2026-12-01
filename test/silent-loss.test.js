// Runs that used to exit 0 with lost or wrong data. Each test replays a flow against a local
// listing site, breaks the site the way a real one breaks, and expects a non-zero exit.
const { serve } = require('./helpers/http-site');
const { recordSite } = require('./helpers/temp-sites');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const { play, verify, accept } = require('../index');
const { buildFlow } = require('../src/ir');
const { runHandler } = require('../src/handlers');
const { createSecretRegistry } = require('../src/secrets');
const { validateFlow } = require('../src/flow-validate');
const { loadConfig } = require('../src/config');
const { EXIT_CODE } = require('../src/constants');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const PAGES = 3;
const NAMES = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'];

// One card per name. `mode` is what is currently broken.
function listing(p, mode) {
  const cards = NAMES.slice(0, mode.rows ?? NAMES.length).map((name, i) => {
    const price = mode.noPriceOn?.includes(i) || mode.noPrice ? ''
      : ` <span class="${mode.renamePrice ? 'cost' : 'price'}">$${p}${i}.00</span>`;
    const sale = i % 2 === 0 ? ` <span class="${mode.renameSale ? 'promo' : 'sale'}">-1${i}%</span>` : '';
    const extra = mode.extraLink ? '<a href="#">Save job</a> ' : '';
    return `<li class="card">${extra}<a class="card-link" href="#j${p}${i}">${name} ${p}</a>${price}${sale}</li>`;
  });
  const next = p < (mode.pages ?? PAGES) ? `<a id="next" href="/list?p=${p + 1}">Next Page</a>` : '';
  const list = mode.brokenOn === p ? '<p>Something went wrong</p>' : `<ul id="results">${cards.join('')}</ul>`;
  return `<!doctype html><meta charset="utf-8"><h1>Open roles</h1>${list}${next}`;
}

const extract = (key, ...relativeSelectors) => ({ kind: 'extract', key, relativeSelectors });
const cards = (...body) => ({
  kind: 'foreach', parentSelectors: ['#results'], itemSelectors: ['li.card'], body,
});
const nextClick = () => ({
  kind: 'action', scope: 'page', selectors: ['#next'], action: { name: 'click' },
});
const paged = (list, advance = nextClick(), extra = {}) => ({
  kind: 'repeat', times: 5, untilGone: '#next', body: [list, advance], ...extra,
});
const TITLE = () => extract('Title', 'a.card-link');
const PRICE = () => extract('Price', 'span.price', 'span:nth-child(2)');
const saleIf = (expect, ...selectors) => ({
  kind: 'if',
  ...(expect && { expect }),
  condition: { type: 'exists', relativeSelectors: ['span.sale'], timeoutMs: 100 },
  then: [extract('Discount', ...(selectors.length ? selectors : ['span.sale']))],
});

async function withSite(steps, fn) {
  const state = { mode: {} };
  const server = await serve({
    '/list': (req, res) => {
      const p = Number(new URL(req.url, 'http://h').searchParams.get('p')) || 1;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(listing(p, state.mode));
    },
  });
  const sitesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihop-loss-'));
  const dir = path.join(sitesDir, 'jobs');
  fs.mkdirSync(dir);
  const flow = {
    siteId: 'jobs',
    startUrl: server.url('/list?p=1'),
    verified: true,
    requiresHeaded: false,
    config: { timeouts: { resolveWaitMs: 400, quietMs: 100, settleMs: 1500 }, delays: { minMs: 0, maxMs: 0 } },
    steps,
  };
  fs.writeFileSync(path.join(dir, 'flow.json'), JSON.stringify(flow, null, 2));
  const common = { siteId: 'jobs', sitesDir, headless: true };
  const file = (name) => path.join(dir, name);
  const site = {
    sitesDir,
    dir,
    file,
    read: (name) => fs.readFileSync(file(name), 'utf8'),
    run: (mode = {}, extra = {}) => {
      state.mode = mode;
      return play({ ...common, ...extra });
    },
    check: (mode = {}, extra = {}) => {
      state.mode = mode;
      return verify({ ...common, requiresHeaded: false, ...extra });
    },
    accept: () => accept({ siteId: 'jobs', sitesDir }),
  };
  try {
    await fn(site);
  } finally {
    await server.close();
    fs.rmSync(sitesDir, { recursive: true, force: true });
  }
}

const codes = (result) => result.quality.issues.filter((i) => i.severity === 'FAIL').map((i) => i.code);

// A good run, then a broken one: non-zero, nothing published, baseline untouched.
async function rejects(site, mode, code, exitCode = EXIT_CODE.DATA_SUSPECT) {
  const output = site.read('output.csv');
  const baseline = site.read('fingerprint.json');
  const result = await site.run(mode);
  assert.strictEqual(result.exitCode, exitCode, `${JSON.stringify(mode)}: ${result.reasons.join('; ')}`);
  if (code) assert.ok(codes(result).includes(code), `expected ${code}, got ${JSON.stringify(result.quality.issues)}`);
  assert.strictEqual(site.read('output.csv'), output);
  assert.strictEqual(site.read('fingerprint.json'), baseline);
  return result;
}

const passes = async (site, mode = {}) => {
  const result = await site.run(mode);
  assert.strictEqual(result.exitCode, 0, result.reasons.join('; '));
  return result;
};

// 1. fallbacks that publish another element ------------------------------------------

test('a field that falls back to a positional selector is suspect, until accepted', () => withSite(
  [paged(cards(TITLE(), PRICE()))],
  async (site) => {
    await passes(site);
    const result = await rejects(site, { noPrice: true }, 'field-positional-fallback');
    assert.match(result.reasons.join(' '), /"Price".*span:nth-child\(2\)/);
    assert.strictEqual((await site.check({ noPrice: true })).ok, false);
    await site.run({ noPrice: true });
    await site.accept();
    await passes(site, { noPrice: true });
  }
));

test('a positional fallback on only some rows is suspect on the first run too', () => withSite(
  [paged(cards(TITLE(), PRICE()))],
  async (site) => {
    const result = await site.run({ noPriceOn: [0] });
    assert.strictEqual(result.exitCode, EXIT_CODE.DATA_SUSPECT);
    assert.ok(codes(result).includes('field-positional-fallback'));
  }
));

test('a field resolving by fallback on some rows and not at all on others is suspect', () => withSite(
  [paged(cards(TITLE(), extract('Price', 'span.price', 'span.cost')))],
  async (site) => {
    await passes(site);
    // Every row by the same named fallback is a rename the run survives.
    await passes(site, { renamePrice: true });
    await rejects(site, { renamePrice: true, noPriceOn: [1] }, 'field-mixed-fallback');
  }
));

test('a recorded flow whose primary selector is positional keeps passing', () => withSite(
  [paged(cards(TITLE(), extract('Price', 'span:nth-child(2)', 'li > span')))],
  async (site) => {
    await passes(site);
    await passes(site);
    assert.match(site.read('output.csv'), /Echo 3,\$34\.00/);
  }
));

// 2. ambiguous primary selectors -----------------------------------------------------

test('an ambiguous primary field selector yields to a unique candidate', () => withSite(
  [paged(cards(extract('Title', 'a', 'a.card-link')))],
  async (site) => {
    await passes(site);
    const before = site.read('output.csv');
    await passes(site, { extraLink: true });
    assert.strictEqual(site.read('output.csv'), before);
  }
));

test('ambiguity that changes what a field reads is suspect', () => withSite(
  [paged(cards(extract('Title', 'a')))],
  async (site) => {
    await passes(site);
    await rejects(site, { extraLink: true }, 'field-ambiguous');
  }
));

test('a fallback on some rows counts even when the rows without the field are dropped', () => withSite(
  [paged(cards(extract('Price', 'span.price', 'span.cost')))],
  async (site) => {
    await passes(site);
    await rejects(site, { renamePrice: true, noPriceOn: [1] }, 'field-mixed-fallback');
  }
));

test('several matches that all read the same are not suspect', () => withSite(
  [paged(cards(TITLE(), extract('Same', 'a, li > a:first-of-type, a.card-link')))],
  async (site) => {
    await passes(site);
  }
));

const marker = (name) => ({ name: 'click', selector: `internal:role=button[name="playright:${name}"i]` });
const fieldLog = (event) => buildFlow({
  siteId: 's',
  url: 'u',
  actionLog: [marker('F:arm'), marker('field:pick:Title'), marker('F:close')].map((action) => ({ action, url: 'u' })),
  overlayEvents: [
    { type: 'F', phase: 'scope', parents: ['#results'], items: ['li.card'], count: 5 },
    { type: 'field', phase: 'pick', key: 'Title', ...event },
  ],
}).flow.steps[0].body[0].relativeSelectors;

const match = (selector, covered, ambiguous = false) => ({ selector, covered, ambiguous });

test('recording ranks item-unique, named field selectors first and drops positional ones', () => {
  assert.deepStrictEqual(fieldLog({
    rel: ['a', 'a.card-link', 'a:nth-child(1)'],
    items: 5,
    matches: [match('a', 5, true), match('a.card-link', 5), match('a:nth-child(1)', 5, true)],
  }), ['a.card-link']);
});

test('recording keeps positional field selectors when nothing names the element', () => {
  assert.deepStrictEqual(fieldLog({
    rel: ['td:nth-child(2)', 'tr > td'],
    items: 5,
    matches: [match('td:nth-child(2)', 5), match('tr > td', 5, true)],
  }), ['td:nth-child(2)', 'tr > td']);
  // A name only a few items carry cannot replace the positional one, but still ranks first.
  assert.deepStrictEqual(fieldLog({
    rel: ['span.badge', 'span:nth-child(3)'],
    items: 5,
    matches: [match('span.badge', 1), match('span:nth-child(3)', 5)],
  }), ['span.badge', 'span:nth-child(3)']);
});

test('a driven recording saves field selectors that name one element in every item', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihop-rec-'));
  const page = path.join(dir, 'list.html');
  const card = (n, price, extra = '') => `<li class="card" style="padding:8px">${extra}`
    + `<a class="card-link" href="#j${n}">Job ${n}</a> ${price ? `<span class="price">$${n}0</span>` : ''} <span>-1${n}%</span></li>`;
  // The picked card has everything; another has a second link, another no price.
  fs.writeFileSync(page, '<!doctype html><meta charset="utf-8"><ul id="results" style="padding:24px">'
    + `${card(1, true)}${card(2, true, '<a href="#">Save job</a> ')}${card(3, false)}${card(4, true)}</ul>`);
  const drive = async (tab) => {
    const mark = (name) => tab.getByRole('button', { name: `playright:${name}`, exact: true });
    const at = async (selector, corner) => {
      const box = await tab.locator(selector).first().boundingBox();
      await tab.mouse.click(box.x + (corner ? 6 : box.width / 2), box.y + (corner ? 6 : box.height / 2));
    };
    await mark('F:arm').click();
    await at('#results', true);
    await at('#results li.card');
    for (const [key, selector] of [['Title', '#results a.card-link'], ['Price', '#results span.price']]) {
      await mark('field:add').click();
      await tab.getByPlaceholder('Field name').fill(key);
      await mark(`field:pick:${key}`).click();
      await at(selector);
    }
    await mark('F:close').click();
  };
  const { flow } = await recordSite({
    siteId: 'ranked', url: pathToFileURL(page).href, drive, headless: true, viewport: { width: 1280, height: 900 },
  });
  const [title, price] = flow.steps.find((s) => s.kind === 'foreach').body;
  assert.deepStrictEqual(title.relativeSelectors, ['a.card-link']);
  assert.deepStrictEqual(price.relativeSelectors, ['span.price']);
  fs.rmSync(dir, { recursive: true, force: true });
});

// 3 and 4. a broken `if` -------------------------------------------------------------

test('a conditional field that had data and never appears again is suspect', () => withSite(
  [paged(cards(TITLE(), saleIf()))],
  async (site) => {
    await passes(site);
    const result = await rejects(site, { renameSale: true }, 'field-vanished');
    assert.ok(codes(result).includes('branch-vanished'));
    // The baseline holds until someone accepts.
    await rejects(site, { renameSale: true }, 'branch-vanished');
    await site.accept();
    await passes(site, { renameSale: true });
  }
));

test('"may-be-false" lets an occasional branch go unused', () => withSite(
  [paged(cards(TITLE(), saleIf('may-be-false')))],
  async (site) => {
    await passes(site);
    await passes(site, { renameSale: true });
  }
));

test('"usually-true" that was false every time fails, even without a baseline', () => withSite(
  [paged(cards(TITLE(), saleIf('usually-true')))],
  async (site) => {
    const first = await site.run({ renameSale: true });
    assert.strictEqual(first.exitCode, EXIT_CODE.DATA_SUSPECT);
    assert.ok(codes(first).includes('expect-never-true'));
    assert.strictEqual((await site.check({ renameSale: true })).ok, false);
    // False some of the time is what "usually" allows, run after run.
    await passes(site);
    await passes(site);
  }
));

test('validate accepts "may-be-false" and nothing else new', () => {
  const flow = (expect) => ({ siteId: 's', steps: [cards(saleIf(expect))] });
  const errors = (expect) => validateFlow(flow(expect)).errors.filter((e) => /expect/.test(e));
  assert.deepStrictEqual(errors('may-be-false'), []);
  assert.strictEqual(errors('sometimes').length, 1);
});

const listIf = (expect) => ({
  kind: 'if',
  ...(expect && { expect }),
  condition: { type: 'exists', selector: '#results', timeoutMs: 300 },
  then: [cards(TITLE())],
});

for (const broken of [1, 2, 3]) {
  test(`an if around a list does not hide a broken page ${broken}`, () => withSite(
    [paged(listIf())],
    async (site) => {
      await passes(site);
      await rejects(site, { brokenOn: broken }, 'branch-list-skipped');
    }
  ));
}

test('an if around a list that never ran is suspect; "may-be-false" opts out of the gate', () => withSite(
  [paged(listIf('may-be-false'))],
  async (site) => {
    await passes(site);
    const result = await passes(site, { brokenOn: 3 });
    assert.ok(result.quality.issues.some((i) => i.severity === 'WARN' && i.code === 'row-drop-warning'));
  }
));

// 5. an advance click inside an if ----------------------------------------------------

const guardedClick = (selector = '.pager') => ({
  kind: 'if', condition: { type: 'exists', selector, timeoutMs: 100 }, then: [nextClick()],
});

test('an advance skipped by its if while the control is enabled is page-turn-failed', () => withSite(
  [paged(cards(TITLE()), guardedClick())],
  async (site) => {
    const result = await site.run();
    assert.strictEqual(result.exitCode, EXIT_CODE.ABORTED, result.reasons.join('; '));
    assert.match(result.reasons.join(' '), /page-turn-failed/);
    assert.ok(!fs.existsSync(site.file('output.csv')));
    const checked = await site.check();
    assert.strictEqual(checked.ok, false);
    assert.match(checked.reasons.join(' '), /advance/);
  }
));

test('allowNoopAdvance allows the skipped advance in play, but verify still wants it to run once', () => withSite(
  [paged(cards(TITLE()), guardedClick(), { allowNoopAdvance: true })],
  async (site) => {
    const result = await passes(site);
    assert.strictEqual(result.exitCode, 0);
    const checked = await site.check();
    assert.strictEqual(checked.ok, false);
    assert.match(checked.reasons.join(' '), /advance.*never ran/);
  }
));

test('a guarded advance whose condition holds pages to the end', () => withSite(
  [paged(cards(TITLE()), guardedClick('#next'))],
  async (site) => {
    await passes(site);
    assert.match(site.read('output.csv'), /Echo 3/);
    assert.strictEqual((await site.check()).ok, true);
  }
));

// 6. stray rejections in handlers -----------------------------------------------------

const HANDLERS = `module.exports = {
  async rejects() {
    setTimeout(() => { Promise.reject(new Error('stray rejection')); }, 0);
    await new Promise((r) => setTimeout(r, 100));
  },
  async throws() {
    setTimeout(() => { throw new Error('stray throw'); }, 0);
    await new Promise((r) => setTimeout(r, 100));
  },
  async hangs() {
    setTimeout(() => { Promise.reject(new Error('stray rejection')); }, 0);
    await new Promise(() => {});
  },
  async late() {
    setTimeout(() => { Promise.reject(new Error('late rejection')); }, 30);
  },
  // Fires once the run is over; the pending timer keeps the process alive until then.
  async afterwards() {
    setTimeout(() => { Promise.reject(new Error('very late rejection')); }, 1500);
  },
};
`;
const call = (handler) => ({ kind: 'call', handler });
const handlers = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihop-handlers-'));
  fs.writeFileSync(path.join(dir, 'handlers.js'), HANDLERS);
  return path.join(dir, 'handlers.js');
};

const cli = (args, cwd) => new Promise((resolve) => {
  execFile(process.execPath, [CLI, ...args], { cwd }, (err, stdout, stderr) => {
    resolve({ status: err ? err.code : 0, output: stdout + stderr });
  });
});

const playCli = (site) => cli(
  ['play', `--id=jobs`, `--sites-dir=${site.sitesDir}`, '--headless=true', `--handlers=${handlers()}`], site.sitesDir
);

// Child processes: the test runner traps stray errors itself, a real run must too.
for (const name of ['rejects', 'throws', 'hangs']) {
  test(`a stray error while a handler runs (${name}) is a handler failure`, () => withSite(
    [paged(cards(TITLE())), call(name)],
    async (site) => {
      const { status, output } = await playCli(site);
      assert.strictEqual(status, EXIT_CODE.HANDLER_FAILED, output);
      assert.match(output, /left a stray error nothing caught: stray/);
      assert.ok(!fs.existsSync(site.file('output.csv')));
    }
  ));
}

test('a stray error arriving after its handler returned still fails the run', () => withSite(
  [call('late'), paged(cards(TITLE()))],
  async (site) => {
    const { status, output } = await playCli(site);
    assert.strictEqual(status, EXIT_CODE.HANDLER_FAILED, output);
    assert.match(output, /late rejection/);
    assert.ok(!fs.existsSync(site.file('output.csv')));
  }
));

test('a stray error arriving after the run ended still fails the process', () => withSite(
  [paged(cards(TITLE())), call('afterwards')],
  async (site) => {
    const { status, output } = await playCli(site);
    assert.strictEqual(status, EXIT_CODE.HANDLER_FAILED, output);
    assert.match(output, /after its run had ended/);
  }
));

test('run --all keeps going after one site\'s handler leaves a stray rejection', () => withSite(
  [cards(TITLE())],
  async (site) => {
    const flow = JSON.parse(site.read('flow.json'));
    const add = (id, extra) => {
      fs.mkdirSync(path.join(site.sitesDir, id));
      fs.writeFileSync(path.join(site.sitesDir, id, 'flow.json'),
        JSON.stringify({ ...flow, siteId: id, steps: [...flow.steps, ...extra] }));
    };
    add('a-stray', [call('rejects')]);
    add('z-ok', []);
    const { status, output } = await cli(
      ['run', '--all', `--sites-dir=${site.sitesDir}`, `--handlers=${handlers()}`], site.sitesDir
    );
    assert.strictEqual(status, 1, output);
    assert.match(output, /a-stray: exit=17/);
    assert.match(output, /z-ok: exit=0/);
    assert.match(output, /2\/3 site\(s\) succeeded/);
  }
));

test('a rejection nothing to do with a handler still ends the process', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihop-trap-'));
  const script = path.join(dir, 's.js');
  const src = JSON.stringify(path.join(__dirname, '..', 'src', 'handlers'));
  fs.writeFileSync(script, `
    const { createStrayTrap } = require(${src});
    const trap = createStrayTrap();
    trap.run({ name: 'h', stepPath: '0:' }, async () => {}).then(() => {
      Promise.reject(new Error('someone elses'));
      setTimeout(() => process.exit(0), 100);
    });
  `);
  const status = await new Promise((resolve) => {
    execFile(process.execPath, [script], (err, out, errOut) => resolve({ code: err?.code ?? 0, errOut }));
  });
  assert.notStrictEqual(status.code, 0);
  assert.match(status.errOut, /someone elses/);
});

// 7. half the data lost ----------------------------------------------------------------

test('fewer pages than the last good run is suspect, within a configurable limit', () => withSite(
  [paged(cards(TITLE()))],
  async (site) => {
    await passes(site);
    await rejects(site, { pages: 2 }, 'page-drop');
    const allowed = await site.run({ pages: 2 }, { maxIterationDropRatio: 0.5 });
    assert.strictEqual(allowed.exitCode, 0, allowed.reasons.join('; '));
  }
));

test('pages that all get shorter are suspect, however small the loss', () => withSite(
  [paged(cards(TITLE()))],
  async (site) => {
    await passes(site);
    const result = await site.run({ rows: 4 });
    assert.strictEqual(result.exitCode, 15, result.reasons.join('; '));
    assert.match(result.reasons.join('; '), /page 1 had 4, page 2 had 4 row\(s\); earlier good runs had 5/);
    const warning = result.quality.issues.find((i) => i.code === 'row-drop-warning');
    assert.match(warning.message, /15 -> 12/);
  }
));

test('quality.maxIterationDropRatio has a default and is validated', () => {
  const load = (quality) => loadConfig({ cwd: os.tmpdir(), searchUp: false, env: {}, cliOverrides: { quality } });
  assert.strictEqual(load({}).quality.maxIterationDropRatio, 0.25);
  assert.throws(() => load({ maxIterationDropRatio: 2 }), /maxIterationDropRatio/);
});

// 8. handler return values --------------------------------------------------------------

test('every string a handler returns is redacted, however it is spelled', async () => {
  const secret = 'pa"ss\\word<1>';
  const secrets = createSecretRegistry();
  secrets.add('PW', secret);
  const value = {
    raw: secret,
    [secret]: 1,
    nested: [{ json: JSON.stringify({ p: secret }), url: encodeURIComponent(secret) }],
    custom: { toJSON: () => ({ p: secret }) },
  };
  const { output } = await runHandler({
    name: 'leak', fn: async () => value, secrets, stepPath: '0:', args: {}, fields: {}, page: {}, scope: {},
  });
  for (const spelling of [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret), 'word<1>']) {
    assert.ok(!output.includes(spelling), `${spelling} left in ${output}`);
  }
});

// trivial -------------------------------------------------------------------------------

test('accepting twice says the run was already accepted', () => withSite(
  [paged(cards(TITLE()))],
  async (site) => {
    await passes(site);
    await site.run({ pages: 2 });
    await site.accept();
    await assert.rejects(site.accept(), /already accepted/);
  }
));

test('a fingerprint.json of {} is corrupt; an older one without newer keys still loads', () => withSite(
  [paged(cards(TITLE()))],
  async (site) => {
    await passes(site);
    fs.writeFileSync(site.file('fingerprint.json'), '{}');
    await assert.rejects(site.run(), /fingerprint\.json is corrupt/);
    fs.writeFileSync(site.file('fingerprint.json'), JSON.stringify({
      siteId: 'jobs', capturedAt: '2026-01-01T00:00:00.000Z', selectorCounts: { 'foreach[0.0].items': 5 }, foreachIterations: 15, repeatIterations: 3,
    }));
    await passes(site);
  }
));
