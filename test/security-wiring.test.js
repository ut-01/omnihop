// The security policy as replay applies it: what may be navigated to, which secrets may be
// typed where, what a run is allowed to write out afterwards, and the exit code. Real
// Chromium against two local servers (127.0.0.1 and localhost are different origins).
const { sitesDir } = require('./helpers/temp-sites');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

const api = require('..');
const { runFlow } = require('../src/interpret');
const { verifyFlow } = require('../src/verify');
const { recordSite } = require('../src/record');
const { loadConfig } = require('../src/config');
const { gotoAllowed } = require('../src/security');
const { probeRequiresHeaded } = require('../src/headless-probe');
const { runsDir } = require('../src/run-record');
const { setLogFormat } = require('../src/log');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const SECRET = 'Hunter2-"<s3cret>&x';
const ENV = { WIRE_PW: SECRET, WIRE_USER: 'wire.user@example.com' };
const FAST = { minDelayMs: 0, maxDelayMs: 0, resolveWaitMs: 400, quietMs: 100, settleTimeoutMs: 1500 };

// /login: typing into either field mirrors the value into a one-row list, the title
// attribute and the URL fragment - every way a page could hand a secret back.
const LOGIN = `<!doctype html><meta charset="utf-8">
<input id="user"><input id="pw" type="password">
<ul id="list"><li><span class="who">nobody</span></li></ul>
<p id="static">hello</p>
<script>
for (const id of ['user', 'pw']) {
  document.getElementById(id).addEventListener('input', (e) => {
    document.querySelector('.who').textContent = 'echo ' + e.target.value;
    document.getElementById('static').title = e.target.value;
    location.hash = encodeURIComponent(e.target.value);
  });
}
</script>`;

const LINKS = `<!doctype html><meta charset="utf-8">
<ul id="list">
  <li><a class="mail" href="mailto:a@example.com">mail</a>
      <a class="file" href="file:///etc/hosts">file</a>
      <a class="script" href="javascript:void(document.title='clicked')">script</a>
      <a class="web" href="/login">web</a></li>
</ul>`;

let server;
let base; // http://127.0.0.1:port
let other; // http://localhost:port
let browser;
const hits = [];

