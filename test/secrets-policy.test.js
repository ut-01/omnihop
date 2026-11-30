// The origin-checked half of src/secrets.js: pure resolution under a policy, error
// redaction, and fillWithSecrets against real Chromium with two local origins.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { inspect } = require('node:util');
const { chromium } = require('playwright');

const {
  resolveSecrets,
  resolveApprovedSecrets,
  preflightSecrets,
  redactSecrets,
  fillWithSecrets,
  createSecretRegistry,
} = require('../src/secrets');

const SECRET = 'S3CRET-"quoted"\\value';
const ENV = { PW: SECRET };
const allow = (...origins) => ({ env: { PW: origins } });
const HOME = 'https://example.com/login';

// Nothing about a thrown error - message, stack, attached properties - may carry it.
function assertClean(err) {
  assert.doesNotMatch(`${err.message}\n${err.stack}\n${inspect(err, { depth: 8 })}`, /S3CRET/);
}

// --- pure ------------------------------------------------------------------------

test('resolveSecrets never substitutes inherited object properties', () => {
  for (const name of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    assert.throws(() => resolveSecrets(`{{env:${name}}}`, {}), /Missing environment variable/);
  }
});

test('resolveApprovedSecrets substitutes on an approved origin', () => {
  const out = resolveApprovedSecrets('a {{env:PW}} b', { env: ENV, security: allow('https://example.com'), pageUrls: [HOME], passwordField: true });
  assert.strictEqual(out, `a ${SECRET} b`);
});

test('resolveApprovedSecrets denies by default and does not leak the value', () => {
  for (const opts of [
    { env: ENV, pageUrls: [HOME] },
    { env: ENV, security: allow('https://other.test'), pageUrls: [HOME] },
    { env: ENV, security: allow('https://example.com') },
    { env: ENV, security: allow('https://example.com'), pageUrls: ['file:///tmp/x.html'] },
  ]) {
    assert.throws(() => resolveApprovedSecrets('{{env:PW}}', opts), (err) => {
      assert.strictEqual(err.code, 'SECRET_NOT_APPROVED');
      assertClean(err);
      return true;
    });
  }
  assert.throws(() => resolveApprovedSecrets('{{env:PW}}'), /not approved|refus/i);
});

test('one unapproved name fails the whole string', () => {
  assert.throws(
    () => resolveApprovedSecrets('{{env:PW}}{{env:OTHER}}', {
      env: { ...ENV, OTHER: 'x' }, security: allow('https://example.com'), pageUrls: [HOME],
    }),
    /"OTHER"/
  );
});

test('an unapproved variable is refused as unapproved whether or not it is set', () => {
  assert.throws(() => resolveApprovedSecrets('{{env:NOPE}}', { env: {}, pageUrls: [HOME] }), /not approved/);
});

test('text without a placeholder passes through regardless of origin or policy', () => {
  assert.strictEqual(resolveApprovedSecrets('plain', { pageUrls: ['file:///x'] }), 'plain');
  assert.strictEqual(resolveApprovedSecrets('plain'), 'plain');
});

test('a secret value containing a placeholder is not expanded again', () => {
  const out = resolveApprovedSecrets('{{env:PW}}', {
    env: { PW: '{{env:OTHER}}', OTHER: 'nope' }, security: allow('https://example.com'), pageUrls: [HOME], passwordField: true,
  });
  assert.strictEqual(out, '{{env:OTHER}}');
});

test('preflightSecrets lists missing and never-approved names, and no values', () => {
  const fill = (text) => ({ kind: 'action', action: { name: 'fill', text } });
  const steps = [fill('{{env:PW}}'), { kind: 'repeat', body: [fill('{{env:GONE}}'), fill('{{env:EMPTY_LIST}}')] }];
  assert.deepStrictEqual(
    preflightSecrets(steps, {
      env: { PW: SECRET, EMPTY_LIST: 'x' },
      security: { env: { PW: ['https://example.com'], GONE: ['https://example.com'], EMPTY_LIST: [] } },
    }),
    { missing: ['GONE'], unapproved: ['EMPTY_LIST'], malformed: [] }
  );
  assert.deepStrictEqual(preflightSecrets(steps, { env: {} }).unapproved, ['PW', 'GONE', 'EMPTY_LIST']);
});

test('redactSecrets removes raw and JSON-escaped values', () => {
  const text = `raw ${SECRET} escaped ${JSON.stringify(SECRET)}`;
  const out = redactSecrets(text, { PW: SECRET, EMPTY: '' });
  assert.doesNotMatch(out, /S3CRET/);
  assert.match(out, /\[redacted:PW\]/);
});

