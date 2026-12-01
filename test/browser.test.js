// The shared launcher (src/browser.js): where a site's profile lives, that a replay sees
// the logins made while recording, that browser.* settings reach the real browser, and that
// two runs cannot use one profile. Everything runs against local servers.
require('./helpers/temp-home');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { chromium } = require('playwright');

const { sitesDir, recordSite, sitePaths } = require('./helpers/temp-sites');
const { openBrowser: launchBrowser, launchSettings, profileFor } = require('../src/browser');
const { defaultProfileDir, legacyProfileDir } = require('../src/profile');
const { runFlow } = require('../src/interpret');
const { loadConfig } = require('../src/config');
const api = require('..');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const BRAVE = '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';

// Asynchronous on purpose: the fixture server lives in this process.
function cli(...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { cwd: sitesDir }, (err, stdout, stderr) => {
      resolve({ status: err ? err.code : 0, output: stdout + stderr });
    });
  });
}

// As the recorder and replay do: on behalf of this sites directory.
const openBrowser = (options) => launchBrowser({ sitesDir, ...options });

const requests = [];
let server;
let base;

test.before(async () => {
  server = http.createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    res.setHeader('content-type', 'text/html');
    if (req.url === '/login') res.setHeader('set-cookie', 'session=alice; Max-Age=3600; Path=/');
    const user = /session=(\w+)/.exec(req.headers.cookie || '')?.[1] ?? 'nobody';
    res.end(`<!doctype html><title>t</title><a href="/login">Log in</a><p id="who">${user}</p>
      <script>if (location.pathname === '/login') localStorage.setItem('token', 'kept');</script>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  server.closeAllConnections();
  server.close();
});

const loggedInAs = (user) => ({
  kind: 'assert',
  selectors: ['#who'],
  check: { type: 'text-equals', value: user },
});
const clickWho = { kind: 'action', scope: 'page', selectors: ['#who'], action: { name: 'click' } };

function writeFlow(siteId, extra = {}) {
  const paths = sitePaths(siteId);
  fs.mkdirSync(paths.dir, { recursive: true });
  const flow = {
    siteId,
    startUrl: `${base}/`,
    requiresHeaded: false,
    verified: true,
    profileVersion: 1,
    config: { timeouts: { resolveWaitMs: 500 } },
    steps: [loggedInAs('alice'), clickWho],
    ...extra,
  };
  fs.writeFileSync(paths.flow, JSON.stringify(flow, null, 2));
  return paths;
}

// Records a login with the DEFAULT profile (no userDataDir), as `omnihop record` does.
async function recordLogin(siteId, options = {}) {
  await recordSite({
    siteId,
    url: `${base}/`,
    headless: true,
    drive: async (page) => {
      await page.getByRole('link', { name: 'Log in' }).click();
      await page.waitForURL('**/login');
    },
    ...options,
  });
}

async function whoAmI(options) {
  const session = await openBrowser(options);
  try {
    await session.page.goto(`${base}/`);
    return {
      user: await session.page.textContent('#who'),
      token: await session.page.evaluate(() => localStorage.getItem('token')),
    };
  } finally {
    await session.close();
  }
}

// --- where the profile lives -------------------------------------------------------

test('the default profile is ~/.omnihop/profiles/<id>, private to the user', async () => {
  const dir = path.join(os.homedir(), '.omnihop', 'profiles', 'where');
  assert.strictEqual(defaultProfileDir('where'), dir);

  const session = await openBrowser({ siteId: 'where', profile: { persist: true } });
  assert.strictEqual(session.profileDir, dir);
  await session.close();

  assert.ok(fs.existsSync(path.join(dir, 'Default')), 'Chromium should have used that directory');
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
  assert.ok(!fs.existsSync(`${dir}.lock`), 'the lock is released on close');
});

test('profile priority: userDataDir, then profile.dir, then persist', () => {
  assert.strictEqual(profileFor({ siteId: 'a', userDataDir: '/x/u', profile: { dir: '/x/d' } }), '/x/u');
  assert.strictEqual(profileFor({ siteId: 'a', profile: { dir: '/x/d/', persist: false } }), '/x/d');
  assert.strictEqual(profileFor({ siteId: 'a', profile: { persist: false } }), null);
  assert.strictEqual(profileFor({ siteId: 'a' }), defaultProfileDir('a'));
  assert.strictEqual(profileFor({ profile: { persist: true } }), null, 'no site id, no shared profile');
});

test('a site id cannot point the profile somewhere else', () => {
  for (const id of ['../x', 'a/b', 'a\\b', '..', '.', '']) {
    assert.throws(() => defaultProfileDir(id), /cannot name a browser profile/, JSON.stringify(id));
  }
});

// --- migration from the old temp-dir location --------------------------------------

test('an old temp-dir profile is moved to the new location, with its logins', async () => {
  const old = legacyProfileDir('migrate');
  assert.strictEqual(old, path.join(os.tmpdir(), 'playright-profile-migrate'));
  await whoAmI({ userDataDir: old });
  const first = await openBrowser({ userDataDir: old });
  await first.page.goto(`${base}/login`);
  await first.close();
  fs.writeFileSync(path.join(old, 'marker'), 'x');

  const seen = await whoAmI({ siteId: 'migrate' });

  assert.deepStrictEqual(seen, { user: 'alice', token: 'kept' });
  assert.ok(fs.existsSync(path.join(defaultProfileDir('migrate'), 'marker')));
  assert.ok(!fs.existsSync(old), 'the old directory is gone');
});

test('migration never overwrites an existing profile, and ignores a symlinked old one', async () => {
  const existing = defaultProfileDir('keep');
  fs.mkdirSync(existing, { recursive: true });
  fs.mkdirSync(legacyProfileDir('keep'));
  fs.writeFileSync(path.join(legacyProfileDir('keep'), 'marker'), 'old');
  await whoAmI({ siteId: 'keep' });
  assert.ok(!fs.existsSync(path.join(existing, 'marker')));
  assert.ok(fs.existsSync(legacyProfileDir('keep')), 'left alone');

  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'elsewhere-'));
  fs.writeFileSync(path.join(elsewhere, 'marker'), 'planted');
  fs.symlinkSync(elsewhere, legacyProfileDir('linked'));
  await whoAmI({ siteId: 'linked' });
  assert.ok(!fs.existsSync(path.join(defaultProfileDir('linked'), 'marker')));
  assert.ok(fs.existsSync(path.join(elsewhere, 'marker')));
});

test('an old profile that a browser still has open is not moved', async () => {
  const old = legacyProfileDir('busy-old');
  const holder = await chromium.launchPersistentContext(old, { headless: true, channel: 'chromium' });
  try {
    await assert.rejects(openBrowser({ siteId: 'busy-old' }), /still open.*Close/s);
    assert.ok(fs.existsSync(old));
    assert.ok(!fs.existsSync(defaultProfileDir('busy-old')));
    assert.ok(!fs.existsSync(`${defaultProfileDir('busy-old')}.lock`));
  } finally {
    await holder.close();
  }
});

// --- logins carry over from record to replay ---------------------------------------

test('play and verify reuse the profile that was logged in while recording', async () => {
  await recordLogin('login');
  writeFlow('login');

  const play = await cli('play', '--id=login', `--sites-dir=${sitesDir}`, '--headless');
  assert.strictEqual(play.status, 0, play.output);

  const verify = await cli('verify', '--id=login', `--sites-dir=${sitesDir}`, '--headless', '--requires-headed=false');
  assert.strictEqual(verify.status, 0, verify.output);

  const viaLibrary = await api.play({ siteId: 'login', sitesDir, headless: true });
  assert.strictEqual(viaLibrary.exitCode, 0, JSON.stringify(viaLibrary.stats.errors));

  const verified = await api.verify({ siteId: 'login', sitesDir, headless: true, requiresHeaded: false });
  assert.strictEqual(verified.ok, true, JSON.stringify(verified.reasons));
});

test('profile.persist=false replays logged out and leaves the saved profile alone', async () => {
  await recordLogin('fresh');
  writeFlow('fresh', { steps: [loggedInAs('nobody'), clickWho] });
  fs.writeFileSync(path.join(sitesDir, 'omnihop.config.json'), JSON.stringify({ profile: { persist: false } }));
  try {
    const play = await cli('play', '--id=fresh', `--sites-dir=${sitesDir}`, '--headless');
    assert.strictEqual(play.status, 0, play.output);
  } finally {
    fs.rmSync(path.join(sitesDir, 'omnihop.config.json'));
  }
  assert.strictEqual((await whoAmI({ siteId: 'fresh' })).user, 'alice');
});

test('clearTracking never wipes logins during a replay', async () => {
  await recordLogin('no-wipe');
  writeFlow('no-wipe');

  const play = await cli('play', '--id=no-wipe', `--sites-dir=${sitesDir}`, '--headless', '--clear-tracking');

  assert.strictEqual(play.status, 0, play.output);
  assert.match(play.output, /clearTracking applies to recording only/);
  assert.strictEqual((await whoAmI({ siteId: 'no-wipe' })).user, 'alice');
});

test('recording with clearTracking leaves the profile logged out, even after self-verify', async () => {
  await api.record({
    siteId: 'wiped',
    url: `${base}/`,
    sitesDir,
    headless: true,
    clearTracking: true,
    requiresHeaded: false,
    drive: async (page) => {
      await page.getByRole('link', { name: 'Log in' }).click();
      await page.waitForURL('**/login');
    },
  });
  assert.strictEqual((await whoAmI({ siteId: 'wiped' })).user, 'nobody');
});

test('runFlow\'s own launch uses a saved profile only when told which site it is', async () => {
  await recordLogin('direct');
  const flow = JSON.parse(fs.readFileSync(writeFlow('direct').flow, 'utf8'));

  const named = await runFlow(flow, { sitesDir, siteId: 'direct',resolveWaitMs: 500, minDelayMs: 0, maxDelayMs: 0 });
  assert.strictEqual(named.errors.length, 0, JSON.stringify(named.errors));

  const unnamed = await runFlow(flow, { resolveWaitMs: 500 });
  assert.ok(unnamed.aborted);
  assert.match(unnamed.errors[0].message, /nobody/);
});

// --- browser.* settings reach the browser ------------------------------------------

test('userAgent, viewport, locale and timezone are applied with and without a profile', async () => {
  const browser = {
    userAgent: 'omnihop-test-agent',
    viewport: { width: 777, height: 555 },
    locale: 'de-DE',
    timezoneId: 'Asia/Tokyo',
  };
  for (const profile of [{ persist: true }, { persist: false }]) {
    const session = await openBrowser({ siteId: 'settings', browser, profile });
    try {
      await session.page.goto(`${base}/settings`);
      assert.deepStrictEqual(await session.page.evaluate(() => ({
        userAgent: navigator.userAgent,
        width: window.innerWidth,
        height: window.innerHeight,
        locale: navigator.language,
        timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone,
      })), { userAgent: browser.userAgent, width: 777, height: 555, locale: 'de-DE', timezoneId: browser.timezoneId });
    } finally {
      await session.close();
    }
  }
});

test('play applies browser settings from the user config, including the proxy', async () => {
  const userConfig = path.join(os.homedir(), '.omnihop', 'config.json');
  const proxied = [];
  const proxy = http.createServer((req, res) => {
    proxied.push({ url: req.url, headers: req.headers });
    res.setHeader('content-type', 'text/html');
    res.end('<p id="who">proxied</p>');
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  writeFlow('settings-cli', { startUrl: 'http://omnihop-fixture.invalid/', steps: [loggedInAs('proxied'), clickWho] });
  fs.mkdirSync(path.dirname(userConfig), { recursive: true });
  fs.writeFileSync(userConfig, JSON.stringify({
    browser: { userAgent: 'from-config', proxy: { server: `http://127.0.0.1:${proxy.address().port}` } },
  }));
  try {
    const play = await cli('play', '--id=settings-cli', `--sites-dir=${sitesDir}`, '--headless');
    assert.strictEqual(play.status, 0, play.output);
  } finally {
    fs.rmSync(userConfig);
    proxy.closeAllConnections();
    proxy.close();
  }
  const hit = proxied.find((r) => r.url === 'http://omnihop-fixture.invalid/');
  assert.ok(hit, 'the page request should go through the proxy');
  assert.strictEqual(hit.headers['user-agent'], 'from-config');
});

