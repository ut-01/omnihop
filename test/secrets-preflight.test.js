// A flow referencing a {{env:NAME}} placeholder (see src/secrets.js) whose env var
// isn't set must fail immediately - before Xvfb/Chromium/any browser work - rather
// than deep inside a step failure. Proven via the real CLI (same execSync pattern as
// test/exit-codes.test.js) so the preflight check in cli.js's cmdPlay/cmdVerify is
// exercised end-to-end, not just interpret.js's per-step resolution (see
// test/secrets.test.js for that).
require('./helpers/temp-home');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const http = require('node:http');

const { runsDir } = require('../src/run-record');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
// Served, with the variable approved for it: secrets are never typed into file: pages.
const PAGE = fs.readFileSync(path.join(__dirname, 'fixtures', 'fill', 'index.html'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(PAGE);
});
let origin;
test.before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  const policy = { env: { REPLAYRIGHT_TEST_PREFLIGHT_SECRET: [{ origin, anyField: true }] } };
  fs.mkdirSync(path.join(os.homedir(), '.omnihop'), { recursive: true });
  fs.writeFileSync(path.join(os.homedir(), '.omnihop', 'security.json'), JSON.stringify(policy));
});
test.after(() => {
  server.closeAllConnections();
  server.close();
});

function writeSecretFlow(sitesDir, siteId) {
  const siteDir = path.join(sitesDir, siteId);
  fs.mkdirSync(siteDir, { recursive: true });
  const flow = {
    siteId,
    startUrl: `${origin}/`,
    verified: true,
    requiresHeaded: false,
    steps: [
      {
        kind: 'repeat',
        times: 1,
        body: [
          { kind: 'action', scope: 'page', selectors: ['#secret-field'], action: { name: 'fill', text: '{{env:REPLAYRIGHT_TEST_PREFLIGHT_SECRET}}' } },
        ],
      },
    ],
  };
  fs.writeFileSync(path.join(siteDir, 'flow.json'), JSON.stringify(flow, null, 2));
  return siteDir;
}

// Asynchronous: the server that the child talks to lives in this process.
function run(args, env) {
  return new Promise((resolve) => {
    execFile('/bin/sh', ['-c', `node ${JSON.stringify(CLI)} ${args}`], { env: { ...process.env, ...env } },
      (err, stdout, stderr) => resolve({ status: err ? err.code : 0, stdout, stderr }));
  });
}

test('play fails fast, naming the missing variable, when a fill placeholder is unresolved', async () => {
  const sitesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihop-secrets-preflight-'));
  const siteId = 'secrets-preflight-play';
  const siteDir = writeSecretFlow(sitesDir, siteId);
  const env = { ...process.env };
  delete env.REPLAYRIGHT_TEST_PREFLIGHT_SECRET;

  try {
    const { status, stderr } = await run(`play --id=${siteId} --sites-dir=${JSON.stringify(sitesDir)} --headless=true`, env);

    assert.notStrictEqual(status, 0);
    assert.match(stderr, /REPLAYRIGHT_TEST_PREFLIGHT_SECRET/);

    // No run-record should exist at all - the check runs before any browser work,
    // so play() itself never got far enough to write one.
    const dir = runsDir(siteDir);
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')) : [];
    assert.strictEqual(files.length, 0, 'no run-record should be written when the preflight check fails');
  } finally {
    fs.rmSync(sitesDir, { recursive: true, force: true });
  }
});

test('play succeeds once the referenced environment variable is set', async () => {
  const sitesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihop-secrets-preflight-'));
  const siteId = 'secrets-preflight-play-ok';
  writeSecretFlow(sitesDir, siteId);

  try {
    const { status } = await run(
      `play --id=${siteId} --sites-dir=${JSON.stringify(sitesDir)} --headless=true`,
      { REPLAYRIGHT_TEST_PREFLIGHT_SECRET: 'hunter2' }
    );
    assert.strictEqual(status, 0);
  } finally {
    fs.rmSync(sitesDir, { recursive: true, force: true });
  }
});

test('verify fails fast, naming the missing variable, when a fill placeholder is unresolved', async () => {
  const sitesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihop-secrets-preflight-'));
  const siteId = 'secrets-preflight-verify';
  writeSecretFlow(sitesDir, siteId);
  const env = { ...process.env };
  delete env.REPLAYRIGHT_TEST_PREFLIGHT_SECRET;

  try {
    const { status, stderr } = await run(`verify --id=${siteId} --sites-dir=${JSON.stringify(sitesDir)} --headless=true`, env);

    assert.notStrictEqual(status, 0);
    assert.match(stderr, /REPLAYRIGHT_TEST_PREFLIGHT_SECRET/);
  } finally {
    fs.rmSync(sitesDir, { recursive: true, force: true });
  }
});
