// The `call` step: handlers named by flow.json, supplied only by the caller.
require('./helpers/temp-home');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { chromium } = require('playwright');
const { serve, FAST } = require('./helpers/http-site');
const { runFlow } = require('../src/interpret');
const { validateFlow } = require('../src/flow-validate');
const { EXIT_CODE } = require('../src/constants');
const { loadConfig } = require('../src/config');
const { play, verify } = require('../index');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const SECRET = 'hunter2-very-secret';
const PAGE = `
  <h1>Shop</h1>
  <input id="pw" type="password">
  <p id="echo"></p>
  <script>pw.addEventListener('input', () => { echo.textContent = 'typed ' + pw.value; });</script>
  <ul id="list"><li><span class="name">A</span></li><li><span class="name">B</span></li></ul>`;

let site;
let browser;
test.before(async () => {
  site = await serve({ '/': PAGE });
  browser = await chromium.launch();
});
test.after(async () => {
  await browser?.close();
  await site?.close();
});

async function run(steps, options = {}) {
  const page = await browser.newPage();
  try {
    return await runFlow({ startUrl: site.url('/'), steps }, { page, ...FAST, ...options });
  } finally {
    await page.close();
  }
}

const call = (handler, extra = {}) => ({ kind: 'call', handler, ...extra });
const list = (...body) => ({ kind: 'foreach', parentSelectors: ['#list'], itemSelectors: ['li'], body });
const name = { kind: 'extract', key: 'name', relativeSelectors: ['.name'] };
const loginSteps = [{ kind: 'action', selectors: ['#pw'], action: { name: 'fill', text: '{{env:SHOP_PW}}' } }];
const secretOptions = () => ({ env: { SHOP_PW: SECRET }, security: { env: { SHOP_PW: [site.base] } } });

test('a handler gets fields, args, path and read-only helpers, and no page', async () => {
  const seen = [];
  const args = { code: 'process.exit(1)', nested: { n: 1 } };
  const steps = [list(name, call('see', { scope: 'item', args }))];
  const stats = await run(steps, {
    handlers: {
      see: async (ctx, got) => {
        seen.push({
          fields: { ...ctx.fields }, got: JSON.parse(JSON.stringify(got)), path: ctx.path,
          url: ctx.url(), text: await ctx.text('.name'), count: await ctx.count('.name'),
          missing: await ctx.text('.nope'), keys: Object.keys(ctx).sort(),
        });
        got.nested.n = 99;
        try { ctx.fields.name = 'changed'; } catch { /* frozen is fine */ }
        return { done: ctx.fields.name };
      },
    },
  });
  assert.deepStrictEqual(stats.errors, []);
  assert.deepStrictEqual(seen.map((s) => [s.fields.name, s.text, s.count, s.missing]), [['A', 'A', 1, null], ['B', 'B', 1, null]]);
  assert.deepStrictEqual(seen[1].got, args);
  assert.strictEqual(seen[0].path, '0:foreach[0]/1:');
  assert.strictEqual(seen[0].url, site.url('/'));
  assert.ok(!seen[0].keys.includes('page'));
  assert.deepStrictEqual(stats.records.map((r) => r.name), ['A', 'B']);
  assert.strictEqual(steps[0].body[1].args.nested.n, 1);
  assert.strictEqual(stats.actions, 4);
  assert.deepStrictEqual(stats.calls.map((c) => [c.handler, c.status]), [['see', 'ok'], ['see', 'ok']]);
});

test('the raw page needs an explicit opt-in', async () => {
  let title;
  const stats = await run([call('t')], { handlers: { t: async ({ page }) => { title = await page.locator('h1').innerText(); } }, handlersAllowPage: true });
  assert.deepStrictEqual(stats.errors, []);
  assert.strictEqual(title, 'Shop');
});

test('helpers stop working once the handler has returned', async () => {
  let kept;
  await run([call('keep')], { handlers: { keep: (ctx) => { kept = ctx; } } });
  await assert.rejects(async () => kept.text('h1'), /finished/);
  await assert.rejects(async () => kept.count('h1'), /finished/);
});

test('missing handlers are refused before a browser opens', async () => {
  const before = site.hits.length;
  const steps = [{ kind: 'if', condition: { type: 'exists', selector: 'h1' }, then: [call('here')], else: [call('toString'), call('gone')] }];
  await assert.rejects(
    runFlow({ startUrl: site.url('/'), steps }, { handlers: { here: () => {}, gone: 'not a function' } }),
    /not provided: toString, gone/,
  );
  await assert.rejects(runFlow({ startUrl: site.url('/'), steps: [call('x')] }), /--handlers/);
  assert.strictEqual(site.hits.length, before);
});

test('flow.json cannot supply handlers and config cannot name a handler file', async () => {
  await assert.rejects(runFlow({ startUrl: site.url('/'), handlers: { x: () => {} }, steps: [call('x')] }), /not provided/);
  assert.throws(() => loadConfig({ cwd: os.tmpdir(), flow: { config: { handlers: './x.js' } } }), /unknown config key "handlers"/);
});