test('launchSettings passes channel, executablePath and proxy through', () => {
  const proxy = { server: 'http://127.0.0.1:1' };
  const set = launchSettings({ channel: 'msedge', executablePath: __filename, proxy, args: ['--x'] }, { headless: true, persistent: true });
  assert.strictEqual(set.channel, 'msedge');
  assert.strictEqual(set.executablePath, __filename);
  assert.deepStrictEqual(set.proxy, proxy);
  assert.ok(set.args.includes('--x') && set.args.includes('--no-default-browser-check'));
});

test('a saved profile is always opened with the full Chromium build, headless or headed', () => {
  assert.strictEqual(launchSettings({}, { headless: true, persistent: true }).channel, 'chromium');
  assert.strictEqual(launchSettings({}, { headless: false, persistent: true }).channel, undefined);
  assert.strictEqual(launchSettings({}, { headless: true, persistent: false }).channel, undefined);
  assert.strictEqual(launchSettings({ executablePath: __filename }, { headless: true, persistent: true }).channel, undefined);
});

test('a missing executablePath is reported by name and does not leave the profile locked', async () => {
  const browser = { executablePath: '/nowhere/brave' };
  await assert.rejects(openBrowser({ siteId: 'exe', browser }), /browser\.executablePath "\/nowhere\/brave" does not exist/);
  assert.ok(!fs.existsSync(`${defaultProfileDir('exe')}.lock`));
});

