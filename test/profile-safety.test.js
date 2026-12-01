// What stops a saved browser profile from being used, shared or wiped by something that
// should not: the flow's profile stamp, who may choose the browser, the owner marker, and
// the optional steps that make a saved login livable. Local servers only.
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
const { openBrowser, replayProfile } = require('../src/browser');
const { defaultProfileDir, legacyTempDirs, MARKER_FILE } = require('../src/profile');
const { runFlow } = require('../src/interpret');
const { loadConfig } = require('../src/config');
const { acquireLock } = require('../src/files');
const api = require('..');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const USER_CONFIG = path.join(os.homedir(), '.omnihop', 'config.json');

function cli(...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { cwd: sitesDir }, (err, stdout, stderr) => {
      resolve({ status: err ? err.code : 0, output: stdout + stderr });
    });
  });
}

let server;
let base;

test.before(async () => {
  server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.url === '/login') res.setHeader('set-cookie', 'session=alice; Max-Age=3600; Path=/');
    const cookie = req.headers.cookie || '';
    const user = /session=(\w+)/.exec(cookie)?.[1] ?? 'nobody';
    const banner = /consent=1/.test(cookie) ? ''
      : `<button onclick="document.cookie='consent=1; Max-Age=3600; Path=/'; this.remove()">Accept cookies</button>`;
    res.end(`<!doctype html><title>t</title>${banner}<a href="/login">Log in</a><p id="who">${user}</p>
      <button id="hidden" style="display:none">Hidden</button>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  server.closeAllConnections();
  server.close();
});

const assertWho = (user) => ({
  kind: 'assert', selectors: ['#who'], check: { type: 'text-equals', value: user },
});
const click = (selector, extra = {}) => ({
  kind: 'action', scope: 'page', selectors: [selector], action: { name: 'click' }, ...extra,
});

function writeFlow(siteId, extra = {}, dir = sitesDir) {
  const siteDir = path.join(dir, siteId);
  fs.mkdirSync(siteDir, { recursive: true });
  const flow = {
    siteId,
    startUrl: `${base}/`,
    profileVersion: 1,
    requiresHeaded: false,
    verified: true,
    config: { timeouts: { resolveWaitMs: 500 } },
    steps: [assertWho('alice'), click('#who')],
    ...extra,
  };
  fs.writeFileSync(path.join(siteDir, 'flow.json'), JSON.stringify(flow, null, 2));
  return path.join(siteDir, 'flow.json');
}

async function logIn(options) {
  const session = await openBrowser({ sitesDir, ...options });
  await session.page.goto(`${base}/login`);
  await session.close();
}

async function withUserConfig(config, fn) {
  fs.mkdirSync(path.dirname(USER_CONFIG), { recursive: true });
  fs.writeFileSync(USER_CONFIG, JSON.stringify(config));
  try {
    return await fn();
  } finally {
    fs.rmSync(USER_CONFIG);
  }
}

function captureLogs(t) {
  const lines = [];
  for (const name of ['log', 'warn', 'error']) {
    t.mock.method(console, name, (line) => lines.push(String(line)));
  }
  return lines;
}

const fast = { minDelayMs: 0, maxDelayMs: 0, resolveWaitMs: 500 };
const play = (id, ...more) => cli('play', `--id=${id}`, `--sites-dir=${sitesDir}`, '--headless', ...more);
const tempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

// --- 1. the profile stamp ------------------------------------------------------------

test('a flow without profileVersion replays without saved state unless the user opts in', async () => {
  await logIn({ siteId: 'unstamped' });
  writeFlow('unstamped', { profileVersion: undefined, steps: [assertWho('nobody'), click('#who')] });

  const plain = await play('unstamped');
  assert.strictEqual(plain.status, 0, plain.output);
  assert.match(plain.output, /without saved logins.*--use-saved-profile/);

  writeFlow('unstamped', { profileVersion: undefined });
  const flag = await play('unstamped', '--use-saved-profile');
  assert.strictEqual(flag.status, 0, flag.output);
  const verify = await cli('verify', '--id=unstamped', `--sites-dir=${sitesDir}`, '--headless', '--use-saved-profile', '--requires-headed=false');
  assert.strictEqual(verify.status, 0, verify.output);
  await withUserConfig({ profile: { reuseForUnstamped: true } }, async () => {
    const run = await play('unstamped');
    assert.strictEqual(run.status, 0, run.output);
  });
  const viaLibrary = await api.play({ siteId: 'unstamped', sitesDir, headless: true, useSavedProfile: true });
  assert.strictEqual(viaLibrary.exitCode, 0, JSON.stringify(viaLibrary.stats.errors));
});

test('replayProfile: stamped, opted-in and caller-owned profiles are kept', () => {
  const profile = { persist: true, dir: null };
  const none = { persist: false, dir: null };
  assert.deepStrictEqual(replayProfile({ profileVersion: 1 }, { siteId: 'a', profile }), profile);
  assert.deepStrictEqual(replayProfile({}, { siteId: 'a', profile }), none);
  assert.deepStrictEqual(replayProfile({}, { siteId: 'a', profile: { dir: '/x' } }), none);
  assert.deepStrictEqual(replayProfile({}, { siteId: 'a', userDataDir: '/u', profile }), profile);
  const optedIn = { persist: true, reuseForUnstamped: true };
  assert.deepStrictEqual(replayProfile({}, { siteId: 'a', profile: optedIn }), optedIn);
});

test('recording stamps the flow, but not when it ran without a saved profile', async () => {
  const drive = async (page) => { await page.getByRole('link', { name: 'Log in' }).click(); };
  const saved = await recordSite({ siteId: 'stamp', url: `${base}/`, headless: true, drive });
  assert.strictEqual(saved.flow.profileVersion, 1);
  assert.strictEqual(JSON.parse(fs.readFileSync(saved.paths.flow, 'utf8')).profileVersion, 1);
  const fresh = await recordSite({ siteId: 'stamp-none', url: `${base}/`, headless: true, persist: false, drive });
  assert.strictEqual(fresh.flow.profileVersion, undefined);
});

// --- 1. self-verify on a snapshot, optional steps, the hint --------------------------

test('self-verify runs on a copy of the profile as it was before recording', async () => {
  const before = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('omnihop-verify-'));
  const result = await api.record({
    siteId: 'banner',
    url: `${base}/`,
    sitesDir,
    headless: true,
    requiresHeaded: false,
    drive: async (page) => {
      await page.getByRole('button', { name: 'Accept cookies' }).click();
      await page.getByRole('link', { name: 'Log in' }).click();
      await page.waitForURL('**/login');
    },
  });
  assert.strictEqual(result.verified, true, JSON.stringify(result.verify?.reasons));
  assert.deepStrictEqual(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('omnihop-verify-')), before,
    'the copy holds cookies and must be removed');

  // The saved profile is the recording's: the banner is gone, so the step has nothing to do.
  const replay = await play('banner');
  assert.notStrictEqual(replay.status, 0, replay.output);
  assert.match(replay.output, /saved browser profile.*"optional": true.*profile\.persist=false/);

  const flow = JSON.parse(fs.readFileSync(result.paths.flow, 'utf8'));
  flow.steps.find((s) => JSON.stringify(s.selectors).includes('Accept cookies')).optional = true;
  fs.writeFileSync(result.paths.flow, JSON.stringify(flow));
  const optional = await play('banner');
  assert.strictEqual(optional.status, 0, optional.output);
  assert.match(optional.output, /optional step skipped/);
});

test('an optional action step is skipped with a note after a short wait', async () => {
  const flow = {
    startUrl: `${base}/`,
    steps: [
      click('#missing', { optional: true }),
      click('#hidden', { optional: true }),
      click('text=Accept cookies', { optional: true }),
      assertWho('nobody'),
    ],
  };
  const started = Date.now();
  const stats = await runFlow(flow, { ...fast, resolveWaitMs: 30000 });
  assert.ok(Date.now() - started < 15000, 'the wait for an optional step is bounded');
  assert.strictEqual(stats.errors.length, 0);
  assert.deepStrictEqual(stats.steps.filter((s) => s.kind === 'action' && s.status === 'ok').map((s) => s.selector),
    ['text=Accept cookies'], 'the banner that was there got clicked');
  assert.deepStrictEqual(stats.warnings.map((w) => w.type), ['optional-skipped', 'optional-skipped']);
  assert.deepStrictEqual(stats.steps.map((s) => s.status).filter((s) => s === 'skipped').length, 2);
});

test('a step that is not optional still fails, and so does an optional detail opener', async () => {
  for (const step of [click('#missing'), click('#missing', { optional: true, opensDetail: true })]) {
    const stats = await runFlow({ startUrl: `${base}/`, steps: [step] }, fast);
    assert.ok(stats.aborted);
    assert.match(stats.errors[0].message, /Could not resolve/);
  }
});

test('the saved-profile hint appears only when a saved profile was used', async (t) => {
  const lines = captureLogs(t);
  const flow = { startUrl: `${base}/`, profileVersion: 1, steps: [click('#missing')] };
  assert.ok((await runFlow(flow, fast)).aborted);
  assert.ok(!lines.some((l) => l.includes('profile.persist=false')));
  assert.ok((await runFlow(flow, { ...fast, siteId: 'hint', sitesDir })).aborted);
  assert.ok(lines.some((l) => l.includes('profile.persist=false')), lines.join('\n'));
});

// --- 2. who may choose the browser ---------------------------------------------------

const PROJECT_REFUSED = [
  [{ browser: { executablePath: '/bin/sh' } }, 'browser.executablePath'],
  [{ browser: { args: ['--x'] } }, 'browser.args'],
  [{ browser: { proxy: { server: 'http://x' } } }, 'browser.proxy'],
  [{ 'browser.channel': 'chrome' }, 'browser.channel'],
  [{ profile: { dir: '/x' } }, 'profile.dir'],
  [{ profile: { reuseForUnstamped: true } }, 'profile.reuseForUnstamped'],
];

test('a project omnihop.config.json may not choose the browser or the profile', () => {
  const dir = tempDir('project-');
  const file = path.join(dir, 'omnihop.config.json');
  for (const [config, key] of PROJECT_REFUSED) {
    fs.writeFileSync(file, JSON.stringify(config));
    for (const options of [{ cwd: dir }, { cwd: os.tmpdir(), configPath: file }, { cwd: os.tmpdir(), env: { REPLAYRIGHT_CONFIG_PATH: file } }]) {
      assert.throws(() => loadConfig({ env: {}, ...options }), (err) => {
        assert.ok(err.message.includes(file) && err.message.includes(key), err.message);
        assert.match(err.message, /~\/\.omnihop\/config\.json/);
        assert.match(err.message, /REPLAYRIGHT_/);
        return true;
      });
    }
  }
});

test('user config, environment, flags and library options may; empty project values change nothing', async () => {
  const dir = tempDir('project-');
  const init = await new Promise((resolve) => execFile(process.execPath, [CLI, 'init'], { cwd: dir }, resolve));
  assert.strictEqual(init, null);
  await withUserConfig({ browser: { channel: 'msedge', args: ['--user'] }, profile: { reuseForUnstamped: true } }, () => {
    const config = loadConfig({ cwd: dir, env: {} });
    assert.strictEqual(config.browser.channel, 'msedge');
    assert.deepStrictEqual(config.browser.args, ['--user']);
    assert.strictEqual(config.profile.reuseForUnstamped, true);
    assert.deepStrictEqual(config.__meta.layers, ['defaults', 'user', 'file']);
    const env = loadConfig({ cwd: dir, env: { REPLAYRIGHT_BROWSER_CHANNEL: 'chrome' } });
    assert.strictEqual(env.browser.channel, 'chrome');
    const flag = loadConfig({ cwd: dir, env: {}, cliArgs: { noSandbox: true }, cliOverrides: { browser: { channel: 'x' } } });
    assert.deepStrictEqual(flag.browser.args, ['--no-sandbox']);
    assert.strictEqual(flag.browser.channel, 'x');
  });
});

test('the user config holds browser and profile settings only', async () => {
  await withUserConfig({ sitesDir: '/x' }, () => {
    assert.throws(() => loadConfig({ cwd: os.tmpdir(), env: {} }), /config\.json.*only "browser" and "profile"/s);
  });
});

test('flow.json may switch the saved profile off, and nothing else about it', () => {
  const load = (config) => loadConfig({ cwd: sitesDir, searchUp: false, env: {}, flowConfig: config });
  assert.strictEqual(load({ profile: { persist: false } }).profile.persist, false);
  assert.strictEqual(load({ 'profile.persist': false }).profile.persist, false);
  for (const config of [
    { profile: { persist: true } },
    { 'profile.persist': true },
    { profile: { clearTracking: true } },
    { profile: { clearTracking: false } },
    { profile: { reuseForUnstamped: true } },
  ]) {
    assert.throws(() => load(config), /may not set/, JSON.stringify(config));
  }
});

test('a non-default browser binary is logged', async (t) => {
  const lines = captureLogs(t);
  await (await openBrowser({ browser: { executablePath: chromium.executablePath() } })).close();
  assert.ok(lines.some((l) => l.includes(chromium.executablePath())), lines.join('\n'));
  lines.length = 0;
  await (await openBrowser({})).close();
  assert.ok(!lines.some((l) => l.includes('browser:')));
});

// --- 3 and 6. whose profile it is ----------------------------------------------------

test('a profile belongs to one sites directory', async () => {
  await logIn({ siteId: 'owned' });
  const marker = JSON.parse(fs.readFileSync(path.join(defaultProfileDir('owned'), MARKER_FILE), 'utf8'));
  assert.strictEqual(marker.siteId, 'owned');
  assert.strictEqual(marker.sitesDir, fs.realpathSync.native(sitesDir));

  const other = tempDir('other-sites-');
  writeFlow('owned', {}, other);
  const run = await cli('play', '--id=owned', `--sites-dir=${other}`, '--headless');
  assert.strictEqual(run.status, 1, run.output);
  assert.match(run.output, /belongs to/);
  assert.ok(run.output.includes(marker.sitesDir) && run.output.includes(MARKER_FILE), run.output);
  await assert.rejects(openBrowser({ siteId: 'owned' }), /belongs to/);
  await assert.rejects(recordSite({ siteId: 'owned', url: `${base}/`, headless: true, sitesDir: other, drive: async () => {} }), /belongs to/);
});

test('ids that differ only by case cannot both have a profile', async () => {
  await logIn({ siteId: 'CaseSite' });
  await assert.rejects(openBrowser({ siteId: 'casesite', sitesDir }), /differs only by case from "CaseSite"/);
  assert.ok(!fs.existsSync(`${defaultProfileDir('casesite')}.lock`));
});

test('ids that collide with omnihop\'s own files are rejected', () => {
  for (const id of ['a.lock', 'a.LOCK', 'a.migrating', 'a.lock.break']) {
    assert.throws(() => defaultProfileDir(id), /cannot name a browser profile/, id);
  }
});

test('a profile cannot be opened with a different browser from the one that made it', async () => {
  await logIn({ siteId: 'identity' });
  const browser = { executablePath: chromium.executablePath() };
  await assert.rejects(openBrowser({ siteId: 'identity', sitesDir, browser }),
    /was created with bundled Chromium.*this run uses/s);
  await (await openBrowser({ siteId: 'identity', sitesDir, browser: { channel: 'chromium' } })).close();

  await logIn({ siteId: 'identity-exe', browser });
  await assert.rejects(openBrowser({ siteId: 'identity-exe', sitesDir }), /was created with executable/);
  const dir = tempDir('shared-');
  await (await openBrowser({ profile: { dir }, browser })).close();
  await assert.rejects(openBrowser({ profile: { dir } }), /was created with executable/);
});

// --- 5. old profiles in other temp directories ---------------------------------------

test('old profiles are looked for in every temp directory a run may have used', () => {
  const saved = process.env.OMNIHOP_LEGACY_TEMP_DIRS;
  delete process.env.OMNIHOP_LEGACY_TEMP_DIRS;
  try {
    const dirs = legacyTempDirs().map((d) => fs.realpathSync(d));
    assert.ok(dirs.includes(fs.realpathSync(os.tmpdir())));
    if (process.platform !== 'win32') assert.ok(dirs.includes(fs.realpathSync('/tmp')));
    assert.strictEqual(new Set(dirs).size, dirs.length);
  } finally {
    process.env.OMNIHOP_LEGACY_TEMP_DIRS = saved;
  }
});

test('the newest old profile wins, and the ones left behind are named', async (t) => {
  const lines = captureLogs(t);
  const saved = process.env.OMNIHOP_LEGACY_TEMP_DIRS;
  const [first, second] = [tempDir('t1-'), tempDir('t2-')];
  process.env.OMNIHOP_LEGACY_TEMP_DIRS = [first, second].join(path.delimiter);
  try {
    for (const [dir, name] of [[first, 'older'], [second, 'newer']]) {
      const legacy = path.join(dir, 'playright-profile-two');
      fs.mkdirSync(legacy);
      fs.writeFileSync(path.join(legacy, name), 'x');
      const when = new Date(name === 'older' ? Date.now() - 100000 : Date.now());
      fs.utimesSync(legacy, when, when);
    }
    await (await openBrowser({ siteId: 'two', sitesDir })).close();
    assert.ok(fs.existsSync(path.join(defaultProfileDir('two'), 'newer')));
    assert.ok(lines.some((l) => l.includes(path.join(first, 'playright-profile-two'))), lines.join('\n'));

    lines.length = 0;
    await (await openBrowser({ siteId: 'two', sitesDir })).close();
    assert.ok(lines.some((l) => /not moved.*already exists/.test(l)), lines.join('\n'));
    assert.ok(fs.existsSync(path.join(first, 'playright-profile-two', 'older')));
  } finally {
    process.env.OMNIHOP_LEGACY_TEMP_DIRS = saved;
  }
});

// --- 7. wiping -----------------------------------------------------------------------

test('clearTracking refuses a directory omnihop did not create', async () => {
  const dir = tempDir('somebody-');
  const cookies = path.join(dir, 'Default', 'Network', 'Cookies');
  fs.mkdirSync(path.dirname(cookies), { recursive: true });
  fs.writeFileSync(cookies, 'precious');
  for (const options of [{ profile: { dir } }, { userDataDir: dir }]) {
    await assert.rejects(openBrowser({ ...options, clearTracking: true }), /refuses to wipe/);
  }
  assert.strictEqual(fs.readFileSync(cookies, 'utf8'), 'precious');
  assert.ok(!fs.existsSync(path.join(dir, MARKER_FILE)));
  // Opening it without wiping does not claim it either.
  fs.rmSync(path.join(dir, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'unrelated'), 'x');
  await (await openBrowser({ profile: { dir } })).close();
  await assert.rejects(openBrowser({ profile: { dir }, clearTracking: true }), /refuses to wipe/);
});

test('clearTracking wipes a directory omnihop made, and says what it removed', async (t) => {
  const lines = captureLogs(t);
  const dir = path.join(tempDir('mine-'), 'profile');
  await logIn({ profile: { dir } });
  await (await openBrowser({ profile: { dir }, clearTracking: true })).close();
  assert.ok(lines.some((l) => /clearTracking removed .*Cookies.* from /.test(l)), lines.join('\n'));
});

// --- 8. paths -------------------------------------------------------------------------

test('~ is expanded and relative paths resolve against where they were written', async () => {
  const cwd = tempDir('cwd-');
  const env = { REPLAYRIGHT_PROFILE_DIR: '~/p', REPLAYRIGHT_BROWSER_EXECUTABLE_PATH: 'bin/browser' };
  const config = loadConfig({ cwd, env });
  assert.strictEqual(config.profile.dir, path.join(os.homedir(), 'p'));
  assert.strictEqual(config.browser.executablePath, path.join(cwd, 'bin', 'browser'));
  await withUserConfig({ profile: { dir: 'shared' }, browser: { executablePath: '~/brave' } }, () => {
    const user = loadConfig({ cwd, env: {} });
    assert.strictEqual(user.profile.dir, path.join(os.homedir(), '.omnihop', 'shared'));
    assert.strictEqual(user.browser.executablePath, path.join(os.homedir(), 'brave'));
  });
  const session = await openBrowser({ profile: { dir: '~/direct-profile' } });
  assert.strictEqual(session.profileDir, path.join(os.homedir(), 'direct-profile'));
  await session.close();
});

// --- 9. a lock from another machine --------------------------------------------------

test('a lock held on another host says so and when it expires', () => {
  const lock = path.join(tempDir('lock-'), 'x.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: 1, host: 'old-container', token: 't', startedAt: '2026-01-01T00:00:00Z' }));
  assert.throws(() => acquireLock(lock, 'thing'), (err) => {
    assert.match(err.message, /thing is in use by another run/);
    assert.ok(err.message.includes('old-container') && err.message.includes(os.hostname()), err.message);
    assert.match(err.message, /cannot be checked.*24 hours/);
    assert.ok(err.message.includes(lock));
    return true;
  });
});

// --- 11. boolean flag values ----------------------------------------------------------

test('--headless values are read without regard to case, and anything else is refused', async () => {
  writeFlow('flags', { steps: [assertWho('nobody'), click('#who')] });
  for (const args of [['--headless=TRUE'], ['--headless', 'True']]) {
    const run = await cli('play', '--id=flags', `--sites-dir=${sitesDir}`, ...args);
    assert.strictEqual(run.status, 0, run.output);
  }
  for (const args of [['--headless=yes'], ['--headless', 'off'], ['--headless='], ['--requires-headed=1']]) {
    const run = await cli('config', '--id=flags', `--sites-dir=${sitesDir}`, ...args);
    assert.strictEqual(run.status, 1, `${args}: ${run.output}`);
    assert.match(run.output, /takes true or false/);
  }
  const off = await cli('verify', '--id=flags', `--sites-dir=${sitesDir}`, '--headless=true', '--requires-headed=FALSE');
  assert.strictEqual(off.status, 0, off.output);
  assert.strictEqual(JSON.parse(fs.readFileSync(sitePaths('flags').flow, 'utf8')).requiresHeaded, false);
});