test('validate checks the shape of a call', () => {
  const errorsOf = (step) => validateFlow({ startUrl: 'https://a.test/', steps: [step] }).errors.join('\n');
  assert.strictEqual(errorsOf(call('x', { args: { a: 1 }, timeoutMs: 10 })), '');
  assert.match(errorsOf({ kind: 'call' }), /handler/);
  assert.match(errorsOf(call(7)), /handler/);
  assert.match(errorsOf(call('x', { args: [1] })), /args/);
  assert.match(errorsOf(call('x', { code: 'x' })), /unknown key "code"/);
  assert.match(errorsOf(call('x', { scope: 'item' })), /foreach/);
  assert.match(errorsOf(call('x', { args: { a: ['{{env:PW}}'] } })), /not substituted/);
  assert.match(errorsOf(call('x', { timeoutMs: 0 })), /timeoutMs/);
});

for (const [label, handler, pattern] of [
  ['a thrown error', () => { throw new Error('nope\nsecond line'); }, /handler "h" failed: nope$/],
  ['a rejected non-Error', async () => Promise.reject('plain string'), /failed: plain string$/],
  ['a timeout', () => new Promise(() => {}), /timed out after 100ms/],
  ['a synchronous overrun', () => { const end = Date.now() + 160; while (Date.now() < end); }, /timed out after 100ms/],
]) {
  test(`${label} ends the whole run with HANDLER_FAILED`, async () => {
    let after = 0;
    const stats = await run(
      [list(name, call('h', { timeoutMs: 100 }), call('next')), call('next')],
      { handlers: { h: handler, next: () => { after += 1; } } },
    );
    assert.strictEqual(after, 0);
    assert.strictEqual(stats.errors.length, 1);
    assert.strictEqual(stats.errors[0].type, 'HANDLER_FAILED');
    assert.match(stats.errors[0].message.replace(/ \(artifacts.*/, ''), pattern);
    assert.ok(stats.aborted);
    assert.strictEqual(stats.calls[0].status, 'failed');
  });
}

test('calls are capped per run', async () => {
  let n = 0;
  const handlers = { h: () => { n += 1; } };
  const stats = await run([list(call('h')), call('h')], { handlers, maxHandlerCalls: 2 });
  assert.strictEqual(n, 2);
  assert.strictEqual(stats.errors[0].type, 'HANDLER_FAILED');
  assert.match(stats.errors[0].message, /limit of 2/);
  await assert.rejects(run([call('h')], { handlers, maxHandlerCalls: 0 }), /positive whole number/);
});

test('the default cap is 1000', async () => {
  let n = 0;
  const stats = await run(Array.from({ length: 1001 }, () => call('h')), { handlers: { h: () => { n += 1; } } });
  assert.strictEqual(n, 1000);
  assert.match(stats.errors[0].message, /limit of 1000/);
});

test('secrets are redacted from what a handler reads, returns and throws', async () => {
  let read;
  const stats = await run([...loginSteps, list(name, call('look')), call('boom')], {
    ...secretOptions(),
    handlers: {
      look: async (ctx) => {
        read = await ctx.text('#echo');
        return { [SECRET]: `value ${SECRET}`, long: `${'x'.repeat(5000)}${SECRET}` };
      },
      boom: () => { throw new Error(`failed with ${SECRET}`); },
    },
  });
  assert.strictEqual(read, 'typed [redacted:SHOP_PW]');
  assert.strictEqual(stats.errors[0].type, 'HANDLER_FAILED');
  assert.ok(!JSON.stringify(stats).includes(SECRET));
  assert.match(stats.calls[0].output, /redacted:SHOP_PW/);
  assert.ok(stats.calls[0].output.length < 2100);
});

test('a secret the flow names is redacted even before it is typed', async () => {
  const stats = await run([call('early'), ...loginSteps], {
    ...secretOptions(),
    handlers: { early: () => { throw new Error(`env was ${SECRET}`); } },
  });
  assert.strictEqual(stats.errors[0].type, 'HANDLER_FAILED');
  assert.ok(!JSON.stringify(stats).includes(SECRET));
});

test('an unserializable result does not break the run', async () => {
  const loop = {};
  loop.self = loop;
  const stats = await run([call('h')], { handlers: { h: () => loop } });
  assert.deepStrictEqual(stats.errors, []);
  assert.strictEqual(stats.calls[0].output, '[unserializable]');
});

// --- play, verify and the command line ------------------------------------------------

function makeSite(steps) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihop-call-'));
  const dir = path.join(root, 'sites', 'shop');
  fs.mkdirSync(dir, { recursive: true });
  const flow = { siteId: 'shop', startUrl: site.url('/'), verified: true, requiresHeaded: false, steps };
  fs.writeFileSync(path.join(dir, 'flow.json'), JSON.stringify(flow));
  return { root, sitesDir: path.join(root, 'sites'), file: (f) => path.join(dir, f) };
}

