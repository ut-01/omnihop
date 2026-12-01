// src/security-file.js: approvals come from the user's own ~/.omnihop/security.json or
// a file they name explicitly - never from anything discovered in the working directory.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadSecurity, defaultSecurityPath } = require('../src/security-file');

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihop-security-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'project');
  fs.mkdirSync(homeDir);
  fs.mkdirSync(cwd);
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
  };
  return { homeDir, cwd, write };
}

const GRANT = { env: { PW: ['https://example.com'] } };

test('the default file lives under the injected home directory', () => {
  assert.strictEqual(defaultSecurityPath('/h/me'), path.join('/h/me', '.omnihop', 'security.json'));
});

test('no policy file means deny everything, and records where it looked', (t) => {
  const { homeDir, cwd } = sandbox(t);
  const security = loadSecurity({ homeDir, cwd });
  assert.deepStrictEqual(Object.keys(security.env), []);
  assert.strictEqual(security.allowFileUrls, false);
  assert.deepStrictEqual(security.source, { path: defaultSecurityPath(homeDir), found: false });
});

test('the user file is loaded and its absolute path recorded', (t) => {
  const { homeDir, cwd, write } = sandbox(t);
  const file = write(defaultSecurityPath(homeDir), GRANT);
  const security = loadSecurity({ homeDir, cwd });
  assert.deepStrictEqual([...security.env.PW], ['https://example.com']);
  assert.deepStrictEqual(security.source, { path: file, found: true });
});

test('nothing in the working directory is ever picked up', (t) => {
  const { homeDir, cwd, write } = sandbox(t);
  for (const name of ['omnihop.config.json', 'security.json', '.omnihop/security.json']) {
    write(path.join(cwd, name), name === 'omnihop.config.json' ? { security: GRANT } : GRANT);
  }
  const previous = process.cwd();
  process.chdir(cwd);
  t.after(() => process.chdir(previous));
  assert.deepStrictEqual(Object.keys(loadSecurity({ homeDir }).env), []);
});

test('an explicitly named file replaces the user file; relative and ~ paths resolve', (t) => {
  const { homeDir, cwd, write } = sandbox(t);
  write(defaultSecurityPath(homeDir), GRANT);
  const named = write(path.join(cwd, 'mine.json'), { env: { OTHER: ['https://o.test'] } });
  const security = loadSecurity({ file: 'mine.json', homeDir, cwd });
  assert.deepStrictEqual(Object.keys(security.env), ['OTHER']);
  assert.deepStrictEqual(security.source, { path: named, found: true });

  write(path.join(homeDir, 'p.json'), GRANT);
  assert.strictEqual(loadSecurity({ file: '~/p.json', homeDir, cwd }).source.path, path.join(homeDir, 'p.json'));
});

test('a named file that is missing, or a flag with no path, is an error', (t) => {
  const { homeDir, cwd } = sandbox(t);
  assert.throws(() => loadSecurity({ file: 'nope.json', homeDir, cwd }), (err) => {
    assert.strictEqual(err.code, 'POLICY_FILE_NOT_FOUND');
    assert.ok(err.message.includes(path.join(cwd, 'nope.json')));
    return true;
  });
  for (const file of ['', '   ', true]) {
    assert.throws(() => loadSecurity({ file, homeDir, cwd }), /--security=<path>/);
  }
});

test('a relative or empty home directory is refused rather than resolved against cwd', (t) => {
  const { cwd } = sandbox(t);
  for (const homeDir of ['', 'home', '.']) {
    assert.throws(() => loadSecurity({ homeDir, cwd }), /home directory/);
  }
});

test('an unreadable policy is an error, not an empty policy', (t) => {
  const { homeDir, cwd } = sandbox(t);
  fs.mkdirSync(defaultSecurityPath(homeDir), { recursive: true });
  assert.throws(() => loadSecurity({ homeDir, cwd }));
});

test('invalid JSON names the file and does not quote its contents', (t) => {
  const { homeDir, cwd, write } = sandbox(t);
  const file = write(defaultSecurityPath(homeDir), '{"env":{"PW":["https://u:hunter2@x.test"]},}');
  assert.throws(() => loadSecurity({ homeDir, cwd }), (err) => {
    assert.strictEqual(err.code, 'INVALID_POLICY');
    assert.ok(err.message.includes(file));
    assert.match(err.message, /not valid JSON/);
    assert.doesNotMatch(err.message, /hunter2/);
    return true;
  });
});

test('validation errors name the file', (t) => {
  const { homeDir, cwd, write } = sandbox(t);
  const file = write(defaultSecurityPath(homeDir), { PW: ['https://example.com'] });
  assert.throws(() => loadSecurity({ homeDir, cwd }), (err) => {
    assert.ok(err.message.includes(file));
    assert.match(err.message, /security\.env\.PW/);
    return true;
  });
});

test('a "security" wrapper and a hand-written "source" are rejected', (t) => {
  const { homeDir, cwd, write } = sandbox(t);
  write(defaultSecurityPath(homeDir), { security: GRANT });
  assert.throws(() => loadSecurity({ homeDir, cwd }), (err) => {
    assert.match(err.message, /wrapper/);
    assert.ok(err.message.includes(JSON.stringify(GRANT)));
    return true;
  });
  write(defaultSecurityPath(homeDir), { ...GRANT, source: { path: '/x', found: true } });
  assert.throws(() => loadSecurity({ homeDir, cwd }), /source/);
});