test.before(async () => {
  server = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url.startsWith('/to-other')) {
      res.writeHead(302, { Location: `${other}/login` });
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(req.url.startsWith('/links') ? LINKS : LOGIN);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  other = `http://localhost:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
});
test.after(async () => {
  await browser?.close();
  server.closeAllConnections();
  server.close();
});

const approved = () => ({ env: { WIRE_PW: [base], WIRE_USER: [{ origin: base, anyField: true }] } });

const fill = (selector, text, extra = {}) => ({ kind: 'action', selectors: [selector], action: { name: 'fill', text }, ...extra });
const click = (selector, extra = {}) => ({ kind: 'action', selectors: [selector], action: { name: 'click' }, ...extra });
const navigate = (url) => ({ kind: 'action', action: { name: 'navigate', url } });
const listOf = (body) => ({ kind: 'foreach', parentSelectors: ['#list'], itemSelectors: ['li'], body });
const extractWho = () => listOf([{ kind: 'extract', key: 'who', relativeSelectors: ['.who'] }]);

const tempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

async function withPage(fn) {
  const context = await browser.newContext();
  try {
    return await fn(await context.newPage());
  } finally {
    await context.close();
  }
}

const run = (flow, options = {}) => withPage((page) => runFlow(flow, { page, env: ENV, ...FAST, ...options }));

function captureLogs(t) {
  const lines = [];
  for (const name of ['log', 'warn', 'error']) t.mock.method(console, name, (line) => lines.push(String(line)));
  return lines;
}

// Neither the secret nor a recognisable piece of it, in any encoding used here.
const assertClean = (text, what) => assert.doesNotMatch(String(text), /s3cret|Hunter2/, what);

function readTree(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath ?? e.path, e.name));
}

let siteNumber = 0;
function writeSite(steps, extra = {}) {
  siteNumber += 1;
  const id = `wire-${siteNumber}`;
  const dir = path.join(sitesDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const flow = { siteId: id, startUrl: `${base}/login`, verified: true, requiresHeaded: false, config: { timeouts: { resolveWaitMs: 400, quietMs: 100 }, delays: { maxMs: 0 } }, steps, ...extra };
  fs.writeFileSync(path.join(dir, 'flow.json'), JSON.stringify(flow, null, 2));
  return {
    id,
    dir,
    flowPath: path.join(dir, 'flow.json'),
    files: () => readTree(dir).filter((f) => !f.endsWith('flow.json')),
    runs: () => (fs.existsSync(runsDir(dir)) ? fs.readdirSync(runsDir(dir)).map((f) => JSON.parse(fs.readFileSync(path.join(runsDir(dir), f), 'utf8'))) : []),
  };
}

function cli(args, { env = {}, cwd = os.tmpdir() } = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args, `--sites-dir=${sitesDir}`], { cwd, env: { ...process.env, ...ENV, ...env } },
      (err, stdout, stderr) => resolve({ status: err ? err.code : 0, output: stdout + stderr }));
  });
}

function policyFile(policy) {
  const file = path.join(tempDir('policy-'), 'security.json');
  fs.writeFileSync(file, JSON.stringify(policy));
  return file;
}

// --- who may write the policy --------------------------------------------------------

test('neither a project config nor flow.json may set security policy', () => {
  const dir = tempDir('project-');
  for (const config of [{ security: { allowFileUrls: true } }, { 'security.allowFileUrls': true }]) {
    fs.writeFileSync(path.join(dir, 'omnihop.config.json'), JSON.stringify(config));
    assert.throws(() => loadConfig({ cwd: dir, env: {} }), { code: 'PROJECT_SECURITY_KEY' });
  }
  for (const options of [
    { flow: { security: {} } },
    { flow: { config: { security: { allowFileUrls: true } } } },
    { flowConfig: { 'security.env': {} } },
  ]) {
    assert.throws(() => loadConfig({ cwd: os.tmpdir(), searchUp: false, env: {}, ...options }), { code: 'FLOW_SECURITY_KEY' });
  }
});

// --- navigation ----------------------------------------------------------------------

test('a file: startUrl needs the opt-in', async () => {
  const startUrl = pathToFileURL(path.join(__dirname, 'fixtures', 'fill', 'index.html')).href;
  const flow = { startUrl, steps: [click('#secret-field')] };
  await assert.rejects(run(flow), { name: 'PolicyError', code: 'NAVIGATION_BLOCKED' });
  const stats = await run(flow, { security: { allowFileUrls: true } });
  assert.strictEqual(stats.errors.length, 0);
});

test('a security key on the flow stops a replay', async () => {
  await assert.rejects(run({ startUrl: `${base}/login`, security: {}, steps: [click('#user')] }), { code: 'FLOW_SECURITY_KEY' });
});

test('a blocked navigate step is fatal, also inside a loop', async () => {
  for (const url of ['file:///etc/hosts', 'data:text/html,x']) {
    for (const steps of [[navigate(url)], [{ kind: 'repeat', times: 2, body: [navigate(url), click('#user')] }], [listOf([navigate(url)])]]) {
      await assert.rejects(run({ startUrl: `${base}/login`, steps }, { security: { allowFileUrls: true } }),
        (err) => err.code === 'NAVIGATION_BLOCKED' && /step /.test(err.message), `${url} ${steps[0].kind}`);
    }
  }
});

test('where a navigation lands is checked too, but not the browser\'s own error page', async () => {
  const fake = (landed) => ({ goto: async () => {}, url: () => landed });
  await assert.rejects(gotoAllowed(fake('data:text/html,x'), 'https://example.com', {}), { code: 'NAVIGATION_BLOCKED' });
  await assert.rejects(gotoAllowed(fake('file:///etc/hosts'), 'https://example.com', { security: { allowFileUrls: true } }),
    { code: 'NAVIGATION_BLOCKED' });
  await gotoAllowed(fake('https://elsewhere.example/'), 'https://example.com', {});
  await gotoAllowed(fake('chrome-error://chromewebdata/'), 'https://example.com', {});
});

test('detail links: disallowed ones are refused, javascript: ones are clicked in place', async () => {
  const open = (cls) => ({
    startUrl: `${base}/links`,
    steps: [listOf([{ kind: 'action', scope: 'item', relativeSelectors: [`.${cls}`], action: { name: 'click' }, opensDetail: true }])],
  });
  for (const cls of ['mail', 'file']) {
    await assert.rejects(run(open(cls), { security: { allowFileUrls: true } }), { code: 'NAVIGATION_BLOCKED' }, cls);
  }
  const clicked = await withPage(async (page) => {
    const stats = await runFlow(open('script'), { page, ...FAST });
    return { stats, title: await page.title() };
  });
  assert.strictEqual(clicked.title, 'clicked');
  assert.strictEqual(clicked.stats.errors.length, 0);
  const web = await run(open('web'));
  assert.deepStrictEqual(web.steps.filter((s) => s.status === 'ok').map((s) => s.action), ['open-detail-tab']);
});

test('the headless probe makes no request for a URL replay would refuse', async () => {
  await assert.rejects(probeRequiresHeaded('data:text/html,x'), { code: 'NAVIGATION_BLOCKED' });
  await assert.rejects(probeRequiresHeaded('file:///etc/hosts'), { code: 'NAVIGATION_BLOCKED' });
});

test('record refuses a start URL before opening a browser', async () => {
  let drove = false;
  await assert.rejects(recordSite({
    siteId: 'wire-blocked', sitesDir, url: 'file:///etc/hosts', headless: true, drive: async () => { drove = true; },
  }), { code: 'NAVIGATION_BLOCKED' });
  assert.strictEqual(drove, false);
  assert.ok(!fs.existsSync(path.join(sitesDir, 'wire-blocked')));
});

// --- secrets -------------------------------------------------------------------------

test('an approved secret is typed; without approval nothing is, loop or not', async () => {
  const typed = await withPage(async (page) => {
    await runFlow({ startUrl: `${base}/login`, steps: [fill('#pw', '{{env:WIRE_PW}}')] }, { page, env: ENV, security: approved(), ...FAST });
    return page.inputValue('#pw');
  });
  assert.strictEqual(typed, SECRET);

  const steps = [fill('#pw', '{{env:WIRE_PW}}')];
  for (const body of [steps, [{ kind: 'repeat', times: 3, body: steps }], [listOf(steps)]]) {
    await assert.rejects(run({ startUrl: `${base}/login`, steps: body }), { code: 'SECRET_NOT_APPROVED' });
  }
  await assert.rejects(run({ startUrl: `${other}/login`, steps }, { security: approved() }), { code: 'SECRET_NOT_APPROVED' });
  await assert.rejects(run({ startUrl: `${base}/login`, steps: [fill('#user', '{{env:WIRE_PW}}')] }, { security: approved() }),
    { code: 'SECRET_FIELD_NOT_ALLOWED' });
});

test('an optional fill step does not swallow a refusal', async () => {
  await assert.rejects(run({ startUrl: `${base}/login`, steps: [fill('#pw', '{{env:WIRE_PW}}', { optional: true })] }),
    { code: 'SECRET_NOT_APPROVED' });
});

test('a secret the page echoes is redacted from rows, streamed files, warnings, errors and logs', async (t) => {
  const lines = captureLogs(t);
  const outputPath = path.join(tempDir('rows-'), 'rows.csv');
  const asserted = [];
  const artifactsDir = tempDir('artifacts-');
  const assertStep = (check) => ({ kind: 'assert', selectors: ['#static'], check });
  const flow = {
    startUrl: `${base}/login`,
    steps: [
      fill('#pw', '{{env:WIRE_PW}}'),
      extractWho(),
      {
        kind: 'repeat',
        times: 1,
        body: [assertStep({ type: 'attribute', attribute: 'title', value: 'x' })],
      },
      { kind: 'repeat', times: 1, body: [{ kind: 'assert', check: { type: 'url', value: 'nowhere' } }] },
    ],
  };
  const stats = await run(flow, { security: approved(), outputPath, artifactsDir, onAssert: (r) => asserted.push(r) });
  assert.deepStrictEqual(stats.records, [{ who: 'echo [redacted:WIRE_PW]' }]);
  assert.strictEqual(stats.errors.length, 2);
  assert.strictEqual(asserted.length, 2);
  assertClean(JSON.stringify(stats), 'stats');
  assertClean(JSON.stringify(asserted), 'onAssert');
  assertClean(fs.readFileSync(outputPath, 'utf8'), 'streamed rows');
  assertClean(lines.join('\n'), 'logs');
  assert.match(stats.errors[0].message, /\[redacted:WIRE_PW\]/);
  assert.match(stats.errors[0].message, /screenshot\/HTML not saved/);
  assert.deepStrictEqual(readTree(artifactsDir), []);
});

test('a multi-line secret is redacted before a message is cut to its first line', async () => {
  const env = { WIRE_PW: 'first-half-of-key\nsecond-half-of-key' };
  const flow = {
    startUrl: `${base}/login`,
    steps: [
      fill('#pw', '{{env:WIRE_PW}}'),
      { kind: 'repeat', times: 1, body: [{ kind: 'assert', selectors: ['#static'], check: { type: 'attribute', attribute: 'title', value: 'x' } }] },
    ],
  };
  const stats = await run(flow, { env, security: approved() });
  assert.doesNotMatch(JSON.stringify(stats), /half-of-key/);
});

test('redaction never rewrites what a run is judged by: error types and paths', async () => {
  // A value that also occurs in the code, the type and the step path of the failure.
  const env = { WIRE_PW: 'ASSERT' };
  const asserted = [];
  const flow = {
    startUrl: `${base}/login`,
    steps: [
      fill('#pw', '{{env:WIRE_PW}}'),
      { kind: 'repeat', times: 1, body: [{ kind: 'assert', check: { type: 'url', value: 'nowhere' } }] },
    ],
  };
  const stats = await run(flow, { env, security: approved(), onAssert: (r) => asserted.push(r) });
  assert.strictEqual(stats.errors[0].type, 'ASSERT_FAILED');
  assert.strictEqual(stats.errors[0].path, '1:repeat[0]/0:');
  assert.strictEqual(asserted[0].checkType, 'url');
});

test('failure artifacts are saved until a secret is filled', async () => {
  const artifactsDir = tempDir('artifacts-');
  const failing = { kind: 'repeat', times: 1, body: [click('#missing')] };
  await run({ startUrl: `${base}/login`, steps: [failing] }, { artifactsDir, security: approved() });
  assert.strictEqual(readTree(artifactsDir).length, 2);

  const after = tempDir('artifacts-');
  const stats = await run({ startUrl: `${base}/login`, steps: [fill('#pw', '{{env:WIRE_PW}}'), failing] }, { artifactsDir: after, security: approved() });
  assert.deepStrictEqual(readTree(after), []);
  assert.match(stats.errors[0].message, /screenshot\/HTML not saved/);
});

test('with a saved profile, a flow that uses secrets persists neither artifacts nor an earlier value', async () => {
  const artifactsDir = tempDir('artifacts-');
  // The fill comes last: what the page shows before it may be left from an earlier run.
  const flow = {
    startUrl: `${base}/login`,
    steps: [extractWho(), { kind: 'repeat', times: 1, body: [click('#missing')] }, fill('#pw', '{{env:WIRE_PW}}')],
  };
  const stats = await withPage(async (page) => {
    await page.route('**/login', (route) => route.fulfill({ contentType: 'text/html', body: LOGIN.replace('nobody', 'wire.user@example.com') }));
    return runFlow(flow, {
      page, env: { ...ENV, WIRE_PW: 'wire.user@example.com' }, security: approved(), savedProfile: true, artifactsDir, ...FAST,
    });
  });
  assert.deepStrictEqual(stats.records, [{ who: '[redacted:WIRE_PW]' }]);
  assert.deepStrictEqual(readTree(artifactsDir), []);
  assert.match(stats.errors[0].message, /screenshot\/HTML not saved/);
});

test('verifyFlow passes the policy on', async () => {
  const flow = { startUrl: `${base}/login`, steps: [fill('#pw', '{{env:WIRE_PW}}')] };
  const result = await withPage(() => verifyFlow(flow, { headless: true, env: ENV, security: approved(), ...FAST }));
  assert.strictEqual(result.ok, true, JSON.stringify(result.reasons));
});

// --- commands ------------------------------------------------------------------------

test('play of an ordinary http flow needs no policy file', async () => {
  const site = writeSite([extractWho()]);
  const result = await cli(['play', `--id=${site.id}`, '--headless']);
  assert.strictEqual(result.status, 0, result.output);
  assert.match(fs.readFileSync(path.join(site.dir, 'output.csv'), 'utf8'), /nobody/);
});

test('play and verify refuse an unapproved secret with exit 16, before any browser work', async () => {
  const site = writeSite([fill('#pw', '{{env:WIRE_PW}}'), extractWho()]);
  const before = hits.length;
  for (const command of ['play', 'verify']) {
    const result = await cli([command, `--id=${site.id}`, '--headless']);
    assert.strictEqual(result.status, 16, result.output);
    assert.match(result.output, /WIRE_PW.*not approved/);
    assert.ok(result.output.includes(path.join(os.homedir(), '.omnihop', 'security.json')), result.output);
  }
  assert.strictEqual(hits.length, before, 'no request was made');
  assert.deepStrictEqual(site.runs(), []);
});

test('a missing variable alone stays exit 1; together with a refusal it is 16', async () => {
  const site = writeSite([fill('#pw', '{{env:WIRE_PW}}')]);
  const security = `--security=${policyFile(approved())}`;
  const missing = await cli(['play', `--id=${site.id}`, '--headless', security], { env: { WIRE_PW: '' } });
  assert.strictEqual(missing.status, 1, missing.output);
  assert.match(missing.output, /missing environment variable.*WIRE_PW/i);
  const both = await cli(['play', `--id=${site.id}`, '--headless'], { env: { WIRE_PW: '' } });
  assert.strictEqual(both.status, 16, both.output);
});

test('--security approves a run, and nothing it writes holds the secret', async () => {
  const site = writeSite([fill('#user', '{{env:WIRE_USER}}'), fill('#pw', '{{env:WIRE_PW}}'), extractWho()]);
  const security = `--security=${policyFile(approved())}`;
  for (const args of [['play'], ['verify'], ['play', '--log=json']]) {
    const result = await cli([...args, `--id=${site.id}`, '--headless', security]);
    assert.strictEqual(result.status, 0, result.output);
    assertClean(result.output, args.join(' '));
  }
  assert.match(fs.readFileSync(path.join(site.dir, 'output.csv'), 'utf8'), /redacted:WIRE_PW/);
  for (const file of site.files()) assertClean(fs.readFileSync(file, 'utf8'), file);
});

test('rows of a rejected run and the pending baseline are redacted', async () => {
  const failing = { kind: 'repeat', times: 1, body: [{ kind: 'assert', selectors: ['#static'], check: { type: 'attribute', attribute: 'title', value: 'x' } }] };
  const site = writeSite([fill('#pw', '{{env:WIRE_PW}}'), extractWho(), failing]);
  const result = await cli(['play', `--id=${site.id}`, '--headless', `--security=${policyFile(approved())}`]);
  assert.strictEqual(result.status, 14, result.output);
  assert.ok(site.files().some((f) => f.includes('.rejected.')));
  assertClean(result.output, 'output');
  for (const file of site.files()) assertClean(fs.readFileSync(file, 'utf8'), file);
});

test('a refusal during the run exits 16 and publishes nothing', async () => {
  // Preflight passes: the variable is approved, just not where the page redirects to.
  const steps = [extractWho(), { kind: 'repeat', times: 2, body: [fill('#pw', '{{env:WIRE_PW}}')] }];
  const site = writeSite(steps, { startUrl: `${base}/to-other` });
  const security = `--security=${policyFile(approved())}`;
  fs.writeFileSync(path.join(site.dir, 'output.csv'), 'previous\n');
  fs.writeFileSync(path.join(site.dir, 'output.verify.csv'), 'previous verify\n');
  for (const command of ['play', 'verify']) {
    const result = await cli([command, `--id=${site.id}`, '--headless', security]);
    assert.strictEqual(result.status, 16, result.output);
    assert.match(result.output, /not approved for page http:\/\/localhost/);
  }
  assert.strictEqual(fs.readFileSync(path.join(site.dir, 'output.csv'), 'utf8'), 'previous\n');
  const leftovers = site.files().map((f) => path.basename(f)).filter((f) => /rejected|partial|verify|pending|fingerprint/.test(f));
  assert.deepStrictEqual(leftovers, []);
  assert.deepStrictEqual(site.runs().map((r) => r.exitCode), [16, 16]);
  assert.strictEqual(JSON.parse(fs.readFileSync(site.flowPath, 'utf8')).verified, false);
});

test('run --all reports exit 16 for the refused site and loads the policy once', async () => {
  const tag = 'wire-batch';
  const good = writeSite([fill('#pw', '{{env:WIRE_PW}}'), extractWho()], { tags: [tag] });
  const bad = writeSite([navigate('data:text/html,x')], { tags: [tag] });
  const result = await cli(['run', '--all', `--tag=${tag}`, '--headless', `--security=${policyFile(approved())}`]);
  assert.strictEqual(result.status, 1, result.output);
  assert.match(result.output, new RegExp(`${good.id}: exit=0`));
  assert.match(result.output, new RegExp(`${bad.id}: exit=16 \\(security policy`));
});

test('an unreadable or invalid policy file is exit 16', async () => {
  const site = writeSite([extractWho()]);
  const invalid = policyFile({ allowFileUrls: 'yes' });
  for (const file of [invalid, path.join(os.tmpdir(), 'no-such-policy.json'), '']) {
    const result = await cli(['play', `--id=${site.id}`, '--headless', `--security=${file}`]);
    assert.strictEqual(result.status, 16, `${file}: ${result.output}`);
  }
});

test('validate reports what replay would refuse', async () => {
  const site = writeSite([navigate('data:text/html,x'), fill('#pw', '{{env:WIRE_PW}}'), fill('#user', '{{ env:BAD }}')]);
  const result = await cli(['validate', `--id=${site.id}`]);
  assert.strictEqual(result.status, 16, result.output);
  assert.match(result.output, /steps\[0\].*Navigation blocked/);
  assert.match(result.output, /WIRE_PW.*not approved/);
  assert.match(result.output, /steps\[2\].*malformed/);

  const unset = writeSite([fill('#pw', '{{env:WIRE_PW}}')]);
  const warned = await cli(['validate', `--id=${unset.id}`, `--security=${policyFile(approved())}`], { env: { WIRE_PW: '' } });
  assert.strictEqual(warned.status, 0, warned.output);
  assert.match(warned.output, /WARN.*WIRE_PW/);

  const keyed = writeSite([extractWho()], { security: {} });
  const refused = await cli(['validate', `--id=${keyed.id}`]);
  assert.strictEqual(refused.status, 16, refused.output);
});

test('record refuses a blocked --url with exit 16', async () => {
  const result = await cli(['record', '--id=wire-cli-record', '--url=file:///etc/hosts']);
  assert.strictEqual(result.status, 16, result.output);
  assert.match(result.output, /Navigation blocked/);
});

// --- the library ---------------------------------------------------------------------

test('play() and verify() take securityFile or security, and nothing else', async () => {
  const site = writeSite([fill('#pw', '{{env:WIRE_PW}}'), extractWho()]);
  process.env.WIRE_PW = SECRET;
  const options = { siteId: site.id, sitesDir, headless: true };
  try {
    for (const command of [api.play, api.verify]) {
      await assert.rejects(command(options), { name: 'PolicyError' });
      assert.strictEqual((await command({ ...options, security: approved() })).ok, true);
      const result = await command({ ...options, securityFile: policyFile(approved()) });
      assert.strictEqual(result.ok, true);
      assertClean(JSON.stringify(result.stats), 'library stats');
      await assert.rejects(command({ ...options, security: approved(), securityFile: policyFile(approved()) }), { name: 'PolicyError' });
    }
  } finally {
    delete process.env.WIRE_PW;
    setLogFormat('text');
  }
});

test('the default policy file in the home directory is used', async () => {
  const site = writeSite([fill('#pw', '{{env:WIRE_PW}}'), extractWho()]);
  const file = path.join(os.homedir(), '.omnihop', 'security.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(approved()));
  try {
    const result = await cli(['play', `--id=${site.id}`, '--headless']);
    assert.strictEqual(result.status, 0, result.output);
  } finally {
    fs.rmSync(file);
  }
});

test('record()\'s self-verify is preflighted: the recording is kept, unverified', async () => {
  process.env.WIRE_PW = SECRET;
  const options = {
    siteId: 'wire-self-verify',
    url: `${base}/login`,
    sitesDir,
    headless: true,
    requiresHeaded: false,
    drive: async (page) => { await page.locator('#pw').fill('{{env:WIRE_PW}}'); },
  };
  try {
    await assert.rejects(api.record(options), { code: 'PREFLIGHT_BLOCKED' });
    const flow = JSON.parse(fs.readFileSync(path.join(sitesDir, 'wire-self-verify', 'flow.json'), 'utf8'));
    assert.strictEqual(flow.verified, false);
    const result = await api.record({ ...options, security: approved() });
    assert.strictEqual(result.verified, true, JSON.stringify(result.verify?.reasons));
  } finally {
    delete process.env.WIRE_PW;
  }
});