const playOptions = (s, extra) => ({
  siteId: 'shop', sitesDir: s.sitesDir, headless: true, persist: false, ...FAST, settleMs: 1500, ...extra,
});

test('play: a failing handler exits 17, publishes nothing and keeps the baseline', async () => {
  const s = makeSite([list(name, call('h'))]);
  const ok = await play(playOptions(s, { handlers: { h: () => {} } }));
  assert.strictEqual(ok.exitCode, 0, ok.reasons.join());
  const output = fs.readFileSync(s.file('output.csv'), 'utf8');
  const baseline = fs.readFileSync(s.file('fingerprint.json'), 'utf8');
  // Failing on the very first item must report the handler, not "0 items processed" drift.
  const failed = await play(playOptions(s, { handlers: { h: () => { throw new Error('api down'); } } }));
  assert.strictEqual(EXIT_CODE.HANDLER_FAILED, 17);
  assert.strictEqual(failed.exitCode, 17, failed.reasons.join());
  assert.strictEqual(failed.outputPath, null);
  assert.strictEqual(failed.acceptable, false);
  assert.match(failed.reasons.join(), /api down/);
  assert.strictEqual(fs.readFileSync(s.file('output.csv'), 'utf8'), output);
  assert.strictEqual(fs.readFileSync(s.file('fingerprint.json'), 'utf8'), baseline);
  const record = JSON.parse(fs.readFileSync(failed.runRecordPath, 'utf8'));
  assert.strictEqual(record.calls[0].status, 'failed');
});

test('play: a failed assert outranks a failed handler', async () => {
  const bad = { kind: 'assert', check: { type: 'url', value: '/elsewhere' } };
  const s = makeSite([{ kind: 'repeat', times: 1, body: [bad] }, call('h')]);
  const result = await play(playOptions(s, { handlers: { h: () => { throw new Error('x'); } } }));
  assert.strictEqual(result.exitCode, EXIT_CODE.ASSERT_FAILED, result.reasons.join());
});

test('verify() runs handlers and fails on a failing one', async () => {
  const s = makeSite([call('h')]);
  const result = await verify(playOptions(s, { requiresHeaded: false, handlers: { h: () => { throw new Error('x'); } } }));
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.exitCode, 1);
});

const cli = (args, cwd) => new Promise((resolve) => {
  execFile(process.execPath, [CLI, ...args], { cwd, timeout: 60000 }, (err, stdout, stderr) => {
    resolve({ status: err ? err.code ?? err.signal : 0, text: stdout + stderr });
  });
});

test('cli: --handlers loads a file, warns, and ties page access to its own flag', async () => {
  const s = makeSite([call('h')]);
  const file = path.join(s.root, 'handlers.js');
  // The open interval stands in for a handler that leaves a connection behind.
  fs.writeFileSync(file, 'module.exports = { h: ({ page }) => { setInterval(() => {}, 1000); return { page: !!page }; } };\n');
  const base = ['play', '--id=shop', `--sites-dir=${s.sitesDir}`];

  const plain = await cli([...base, '--handlers=handlers.js'], s.root);
  assert.strictEqual(plain.status, 0, plain.text);
  assert.match(plain.text, /full user permissions/);
  assert.match(plain.text, /\{"page":false\}/);

  const opted = await cli([...base, `--handlers=${file}`, '--handlers-allow-page'], s.root);
  assert.match(opted.text, /\{"page":true\}/);

  const bad = await cli([...base, `--handlers=${file}`, '--max-handler-calls=abc'], s.root);
  assert.strictEqual(bad.status, 1, bad.text);
  assert.match(bad.text, /positive whole number/);

  const all = await cli(['run', '--all', `--sites-dir=${s.sitesDir}`, `--handlers=${file}`], s.root);
  assert.strictEqual(all.status, 0, all.text);
});

test('cli: a missing handler stops before the browser; a throwing one exits 17', async () => {
  const s = makeSite([call('h')]);
  const base = ['play', '--id=shop', `--sites-dir=${s.sitesDir}`];
  const before = site.hits.length;
  const none = await cli(base, s.root);
  assert.strictEqual(none.status, 1);
  assert.match(none.text, /not provided: h/);
  assert.strictEqual(site.hits.length, before);
  assert.ok(!fs.existsSync(s.file('runs')));

  assert.strictEqual((await cli([...base, '--handlers='], s.root)).status, 1);
  assert.strictEqual((await cli([...base, '--handlers=nope.js'], s.root)).status, 1);

  fs.writeFileSync(path.join(s.root, 'h.js'), "module.exports = { h: () => { throw new Error('kaput'); } };\n");
  const failed = await cli([...base, '--handlers=h.js'], s.root);
  assert.strictEqual(failed.status, 17, failed.text);
  assert.match(failed.text, /kaput/);

  const help = await cli(['--help'], s.root);
  assert.match(help.text, /--handlers <file>/);
  assert.match(help.text, /17 /);
});
