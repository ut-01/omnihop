// Denial wording, field restrictions, file: provenance, policy validation reporting and
// placeholder strictness - the pure rules.
const test = require('node:test');
const assert = require('node:assert');

const {
  PolicyError,
  normalizeSecurity,
  assertSecretApproved,
  assertSecretsApproved,
  assertNoProjectSecurity,
  assertNoFlowSecurity,
  assertNavigationAllowed,
  classifyDetailHref,
  findDisallowedFlowUrls,
} = require('../src/policy');
const { resolveSecrets, resolveApprovedSecrets, findSecretRefs, preflightSecrets } = require('../src/secrets');

const FILE = '/home/me/.omnihop/security.json';
const loaded = (env, extra = {}) => ({ env, source: { path: FILE, found: true }, ...extra });
const PASSWORD = { passwordField: true };

function caught(fn) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof PolicyError, err.stack);
    assert.doesNotMatch(err.message, /\.\.(\s|$)/, 'double period');
    assert.doesNotMatch(err.message, /\n/, 'interpret.js keeps only the first line');
    return err;
  }
  return assert.fail('expected a PolicyError');
}

// --- field restriction -------------------------------------------------------------

test('by default a secret may only go into a password field', () => {
  const security = loaded({ PW: ['https://a.test'] });
  assert.doesNotThrow(() => assertSecretApproved(security, 'PW', 'https://a.test/', PASSWORD));
  for (const options of [undefined, {}, { passwordField: false }, { passwordField: 'true' }]) {
    const err = caught(() => assertSecretApproved(security, 'PW', 'https://a.test/', options));
    assert.strictEqual(err.code, 'SECRET_FIELD_NOT_ALLOWED');
    assert.ok(err.message.includes('{"origin":"https://a.test","anyField":true}'));
    assert.ok(err.message.includes(FILE));
    assert.match(err.message, /input\[type=password\]/);
  }
});

test('anyField opts one variable on one origin out of the field restriction', () => {
  const security = loaded({
    USER: [{ origin: 'https://a.test/', anyField: true }, 'https://b.test'],
    PW: ['https://a.test'],
  });
  assert.doesNotThrow(() => assertSecretApproved(security, 'USER', 'https://a.test/'));
  assert.throws(() => assertSecretApproved(security, 'USER', 'https://b.test/'), /password/);
  assert.throws(() => assertSecretApproved(security, 'PW', 'https://a.test/'), /password/);
});

test('anyField is needed on the frame holding the field, not on its parents', () => {
  const security = loaded({ U: [{ origin: 'https://frame.test', anyField: true }, 'https://top.test'] });
  assert.doesNotThrow(() => assertSecretApproved(security, 'U', ['https://frame.test/', 'https://top.test/']));
});

test('object entries are validated and normalised idempotently', () => {
  const once = normalizeSecurity({
    env: { A: [{ origin: 'HTTPS://A.test:443/', anyField: true }, { origin: 'https://b.test', anyField: false }] },
  });
  assert.deepStrictEqual([...once.env.A], [{ origin: 'https://a.test', anyField: true }, 'https://b.test']);
  assert.deepStrictEqual(normalizeSecurity(once), once);
  for (const bad of [{}, { origin: '*' }, { origin: 'https://a.test', anyField: 'yes' }, { origin: 'https://a.test', anyfield: true }]) {
    assert.throws(() => normalizeSecurity({ env: { A: [bad] } }), PolicyError, JSON.stringify(bad));
  }
});

// --- denial messages ---------------------------------------------------------------

