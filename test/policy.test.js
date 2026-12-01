// src/policy.js: the pure trust rules for a flow.json that somebody else may have
// written - which origins may receive which environment variable, where the replay
// browser may be sent, and which keys a flow file may not set for itself.
const test = require('node:test');
const assert = require('node:assert');

const {
  PolicyError,
  normalizeSecurity,
  originOf,
  isSecretApproved,
  assertSecretApproved,
  findFlowSecurityKeys,
  assertNoFlowSecurity,
  findPrivilegedFlowConfigKeys,
  assertNavigationAllowed,
  classifyDetailHref,
  findDisallowedFlowUrls,
} = require('../src/policy');

const policy = (env) => ({ env });
const APPROVED = policy({ PW: ['https://example.com'] });
const PASSWORD = { passwordField: true };

// --- normalizeSecurity -----------------------------------------------------------

test('an absent policy denies everything', () => {
  for (const raw of [undefined, null, {}, { env: null }, { env: {} }]) {
    const security = normalizeSecurity(raw);
    assert.deepStrictEqual(Object.keys(security.env), []);
    assert.strictEqual(security.allowFileUrls, false);
  }
});

test('origins are canonicalised: host case, default port, trailing slash, IDN', () => {
  const security = normalizeSecurity(policy({
    A: ['HTTPS://Example.COM:443/', 'http://localhost:80', 'https://bücher.example'],
  }));
  assert.deepStrictEqual([...security.env.A], [
    'https://example.com', 'http://localhost', 'https://xn--bcher-kva.example',
  ]);
});

test('normalizeSecurity is idempotent', () => {
  const once = normalizeSecurity({ env: { A: ['https://example.com/'] }, allowFileUrls: true });
  assert.deepStrictEqual(normalizeSecurity(once), once);
});

for (const bad of [
  '*', 'https://*', 'https://*.example.com', 'example.com', '//example.com',
  'https://example.com/login', 'https://example.com?x=1', 'https://example.com#x',
  'https://user@example.com', 'file://', 'file:///etc/passwd', 'null', 'about:blank',
  'data:text/html,x', 'ftp://example.com', ' https://example.com', 'https://exa\tmple.com',
  'https:\\\\example.com', 'https:example.com', '', 42, null,
]) {
  test(`policy rejects the origin entry ${JSON.stringify(bad)}`, () => {
    assert.throws(() => normalizeSecurity(policy({ PW: [bad] })), PolicyError);
  });
}

test('policy rejects wildcard names, non-array values and unknown keys', () => {
  assert.throws(() => normalizeSecurity(policy({ '*': ['https://example.com'] })), /security\.env/);
  assert.throws(() => normalizeSecurity(policy({ PW: 'https://example.com' })), /array/);
  assert.throws(() => normalizeSecurity(policy(['PW'])), /security\.env/);
  assert.throws(() => normalizeSecurity({ allowAll: true }), /allowAll/);
  assert.throws(() => normalizeSecurity({ allowFileUrls: 'false' }), /allowFileUrls/);
  assert.throws(() => normalizeSecurity([]), /security/);
});

test('a policy inherited through the prototype chain grants nothing', () => {
  const security = Object.create({ env: { PW: ['https://example.com'] }, allowFileUrls: true });
  assert.strictEqual(isSecretApproved(security, 'PW', 'https://example.com/'), false);
  assert.strictEqual(normalizeSecurity(security).allowFileUrls, false);
});

// --- originOf --------------------------------------------------------------------

test('originOf only yields origins for http and https pages', () => {
  assert.strictEqual(originOf('https://Example.com:443/a?b#c'), 'https://example.com');
  assert.strictEqual(originOf('http://127.0.0.1:8080/x'), 'http://127.0.0.1:8080');
  for (const url of [
    'file:///tmp/a.html', 'about:blank', 'about:srcdoc', 'data:text/html,x',
    'blob:https://example.com/1234', 'chrome-error://chromewebdata/', 'javascript:1',
    'not a url', '', undefined, null,
  ]) {
    assert.strictEqual(originOf(url), null, String(url));
  }
});

// --- secret approval -------------------------------------------------------------

test('an approved name on the exact approved origin is allowed', () => {
  assert.strictEqual(isSecretApproved(APPROVED, 'PW', 'https://example.com/login?x=1', PASSWORD), true);
});

for (const url of [
  'http://example.com/', 'https://example.com:8443/', 'https://www.example.com/',
  'https://example.com.evil.test/', 'https://evilexample.com/', 'https://example.com./',
  'https://example.com@evil.test/', 'https://evil.test/?u=https://example.com',
  'https://evil.test/#https://example.com', 'file:///example.com', 'about:blank',
  'blob:https://example.com/1234', 'data:text/html,https://example.com',
]) {
  test(`approval for https://example.com does not extend to ${url}`, () => {
    assert.strictEqual(isSecretApproved(APPROVED, 'PW', url, PASSWORD), false);
  });
}

