// What a first-time user trips over: a recorded login that cannot replay logged in, a
// password left in flow.js, advice that does not work when pasted, silent redaction, and
// warnings that say too much or too little. Local servers only.
require('./helpers/temp-home');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { serve, FAST } = require('./helpers/http-site');
const { sitesDir } = require('./helpers/temp-sites');
const api = require('..');
const { buildFlow } = require('../src/ir');
const { emitFlow } = require('../src/emit');
const { replayProfile, SAVED_PROFILE_HINT } = require('../src/browser');
const { defaultProfileDir, legacyProfileDir, MARKER_FILE } = require('../src/profile');
const { inspectFlow } = require('../src/security');
const { createSecretRegistry } = require('../src/secrets');
const { mergeAppendRecords } = require('../src/output');
const { runFlow } = require('../src/interpret');

// The browser runs here use Brave where it is installed (set through the temporary HOME's
// user config), and Playwright's bundled Chromium elsewhere.
const BRAVE = '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
const browser = fs.existsSync(BRAVE) ? { executablePath: BRAVE } : {};
fs.mkdirSync(path.join(os.homedir(), '.omnihop'), { recursive: true });
fs.writeFileSync(path.join(os.homedir(), '.omnihop', 'config.json'), JSON.stringify({ browser }));

async function captured(run) {
  const lines = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  for (const key of Object.keys(original)) console[key] = (...args) => lines.push(args.join(' '));
  try {
    const result = await run();
    return { result, output: lines.join('\n') };
  } finally {
    Object.assign(console, original);
  }
}

const action = (name, selector, extra = {}) => ({
  kind: 'action', scope: 'page', selectors: [selector], action: { name, ...extra },
});

// --- 1. a recorded cookie banner + login ------------------------------------------

const BANNER = '<div id="banner"><button onclick="document.cookie=\'consent=1; Max-Age=3600; Path=/\';'
  + 'this.parentNode.remove()">Accept cookies</button></div>';