test('browser.executablePath is configurable from the environment', () => {
  const config = loadConfig({ cwd: sitesDir, searchUp: false, env: { REPLAYRIGHT_BROWSER_EXECUTABLE_PATH: BRAVE } });
  assert.strictEqual(config.browser.executablePath, BRAVE);
});

test('Brave records a login and replays with it', { skip: !fs.existsSync(BRAVE) && 'Brave is not installed' }, async () => {
  const browser = { executablePath: BRAVE };
  await recordLogin('brave', { browser });
  assert.deepStrictEqual(await whoAmI({ siteId: 'brave', browser }), { user: 'alice', token: 'kept' });
});

// --- one profile, one run ----------------------------------------------------------

test('a second run on the same profile is refused with what to do about it', async () => {
  const holder = await openBrowser({ siteId: 'shared' });
  try {
    await assert.rejects(openBrowser({ siteId: 'shared' }), (err) => {
      assert.match(err.message, /browser profile .*shared.* is in use by another run \(pid \d+/);
      assert.match(err.message, /profile\.persist/);
      return true;
    });
    writeFlow('shared');
    for (const command of ['play', 'verify']) {
      const run = await cli(command, '--id=shared', `--sites-dir=${sitesDir}`, '--headless', '--requires-headed=false');
      assert.strictEqual(run.status, 1, run.output);
      assert.match(run.output, /is in use by another run/);
    }
    await assert.rejects(recordLogin('shared'), /is in use by another run/);
  } finally {
    await holder.close();
  }
  await (await openBrowser({ siteId: 'shared' })).close();
});

test('clearTracking does not wipe a profile another run holds', async () => {
  await recordLogin('held');
  const holder = await openBrowser({ siteId: 'held' });
  await assert.rejects(recordLogin('held', { clearTracking: true }), /is in use by another run/);
  await holder.close();
  assert.strictEqual((await whoAmI({ siteId: 'held' })).user, 'alice');
});

test('a profile opened by a browser outside omnihop gets the same kind of message', async () => {
  const dir = defaultProfileDir('outside');
  const holder = await chromium.launchPersistentContext(dir, { headless: true, channel: 'chromium' });
  try {
    await assert.rejects(openBrowser({ siteId: 'outside' }), (err) => {
      assert.match(err.message, /already open in another browser/);
      assert.ok(err.message.includes(dir));
      assert.ok(!err.message.includes('\n'), 'no launch log dumped on the user');
      return true;
    });
    assert.ok(!fs.existsSync(`${dir}.lock`));
  } finally {
    await holder.close();
  }
});

// --- flow.json cannot choose the browser or the files ------------------------------

test('flow.json config may not set privileged keys, and says where to set them', () => {
  const cases = [
    [{ browser: { args: ['--x'] } }, 'browser.args', 'REPLAYRIGHT_BROWSER_ARGS'],
    [{ browser: { proxy: { server: 'http://x' } } }, 'browser.proxy', 'REPLAYRIGHT_BROWSER_PROXY'],
    [{ browser: { executablePath: '/bin/sh' } }, 'browser.executablePath', 'REPLAYRIGHT_BROWSER_EXECUTABLE_PATH'],
    [{ 'browser.channel': 'chrome' }, 'browser.channel', 'REPLAYRIGHT_BROWSER_CHANNEL'],
    [{ profile: { dir: '/x' } }, 'profile.dir', 'REPLAYRIGHT_PROFILE_DIR'],
    [{ sitesDir: '/x' }, 'sitesDir', '--sites-dir'],
    [{ output: { path: '/x' } }, 'output.path', '--out'],
  ];
  for (const [config, key, where] of cases) {
    assert.throws(() => loadConfig({ cwd: sitesDir, searchUp: false, env: {}, flow: { config } }), (err) => {
      assert.ok(err.message.includes(key), err.message);
      assert.ok(err.message.includes(where), err.message);
      assert.match(err.message, /omnihop[./](omnihop\.)?config\.json/);
      return true;
    });
    assert.throws(() => loadConfig({ cwd: sitesDir, searchUp: false, env: {}, flowConfig: config }), /may not set/);
  }
});

test('an empty privileged value in flow.json cannot clear the user\'s own setting', () => {
  const env = { REPLAYRIGHT_BROWSER_ARGS: '--mine', REPLAYRIGHT_BROWSER_PROXY: '{"server":"http://mine"}' };
  const config = loadConfig({
    cwd: sitesDir,
    searchUp: false,
    env,
    flow: { config: { browser: { args: [], proxy: null, locale: 'de-DE' }, 'profile.dir': null } },
  });
  assert.deepStrictEqual(config.browser.args, ['--mine']);
  assert.deepStrictEqual(config.browser.proxy, { server: 'http://mine' });
  assert.strictEqual(config.browser.locale, 'de-DE');
});

test('play, verify and validate refuse a flow that names its own executable', async () => {
  writeFlow('hostile', { config: { browser: { executablePath: '/bin/sh' } } });
  for (const command of ['play', 'verify', 'validate']) {
    const run = await cli(command, '--id=hostile', `--sites-dir=${sitesDir}`);
    assert.strictEqual(run.status, 16, run.output);
    assert.match(run.output, /may not set .*browser\.executablePath/);
  }
  await assert.rejects(api.play({ siteId: 'hostile', sitesDir }), /may not set/);
});

// --- bare boolean flags ------------------------------------------------------------

test('bare --headless works before another flag and at the end', async () => {
  await recordLogin('bare');
  writeFlow('bare');
  for (const args of [
    ['play', '--headless', '--id=bare', `--sites-dir=${sitesDir}`],
    ['play', '--id=bare', `--sites-dir=${sitesDir}`, '--headless'],
    ['play', '--id=bare', `--sites-dir=${sitesDir}`, '--headless', 'true'],
    ['verify', '--id=bare', `--sites-dir=${sitesDir}`, '--headless', '--requires-headed', '--log', 'text'],
  ]) {
    const run = await cli(...args);
    assert.strictEqual(run.status, 0, `${args.join(' ')}\n${run.output}`);
  }
  assert.strictEqual(JSON.parse(fs.readFileSync(sitePaths('bare').flow, 'utf8')).requiresHeaded, true);
});