test('approval is per variable name, case-sensitive, and never inherited', () => {
  for (const name of ['OTHER', 'pw', 'constructor', 'toString', '__proto__']) {
    assert.strictEqual(isSecretApproved(APPROVED, name, 'https://example.com/', PASSWORD), false, name);
  }
});

test('every page URL involved must be approved, and an empty list is denied', () => {
  assert.throws(
    () => assertSecretApproved(APPROVED, 'PW', ['https://example.com/', 'https://evil.test/']),
    /evil\.test/
  );
  assert.throws(() => assertSecretApproved(APPROVED, 'PW', []), PolicyError);
  assert.throws(() => assertSecretApproved(APPROVED, 'PW', undefined), PolicyError);
  assert.doesNotThrow(() => assertSecretApproved(APPROVED, 'PW', 'https://example.com/', PASSWORD));
});

test('the denial message names the variable, the origin, the fix and the file', () => {
  assert.throws(
    () => assertSecretApproved(undefined, 'PW', 'https://shop.test:8443/login?token=abc'),
    (err) => {
      assert.ok(err instanceof PolicyError);
      assert.strictEqual(err.code, 'SECRET_NOT_APPROVED');
      assert.match(err.message, /"PW"/);
      assert.match(err.message, /https:\/\/shop\.test:8443/);
      assert.match(err.message, /~\/\.omnihop\/security\.json/);
      assert.ok(err.message.includes('"PW": [{"origin":"https://shop.test:8443","anyField":true}]'));
      assert.doesNotMatch(err.message, /token=abc/);
      return true;
    }
  );
});

test('a file: or data: page is refused without suggesting an impossible approval', () => {
  for (const url of ['file:///Users/someone/private.html', 'data:text/html,payload-body']) {
    assert.throws(() => assertSecretApproved(APPROVED, 'PW', url), (err) => {
      assert.match(err.message, /"PW"/);
      assert.match(err.message, /http/);
      assert.doesNotMatch(err.message, /private\.html|payload-body|"security"/);
      return true;
    });
  }
});

// --- flow files may not grant themselves anything --------------------------------

test('a security key in flow.config is detected, including dotted spellings', () => {
  assert.deepStrictEqual(findFlowSecurityKeys({ config: { security: {} } }), ['config.security']);
  assert.deepStrictEqual(findFlowSecurityKeys({ config: { 'security.env': {} } }), ['config.security.env']);
  assert.deepStrictEqual(
    findFlowSecurityKeys({ config: { 'security.allowFileUrls': true } }),
    ['config.security.allowFileUrls']
  );
  assert.deepStrictEqual(findFlowSecurityKeys({ security: null }), ['security']);
});

test('a separately supplied flowConfig is checked too', () => {
  assert.deepStrictEqual(findFlowSecurityKeys({}, { security: {} }), ['config.security']);
  assert.throws(() => assertNoFlowSecurity({}, { security: {} }), PolicyError);
});

test('assertNoFlowSecurity passes ordinary flows and names the offending key otherwise', () => {
  assert.doesNotThrow(() => assertNoFlowSecurity({ steps: [] }));
  assert.doesNotThrow(() => assertNoFlowSecurity({ config: { timeouts: { settleMs: 5 } } }));
  assert.doesNotThrow(() => assertNoFlowSecurity(undefined));
  assert.throws(() => assertNoFlowSecurity({ config: { security: { allowFileUrls: true } } }), (err) => {
    assert.strictEqual(err.code, 'FLOW_SECURITY_KEY');
    assert.match(err.message, /config\.security/);
    assert.match(err.message, /~\/\.omnihop\/security\.json/);
    return true;
  });
});

test('flow.config keys that could bypass origin checks are reported', () => {
  assert.deepStrictEqual(findPrivilegedFlowConfigKeys({ timeouts: {} }), []);
  assert.deepStrictEqual(
    findPrivilegedFlowConfigKeys({
      browser: { args: ['--x'], viewport: null, proxy: { server: 'http://p' } },
      'profile.dir': '/x',
      sitesDir: '.',
      output: { path: '/x', format: 'csv' },
    }).sort(),
    ['browser.args', 'browser.proxy', 'output.path', 'profile.dir', 'sitesDir']
  );
  assert.deepStrictEqual(findPrivilegedFlowConfigKeys({ 'browser.args': ['--x'] }), ['browser.args']);
  assert.deepStrictEqual(findPrivilegedFlowConfigKeys({ browser: { args: [], proxy: null } }), []);
  assert.deepStrictEqual(findPrivilegedFlowConfigKeys(undefined), []);
});