function loginSite() {
  const cookies = (req) => req.headers.cookie || '';
  const page = (res, body) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>${body}`);
  };
  const go = (res, location, headers = {}) => {
    res.writeHead(302, { location, ...headers });
    res.end();
  };
  return serve({
    '/jobs': (req, res) => (/session=1/.test(cookies(req))
      ? page(res, '<h1>Jobs</h1><button>Show more</button>')
      : go(res, '/login')),
    '/login': (req, res) => page(res, `${/consent=1/.test(cookies(req)) ? '' : BANNER}
      <form action="/session"><label>Email <input name="u"></label>
      <label>Password <input type="password" name="p"></label><button>Sign in</button></form>`),
    '/session': (req, res) => go(res, '/jobs', { 'set-cookie': 'session=1; Max-Age=3600; Path=/' }),
  });
}

async function driveLogin(page) {
  await page.getByRole('button', { name: 'Accept cookies' }).click();
  await page.getByLabel('Email').fill('me@example.com');
  await page.getByLabel('Password').fill('Hunter2-secret');
  await page.waitForTimeout(400);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/jobs');
  await page.getByRole('button', { name: 'Show more' }).click();
  await page.waitForTimeout(400);
}

test('record keeps --url as startUrl, lists every step the saved login breaks, and hides the password', async () => {
  const site = await loginSite();
  try {
    const siteId = 'login';
    const options = { siteId, sitesDir, headless: true, resolveWaitMs: 1500, requiresHeaded: false };
    const { result, output } = await captured(() => api.record({ ...options, url: site.url('/jobs'), drive: driveLogin }));

    assert.strictEqual(result.flow.startUrl, site.url('/jobs'), output);
    assert.ok(result.verified, output);
    assert.ok(!result.flow.steps.some((s) => s.action.name === 'navigate'), 'the redirect is not a step');
    assert.ok(!result.flow.steps.some((s) => s.optional), 'nothing is marked optional behind the user\'s back');
    assert.deepStrictEqual(result.savedProfileSteps.map((s) => s.where),
      ['steps[0]', 'steps[1]', 'steps[2]', 'steps[3]'], output);
    for (const where of ['steps[0]', 'steps[1]', 'steps[2]', 'steps[3]']) assert.ok(output.includes(where), output);
    assert.ok(output.includes('"optional": true'), output);
    assert.ok(!output.includes('Hunter2-secret'), 'the password is never logged');

    const password = result.flow.steps[2];
    assert.strictEqual(password.action.password, true);
    assert.ok(!result.flow.steps[1].action.password);
    const view = fs.readFileSync(result.emittedPath, 'utf8');
    assert.ok(!view.includes('Hunter2-secret'), view);
    assert.ok(view.includes('me@example.com'));
    assert.ok(/\{\{env:/.test(output) && output.includes('last-recording.actions.json'), output);

    // Doing exactly what was printed makes the first replay with the saved profile work.
    for (const index of [0, 1, 2, 3]) result.flow.steps[index].optional = true;
    fs.writeFileSync(result.paths.flow, JSON.stringify(result.flow));
    const played = await captured(() => api.play({ siteId, sitesDir, headless: true, resolveWaitMs: 1500 }));
    assert.strictEqual(played.result.exitCode, 0, played.output);
  } finally {
    await site.close();
  }
});

test('record says nothing about saved logins when every step is still there, or no profile is kept', async () => {
  const site = await serve({ '/': '<button>Show more</button>' });
  try {
    const drive = async (page) => {
      await page.getByRole('button', { name: 'Show more' }).click();
      await page.waitForTimeout(300);
    };
    const base = { sitesDir, headless: true, url: site.url('/'), drive, requiresHeaded: false };
    const kept = await captured(() => api.record({ ...base, siteId: 'steady' }));
    assert.deepStrictEqual(kept.result.savedProfileSteps, []);
    assert.ok(!kept.output.includes('"optional": true'), kept.output);
    const fresh = await captured(() => api.record({ ...base, siteId: 'steady-fresh', persist: false }));
    assert.deepStrictEqual(fresh.result.savedProfileSteps, []);
  } finally {
    await site.close();
  }
});

test('buildFlow: a given startUrl wins over the redirected navigation, which is not replayed', () => {
  const actionLog = [
    { action: { name: 'navigate', url: 'https://a.test/login' }, url: 'https://a.test/login' },
    { action: { name: 'click', selector: '#x' }, url: 'https://a.test/login' },
    { action: { name: 'navigate', url: 'https://a.test/other' }, url: 'https://a.test/other' },
  ];
  const { flow } = buildFlow({ siteId: 's', startUrl: 'https://a.test/jobs', actionLog, overlayEvents: [] });
  assert.strictEqual(flow.startUrl, 'https://a.test/jobs');
  assert.deepStrictEqual(flow.steps.map((s) => s.action.name), ['click', 'navigate']);
});

// --- 2. passwords and flow.js ------------------------------------------------------

test('flow.js masks password fields, keeps placeholders and ordinary text', () => {
  const view = emitFlow({
    siteId: 's',
    steps: [
      action('fill', '#a', { text: 'flagged-literal', password: true }),
      action('fill', 'internal:label="Password"i', { text: 'selector-literal' }),
      action('fill', 'input[type="password"]', { text: 'typed-literal' }),
      action('fill', '#b', { text: 'prefix-{{env:PW}}', password: true }),
      action('fill', '#c', { text: '{{env:PW}}', password: true }),
      action('fill', '#search', { text: 'engineer' }),
    ],
  });
  assert.doesNotMatch(view, /-literal|prefix-/);
  assert.ok(view.includes('{{env:PW}}'));
  assert.ok(view.includes('"engineer"'));
});

test('verify and play rewrite flow.js, so a replaced password does not linger', async () => {
  const site = await serve({ '/': '<input type="password" id="pw">' });
  try {
    const siteDir = path.join(sitesDir, 'view');
    fs.mkdirSync(siteDir, { recursive: true });
    const flow = {
      siteId: 'view', startUrl: site.url('/'), verified: true, requiresHeaded: false,
      steps: [action('fill', '#pw', { text: '{{env:USABILITY_PW}}', password: true })],
    };
    fs.writeFileSync(path.join(siteDir, 'flow.json'), JSON.stringify(flow));
    const view = path.join(siteDir, 'flow.js');
    process.env.USABILITY_PW = 'from-the-environment';
    const security = { env: { USABILITY_PW: [site.base] } };
    for (const run of [api.play, api.verify]) {
      fs.writeFileSync(view, 'fill("old-plaintext")');
      await captured(() => run({ siteId: 'view', sitesDir, headless: true, security, requiresHeaded: false }));
      const text = fs.readFileSync(view, 'utf8');
      assert.ok(text.includes('{{env:USABILITY_PW}}'), text);
      assert.doesNotMatch(text, /old-plaintext|from-the-environment/);
    }
    // Even a run that is refused before a browser opens refreshes the view.
    fs.writeFileSync(view, 'fill("old-plaintext")');
    await assert.rejects(captured(() => api.play({ siteId: 'view', sitesDir, headless: true, security: { env: {} } })));
    assert.doesNotMatch(fs.readFileSync(view, 'utf8'), /old-plaintext/);
  } finally {
    delete process.env.USABILITY_PW;
    await site.close();
  }
});

test('README says the raw recording holds typed values', () => {
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  assert.match(readme, /last-recording\.actions\.json[^]{0,200}plain text/);
});

// --- 3. secret refusal advice ------------------------------------------------------

const secretFlow = {
  startUrl: 'https://shop.test:8443/account?next=1',
  steps: [
    action('fill', 'internal:label="Email"i', { text: '{{env:SHOP_USER}}' }),
    action('fill', '#x', { text: '{{env:SHOP_PW}}', password: true }),
  ],
};
const env = { SHOP_USER: 'u@shop.test', SHOP_PW: 'longpassword' };
// The one {...} object in a message, found by matching braces.
function pasted(message) {
  const start = message.indexOf('{"');
  let depth = 0;
  for (let i = start; i < message.length; i += 1) {
    if (message[i] === '{') depth += 1;
    if (message[i] === '}' && (depth -= 1) === 0) return JSON.parse(message.slice(start, i + 1));
  }
  throw new Error(`no object in: ${message}`);
}

test('unapproved secrets get one merged object that works when pasted', () => {
  const security = {
    env: { OTHER: ['https://other.test'] },
    allowFileUrls: true,
    source: { path: '/home/me/.omnihop/security.json', found: true },
  };
  const { blocked } = inspectFlow(secretFlow, { security, env });
  assert.strictEqual(blocked.length, 1, blocked.join('\n'));
  const [message] = blocked;
  assert.deepStrictEqual(pasted(message), {
    env: {
      OTHER: ['https://other.test'],
      SHOP_USER: [{ origin: 'https://shop.test:8443', anyField: true }],
      SHOP_PW: ['https://shop.test:8443'],
    },
    allowFileUrls: true,
  });
  assert.match(message, /guess/i);
  assert.match(message, /startUrl/);
  assert.match(message, /anyField/);
  assert.match(message, /password field/);
  assert.match(message, /\/home\/me\/\.omnihop\/security\.json/);
  assert.match(message, /not approved for any site/);
  assert.deepStrictEqual(inspectFlow(secretFlow, { security: pasted(message), env }).blocked, []);
});

test('without a web startUrl the suggested origin is called a placeholder', () => {
  const { blocked } = inspectFlow({ ...secretFlow, startUrl: undefined }, { env });
  assert.strictEqual(pasted(blocked[0]).env.SHOP_PW[0], 'https://example.com');
  assert.match(blocked[0], /placeholder/i);
});

// --- 4. redaction ------------------------------------------------------------------

test('redaction ignores case and records which secrets are very short', () => {
  const registry = createSecretRegistry();
  registry.add('USER', 'Alice@Example.com');
  registry.add('PIN', '42x');
  assert.strictEqual(registry.redactString('ALICE@EXAMPLE.COM and alice%40example.com'),
    '[redacted:USER] and [redacted:USER]');
  // A character whose lower case is longer must not shift the replacement.
  assert.strictEqual(registry.redactString('İİ alice@example.com!'), 'İİ [redacted:USER]!');
  assert.deepStrictEqual(registry.shortNames(), ['PIN']);
});

test('a run warns about redacted cells and short secrets', async () => {
  const site = await serve({
    '/': '<input id="u"><input id="p"><ul><li><b>ALICE-SMITH</b></li><li><b>bob</b></li><li><b>alice-smith 7q</b></li></ul>',
  });
  try {
    const flow = {
      startUrl: site.url('/'),
      steps: [
        action('fill', '#u', { text: '{{env:U}}' }),
        action('fill', '#p', { text: '{{env:P}}' }),
        {
          kind: 'foreach', parentSelectors: ['ul'], itemSelectors: ['li'],
          body: [{ kind: 'extract', key: 'name', relativeSelectors: ['b'] }],
        },
      ],
    };
    const approve = [{ origin: site.base, anyField: true }];
    const { result, output } = await captured(() => runFlow(flow, {
      ...FAST, headless: true, browser, env: { U: 'Alice-Smith', P: '7q' }, security: { env: { U: approve, P: approve } },
    }));
    assert.strictEqual(result.redactedCells, 2, output);
    assert.match(output, /2 cell\(s\)[^\n]*redacted/);
    assert.match(output, /\bP\b[^\n]*shorter than/);
  } finally {
    await site.close();
  }
});

test('append mode does not merge rows whose key was redacted', () => {
  const a = { email: '[redacted:U]', title: 'first' };
  const b = { email: '[redacted:U]', title: 'second' };
  const c = { email: 'c@x.test', title: 'old' };
  const d = { email: 'c@x.test', title: 'new' };
  assert.deepStrictEqual(mergeAppendRecords([a, c], [b, d], ['email']), [a, d, b]);
  // The same row scraped again is still one row.
  assert.deepStrictEqual(mergeAppendRecords([a], [{ ...a }], ['email']), [a]);
});

// --- 5 and 6. profile messages -------------------------------------------------------

test('an unstamped flow is mentioned only when saved state or a fill step makes it matter', async () => {
  const warned = async (siteId, steps = [action('click', '#x')], profile = {}) => (
    await captured(() => replayProfile({ steps }, { siteId, profile }))
  ).output.includes('no profileVersion');

  assert.strictEqual(await warned('nothing-saved'), false);
  const filling = [{ kind: 'repeat', body: [action('fill', '#x', { text: 'a' })] }];
  assert.strictEqual(await warned('fills', filling), true);
  assert.strictEqual(await warned('fills', filling, { persist: false }), false);

  fs.mkdirSync(defaultProfileDir('saved'), { recursive: true });
  fs.writeFileSync(path.join(defaultProfileDir('saved'), MARKER_FILE), '{}');
  assert.strictEqual(await warned('saved'), true);

  fs.mkdirSync(legacyProfileDir('old', os.tmpdir()), { recursive: true });
  assert.strictEqual(await warned('old'), true);

  const own = fs.mkdtempSync(path.join(os.tmpdir(), 'own-'));
  assert.strictEqual(await warned('configured', undefined, { dir: own }), true);
});

test('the saved-profile hint says where profile.persist goes', () => {
  assert.match(SAVED_PROFILE_HINT, /"profile": \{ ?"persist": false ?\}/);
  assert.match(SAVED_PROFILE_HINT, /omnihop\.config\.json/);
  assert.match(SAVED_PROFILE_HINT, /~\/\.omnihop\/config\.json/);
});