test('a denial shows the file, the current approvals and the line to append', () => {
  const security = loaded({ PW: ['https://old.test', 'https://older.test'] });
  const err = caught(() => assertSecretApproved(security, 'PW', 'https://new.test/x', PASSWORD));
  assert.strictEqual(err.code, 'SECRET_NOT_APPROVED');
  assert.ok(err.message.includes(FILE));
  assert.ok(err.message.includes('https://old.test, https://older.test'));
  assert.match(err.message, /append .*"https:\/\/new\.test"/i);
  assert.ok(err.message.includes('"env" -> "PW"'));
  assert.doesNotMatch(err.message, /\{"env"/, 'not a whole replacement object');
  assert.doesNotMatch(err.message, /cleartext/);
});

test('a first approval for a name shows the key line to add', () => {
  const err = caught(() => assertSecretApproved(loaded({}), 'PW', 'https://new.test/', PASSWORD));
  assert.ok(err.message.includes('"PW": ["https://new.test"]'));
  assert.match(err.message, /currently approved[^.]*none/i);
});

test('a missing policy file is stated, with the path to create', () => {
  const security = { source: { path: FILE, found: false } };
  const err = caught(() => assertSecretApproved(security, 'PW', 'https://new.test/', PASSWORD));
  assert.match(err.message, /no policy file was found/i);
  assert.ok(err.message.includes(FILE));
  assert.ok(err.message.includes('{"env":{"PW":["https://new.test"]}}'));
});

test('a policy without a file says so and points to the user file and --security', () => {
  const err = caught(() => assertSecretApproved(undefined, 'PW', 'https://new.test/', PASSWORD));
  assert.match(err.message, /no policy file/i);
  assert.match(err.message, /~\/\.omnihop\/security\.json/);
  assert.match(err.message, /--security=<path>/);
  assert.doesNotMatch(err.message, /omnihop\.config\.json/);
});

test('a non-password target that is not yet approved is offered the anyField form with a warning', () => {
  const err = caught(() => assertSecretApproved(loaded({}), 'U', 'https://new.test/', { passwordField: false }));
  assert.ok(err.message.includes('{"origin":"https://new.test","anyField":true}'));
  assert.match(err.message, /not a password field|input\[type=password\]/);
});

test('every unapproved name and origin is reported at once, with frame roles', () => {
  const err = caught(() => assertSecretsApproved(
    loaded({}), ['USER', 'PW'], ['https://frame.test/', 'https://mid.test/', 'https://top.test/'], PASSWORD
  ));
  for (const text of ['"USER"', '"PW"', 'iframe https://frame.test', 'parent frame https://mid.test', 'top page https://top.test']) {
    assert.ok(err.message.includes(text), `${text} in ${err.message}`);
  }
  assert.strictEqual(err.problems.length, 6);
});

test('resolveApprovedSecrets reports all names together', () => {
  const err = caught(() => resolveApprovedSecrets('{{env:A}} {{env:B}}', {
    env: { A: '1', B: '2' }, security: loaded({}), pageUrls: ['https://x.test/'], passwordField: true,
  }));
  assert.match(err.message, /"A"/);
  assert.match(err.message, /"B"/);
});

test('suggesting an http origin warns that it is cleartext', () => {
  const err = caught(() => assertSecretApproved(loaded({}), 'PW', 'http://plain.test/', PASSWORD));
  assert.match(err.message, /cleartext/);
});

test('about:blank and srcdoc frames are refused, naming the parent, with nothing to add', () => {
  for (const url of ['about:blank', 'about:srcdoc']) {
    const err = caught(() => assertSecretApproved(loaded({ PW: ['https://top.test'] }), 'PW', [url, 'https://top.test/'], PASSWORD));
    assert.match(err.message, /about:blank\/srcdoc/);
    assert.match(err.message, /cannot be approved/);
    assert.ok(err.message.includes('inside https://top.test'));
    assert.doesNotMatch(err.message, /append|add this/i);
  }
});

test('no approval is suggested when part of the chain can never be approved', () => {
  const err = caught(() => assertSecretApproved(
    loaded({}), 'PW', ['https://frame.test/', 'about:blank', 'https://top.test/'], PASSWORD
  ));
  assert.ok(err.message.includes('inside https://top.test'));
  assert.doesNotMatch(err.message, /append|add this/i);
});

test('an undefined URL in the chain is a denial, never skipped', () => {
  const security = loaded({ PW: ['https://a.test'] });
  for (const urls of [['https://a.test/', undefined], [undefined, 'https://a.test/'], [undefined], [], undefined, null]) {
    assert.throws(() => assertSecretApproved(security, 'PW', urls, PASSWORD), PolicyError);
  }
});

// --- project and flow files ----------------------------------------------------------

test('a security key in project or flow config is rejected, pointing to the user file', () => {
  assert.doesNotThrow(() => assertNoProjectSecurity({ sitesDir: './x' }, '/p/omnihop.config.json'));
  for (const config of [{ security: {} }, { 'security.env': {} }]) {
    const err = caught(() => assertNoProjectSecurity(config, '/p/omnihop.config.json'));
    assert.strictEqual(err.code, 'PROJECT_SECURITY_KEY');
    assert.ok(err.message.includes('/p/omnihop.config.json'));
    assert.match(err.message, /~\/\.omnihop\/security\.json/);
  }
  assert.match(caught(() => assertNoFlowSecurity({ config: { security: {} } })).message, /~\/\.omnihop\/security\.json/);
});

// --- file: provenance ------------------------------------------------------------------

const FILES = { allowFileUrls: true };

test('file: needs a stated provenance: the start URL or another local page', () => {
  assert.throws(() => assertNavigationAllowed('file:///a', { security: FILES }), PolicyError);
  assert.doesNotThrow(() => assertNavigationAllowed('file:///a', { security: FILES, startUrl: true }));
  assert.doesNotThrow(() => assertNavigationAllowed('file:///a', { security: FILES, fromUrl: 'file:///b' }));
  for (const fromUrl of ['https://w.test/', 'about:blank', null]) {
    assert.throws(() => assertNavigationAllowed('file:///a', { security: FILES, fromUrl, startUrl: true }), PolicyError);
  }
});

test('a detail href to a local file is denied when the source page is unknown', () => {
  assert.throws(() => classifyDetailHref('file:///a', { security: FILES }), PolicyError);
  assert.throws(() => classifyDetailHref('file:///a', { security: FILES, startUrl: true }), PolicyError);
  assert.strictEqual(classifyDetailHref('file:///a', { security: FILES, fromUrl: 'file:///b' }).action, 'open');
});

test('the file: opt-in message says it applies to every flow', () => {
  const err = caught(() => assertNavigationAllowed('file:///a', { security: loaded({}) }));
  assert.match(err.message, /every flow/);
  assert.ok(err.message.includes(FILE));
});

const nav = (url) => ({ kind: 'action', action: { name: 'navigate', url } });
const where = (flow) => findDisallowedFlowUrls(flow, FILES).map((p) => p.where);

test('static check flags a flow that navigates from the web to a local file', () => {
  assert.deepStrictEqual(where({ startUrl: 'https://w.test/', steps: [nav('file:///a')] }), ['steps[0]']);
  assert.deepStrictEqual(
    where({ startUrl: 'file:///a', steps: [nav('file:///a'), nav('https://w.test/'), nav('file:///b')] }),
    ['steps[2]']
  );
  assert.deepStrictEqual(where({ steps: [nav('file:///a')] }), ['steps[0]']);
});

test('static check flags a file navigate that a loop reaches again after the web', () => {
  const flow = {
    startUrl: 'file:///a',
    steps: [{ kind: 'repeat', body: [nav('file:///b'), nav('https://w.test/')] }],
  };
  assert.deepStrictEqual(where(flow), ['steps[0].body[0]']);
});

test('static check accepts an all-local flow and tolerates null or malformed steps', () => {
  const flow = { startUrl: 'file:///a', steps: [null, nav('file:///b'), { kind: 'repeat', body: [null] }, { body: 'x' }] };
  assert.deepStrictEqual(where(flow), []);
});

// --- INVALID_POLICY -----------------------------------------------------------------

test('every policy error is reported at once, with the file and corrected values', () => {
  const err = caught(() => normalizeSecurity(loaded({
    A: ['example.com', 'https://b.test/login?token=sekrit', 'https://*.c.test'],
    B: 'https://d.test',
  }, { allowFileUrls: 'true' })));
  assert.strictEqual(err.code, 'INVALID_POLICY');
  assert.ok(err.message.includes(FILE));
  assert.strictEqual(err.problems.length, 5);
  for (const text of [
    '"https://example.com"', '"https://b.test"', '["https://d.test"]', 'allowFileUrls', 'security.env.A', 'security.env.B',
  ]) {
    assert.ok(err.message.includes(text), `${text} in ${err.message}`);
  }
  assert.doesNotMatch(err.message, /sekrit/);
});

test('userinfo in a policy entry is masked', () => {
  for (const entry of ['https://bob:hunter2@x.test', 'bob:hunter2@x.test', { origin: 'https://bob:hunter2@x.test' }]) {
    const err = caught(() => normalizeSecurity({ env: { A: [entry] } }));
    assert.doesNotMatch(err.message, /hunter2|bob/);
    assert.match(err.message, /\*\*\*@/);
  }
  const flat = caught(() => normalizeSecurity({ A: ['https://bob:hunter2@x.test'] }));
  assert.doesNotMatch(flat.message, /hunter2/);
});

test('flat and dotted forms suggest security.env.NAME', () => {
  for (const raw of [{ PW: ['https://a.test'] }, { 'env.PW': ['https://a.test'] }, { 'security.env.PW': ['https://a.test'] }]) {
    const err = caught(() => normalizeSecurity(raw));
    assert.match(err.message, /security\.env\.PW/);
    assert.ok(err.message.includes('{"env":{"PW":["https://a.test"]}}'));
  }
});

// --- placeholders -----------------------------------------------------------------

for (const text of [
  '{{ env:PW }}', '{{env: PW}}', '{{env:PW }}', '{{env PW}}', '{{env:}}', '{{env:PW}', '{{env:PW',
  '{{ENV:PW}}', '{{env:P-W}}', '{{env:1PW}}', 'ok {{env:PW}} then {{env.PW}}',
]) {
  test(`malformed placeholder ${JSON.stringify(text)} is rejected, never typed literally`, () => {
    assert.throws(() => resolveSecrets(text, { PW: 'v' }), /malformed/i);
    assert.throws(
      () => resolveApprovedSecrets(text, { env: { PW: 'v' }, security: loaded({ PW: ['https://a.test'] }), pageUrls: 'https://a.test/', passwordField: true }),
      /malformed/i
    );
  });
}

test('unrelated braces are left alone', () => {
  for (const text of ['{{name}}', '{{environment}}', '{env:PW}', '{{env:PW}}}']) {
    assert.doesNotThrow(() => resolveSecrets(text, { PW: 'v' }));
  }
});

test('preflight reports malformed placeholders by location without echoing text', () => {
  const fill = (text) => ({ kind: 'action', action: { name: 'fill', text } });
  const report = preflightSecrets([null, { kind: 'repeat', body: [fill('literal-pass {{ env:PW }}')] }], { env: {} });
  assert.deepStrictEqual(report.malformed, ['steps[1].body[0]']);
  assert.doesNotMatch(JSON.stringify(report), /literal-pass/);
});

test('null steps are tolerated', () => {
  assert.deepStrictEqual(findSecretRefs([null, undefined, { kind: 'repeat', body: [null] }]), []);
  assert.deepStrictEqual(findSecretRefs(null), []);
});

test('an empty variable counts as missing', () => {
  assert.throws(() => resolveSecrets('{{env:E}}', { E: '' }), /Missing environment variable "E"/);
  const steps = [{ kind: 'action', action: { name: 'fill', text: '{{env:E}}' } }];
  assert.deepStrictEqual(preflightSecrets(steps, { env: { E: '' } }).missing, ['E']);
});