// --- navigation ------------------------------------------------------------------

test('http, https and about:blank are allowed by default and returned normalised', () => {
  assert.strictEqual(assertNavigationAllowed('HTTPS://Example.com'), 'https://example.com/');
  assert.strictEqual(assertNavigationAllowed('http://127.0.0.1:8080/a'), 'http://127.0.0.1:8080/a');
  assert.strictEqual(assertNavigationAllowed('about:blank'), 'about:blank');
});

for (const url of [
  'javascript:alert(1)', '  JavaScript:alert(1)', 'java\tscript:alert(1)',
  'data:text/html,<h1>x</h1>', 'chrome://settings', 'chrome-extension://abc/x.html',
  'devtools://devtools/x', 'view-source:file:///etc/passwd', 'blob:https://example.com/1',
  'filesystem:https://example.com/x', 'ftp://example.com/', 'ws://example.com/',
  'about:config', 'about:srcdoc', 'vbscript:x', 'custom:thing',
  'example.com', '/relative/path', '', undefined, null, 42,
]) {
  test(`navigation to ${JSON.stringify(url)} is rejected even with file URLs allowed`, () => {
    for (const security of [undefined, { allowFileUrls: true }]) {
      assert.throws(() => assertNavigationAllowed(url, { security }), (err) => {
        assert.strictEqual(err.code, 'NAVIGATION_BLOCKED');
        return true;
      });
    }
  });
}

test('file: is blocked by default and the error says how to opt in without echoing the path', () => {
  for (const url of ['file:///etc/passwd', 'FILE:///etc/passwd', ' file:/etc/passwd']) {
    assert.throws(() => assertNavigationAllowed(url), (err) => {
      assert.match(err.message, /security\.allowFileUrls/);
      assert.match(err.message, /~\/\.omnihop\/security\.json/);
      assert.doesNotMatch(err.message, /passwd/);
      return true;
    });
  }
});

test('file: is allowed with the explicit opt-in', () => {
  assert.strictEqual(
    assertNavigationAllowed('file:///tmp/a.html', { security: { allowFileUrls: true }, startUrl: true }),
    'file:///tmp/a.html'
  );
});

test('a web page can never steer the browser to a local file, opt-in or not', () => {
  const security = { allowFileUrls: true };
  for (const fromUrl of ['https://example.com/', 'about:blank', 'data:text/html,x']) {
    assert.throws(() => assertNavigationAllowed('file:///etc/passwd', { security, fromUrl }), PolicyError);
  }
  assert.doesNotThrow(() => assertNavigationAllowed('file:///tmp/b.html', { security, fromUrl: 'file:///tmp/a.html' }));
});

test('file: URLs naming a remote host are rejected', () => {
  assert.throws(
    () => assertNavigationAllowed('file://evil.test/share/x', { security: { allowFileUrls: true } }),
    PolicyError
  );
});

test('detail hrefs: web links open, script and non-link targets are clicked in place', () => {
  assert.deepStrictEqual(
    classifyDetailHref('https://example.com/job/1', { fromUrl: 'https://example.com/' }),
    { action: 'open', url: 'https://example.com/job/1' }
  );
  for (const href of [null, undefined, '', {}, 'javascript:void(0)', ' JAVASCRIPT:go()']) {
    assert.deepStrictEqual(classifyDetailHref(href), { action: 'click' });
  }
});

test('detail hrefs to local files or other schemes throw', () => {
  const opts = { security: { allowFileUrls: true }, fromUrl: 'https://example.com/' };
  assert.throws(() => classifyDetailHref('file:///etc/passwd', opts), PolicyError);
  assert.throws(() => classifyDetailHref('data:text/html,x', opts), PolicyError);
  assert.throws(() => classifyDetailHref('chrome://settings', opts), PolicyError);
});

test('findDisallowedFlowUrls covers startUrl and nested navigate steps', () => {
  const flow = {
    startUrl: 'file:///etc/passwd',
    steps: [
      { kind: 'action', action: { name: 'navigate', url: 'https://example.com/' } },
      {
        kind: 'repeat',
        body: [
          { kind: 'foreach', body: [{ kind: 'action', action: { name: 'navigate', url: 'data:text/html,x' } }] },
        ],
      },
      { kind: 'action', action: { name: 'openPage', url: 'chrome://newtab/' } },
    ],
  };
  assert.deepStrictEqual(findDisallowedFlowUrls(flow).map((p) => p.where), [
    'startUrl', 'steps[1].body[0].body[0]',
  ]);
  assert.deepStrictEqual(
    findDisallowedFlowUrls(flow, { allowFileUrls: true }).map((p) => p.where),
    ['steps[1].body[0].body[0]']
  );
  assert.deepStrictEqual(findDisallowedFlowUrls({ steps: [] }), []);
});