test('redactSecrets handles one secret containing another', () => {
  const out = redactSecrets('abcdef', { SHORT: 'abc', LONG: 'abcdef' });
  assert.strictEqual(out, '[redacted:LONG]');
});

// --- fillWithSecrets, in a real browser ------------------------------------------

let browser;
let trusted;
let other;

function serve() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    res.setHeader('content-type', 'text/html');
    if (url.pathname === '/redirect') {
      res.writeHead(302, { location: url.searchParams.get('to') });
      return res.end();
    }
    if (url.pathname === '/frame') {
      return res.end(`<iframe src="${url.searchParams.get('src')}"></iframe>`);
    }
    if (url.pathname === '/disabled') return res.end('<input id="f" type="password" disabled>');
    return res.end('<input id="f" type="password">');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` }));
  });
}

test.before(async () => {
  [trusted, other] = await Promise.all([serve(), serve()]);
  browser = await chromium.launch({ headless: true });
});
test.after(async () => {
  await browser?.close();
  trusted?.server.close();
  other?.server.close();
});

async function withPage(fn) {
  const context = await browser.newContext();
  try {
    return await fn(await context.newPage());
  } finally {
    await context.close();
  }
}

const options = (security) => ({ env: ENV, security, registry: createSecretRegistry(), timeout: 1000 });

test('fills the real value on an approved origin', async () => {
  await withPage(async (page) => {
    await page.goto(trusted.origin);
    await fillWithSecrets(page.locator('#f'), '{{env:PW}}', options(allow(trusted.origin)));
    assert.strictEqual(await page.locator('#f').inputValue(), SECRET);
  });
});

test('leaves the field empty after a redirect to an unapproved origin', async () => {
  await withPage(async (page) => {
    await page.goto(`${trusted.origin}/redirect?to=${encodeURIComponent(other.origin)}`);
    await assert.rejects(
      fillWithSecrets(page.locator('#f'), '{{env:PW}}', options(allow(trusted.origin))),
      (err) => { assert.ok(err.message.includes(other.origin)); assertClean(err); return true; }
    );
    assert.strictEqual(await page.locator('#f').inputValue(), '');
  });
});

test('checks the iframe the element lives in, not only the top page', async () => {
  await withPage(async (page) => {
    await page.goto(`${trusted.origin}/frame?src=${encodeURIComponent(other.origin)}`);
    const field = page.frameLocator('iframe').locator('#f');
    await assert.rejects(
      fillWithSecrets(field, '{{env:PW}}', options(allow(trusted.origin))),
      (err) => err.code === 'SECRET_NOT_APPROVED' && err.message.includes(other.origin)
    );
    assert.strictEqual(await field.inputValue(), '');
  });
});

test('an approved iframe inside an unapproved page is refused until both are approved', async () => {
  await withPage(async (page) => {
    await page.goto(`${other.origin}/frame?src=${encodeURIComponent(trusted.origin)}`);
    const field = page.frameLocator('iframe').locator('#f');
    await assert.rejects(fillWithSecrets(field, '{{env:PW}}', options(allow(trusted.origin))), /not approved/);
    assert.strictEqual(await field.inputValue(), '');
    await fillWithSecrets(field, '{{env:PW}}', options(allow(trusted.origin, other.origin)));
    assert.strictEqual(await field.inputValue(), SECRET);
  });
});

test('a Playwright failure while filling is reported without the value', async () => {
  await withPage(async (page) => {
    await page.goto(`${trusted.origin}/disabled`);
    await assert.rejects(
      fillWithSecrets(page.locator('#f'), '{{env:PW}}', options(allow(trusted.origin))),
      (err) => {
        assert.match(err.message, /\{\{env:PW\}\}/);
        assert.match(err.message, /Timeout/);
        assert.strictEqual(err.name, 'TimeoutError');
        assertClean(err);
        return true;
      }
    );
  });
});

test('a literal fill needs no policy and keeps working on a file-like opaque page', async () => {
  await withPage(async (page) => {
    await page.setContent('<input id="f">');
    await fillWithSecrets(page.locator('#f'), 'literal', { env: ENV });
    assert.strictEqual(await page.locator('#f').inputValue(), 'literal');
    await assert.rejects(fillWithSecrets(page.locator('#f'), '{{env:PW}}', options(allow(trusted.origin))), /not approved|refus/i);
  });
});
