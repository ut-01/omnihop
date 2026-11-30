// Read-back protection (the per-run registry), the password-field default and surviving
// a re-rendering page, the last two against real Chromium on a local server.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { inspect } = require('node:util');
const { chromium } = require('playwright');

const { createSecretRegistry, redactForLog, fillWithSecrets } = require('../src/secrets');

// Every character class that gets re-encoded somewhere on the way out.
const SECRET = 'Zq9 "x"&<y>\'z\\/?=+';

function registryWith(value = SECRET, name = 'PW') {
  const registry = createSecretRegistry();
  registry.add(name, value);
  return registry;
}

const clean = (value) => assert.doesNotMatch(inspect(value, { depth: 10, breakLength: Infinity }), /Zq9/);

// --- registry ------------------------------------------------------------------

test('an unused registry changes nothing and allows artifacts', () => {
  const registry = createSecretRegistry();
  assert.strictEqual(registry.hasSecrets, false);
  assert.strictEqual(registry.canCaptureArtifacts(), true);
  assert.strictEqual(registry.redactString('abc'), 'abc');
});

test('once a secret is registered, screenshots and HTML should not be captured', () => {
  const registry = registryWith();
  assert.strictEqual(registry.hasSecrets, true);
  assert.strictEqual(registry.canCaptureArtifacts(), false);
});

test('redactString removes raw, JSON, URL and form encodings', () => {
  const registry = registryWith();
  for (const form of [
    SECRET, JSON.stringify(SECRET), encodeURIComponent(SECRET),
    encodeURIComponent(SECRET).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
    new URLSearchParams({ q: SECRET }).toString(),
  ]) {
    const out = registry.redactString(`before ${form} after`);
    assert.doesNotMatch(out, /Zq9/, form);
    assert.match(out, /\[redacted:PW\]/);
    assert.match(out, /^before .* after$/);
  }
});

test('redactHtml removes text and attribute escapings', () => {
  const registry = registryWith();
  const amp = SECRET.replace(/&/g, '&amp;');
  for (const html of [
    `<p>${amp.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`,
    `<input value="${amp.replace(/"/g, '&quot;')}">`,
    `<input value="${amp.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}">`,
    `<p>${amp.replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`,
  ]) {
    assert.doesNotMatch(registry.redactHtml(html), /Zq9/, html);
  }
});

test('trimmed text and single lines of a multi-line secret are removed', () => {
  assert.strictEqual(registryWith('  padded-value  ').redactString('[padded-value]'), '[[redacted:PW]]');
  const key = 'first-line-of-key\nsecond-line-of-key';
  const registry = registryWith(key, 'KEY');
  assert.doesNotMatch(registry.redactString('error: first-line-of-key'), /first-line/);
  assert.doesNotMatch(registry.redactString('first-line-of-keysecond-line-of-key'), /line-of-key/);
});

test('overlapping and nested secrets leave no fragment behind', () => {
  const registry = createSecretRegistry();
  registry.add('A', 'abcdef');
  registry.add('B', 'defghi');
  registry.add('C', 'bcd');
  assert.strictEqual(registry.redactString('<abcdefghi>'), '<[redacted:A]>');
});

test('replacement labels are not themselves rewritten', () => {
  const registry = createSecretRegistry();
  registry.add('A', 'longer-secret');
  registry.add('B', 'act');
  assert.strictEqual(registry.redactString('longer-secret'), '[redacted:A]');
});

test('redactDeep cleans records, payloads and numbers without mutating the input', () => {
  const registry = registryWith();
  registry.add('PIN', '48151623');
  const input = {
    title: `hello ${SECRET}`, list: [{ url: `https://x.test/?p=${encodeURIComponent(SECRET)}` }],
    actual: 48151623, passed: false, nothing: null, when: new Date(0),
  };
  input.self = input;
  const out = registry.redactDeep(input);
  clean(out);
  assert.strictEqual(out.actual, '[redacted:PIN]');
  assert.strictEqual(out.passed, false);
  assert.strictEqual(out.nothing, null);
  assert.deepStrictEqual(out.when, new Date(0));
  assert.strictEqual(out.self, out);
  assert.ok(input.title.includes(SECRET), 'input untouched');
});

test('redactError cleans message, stack, properties and cause, keeping identity', () => {
  const registry = registryWith();
  class AssertionLike extends Error {}
  const err = new AssertionLike(`got ${SECRET}`, { cause: new Error(`cause ${SECRET}`) });
  err.code = 'ASSERT_FAILED';
  err.fatal = true;
  err.actual = { text: SECRET };
  const out = registry.redactError(err);
  assert.strictEqual(out, err);
  assert.ok(out instanceof AssertionLike);
  assert.strictEqual(out.code, 'ASSERT_FAILED');
  assert.strictEqual(out.fatal, true);
  clean(out);
  clean(out.stack);
});

test('registries are per run, while redactForLog covers every value this process resolved', () => {
  const first = registryWith('first-run-value', 'ONE');
  const second = registryWith('second-run-value', 'TWO');
  assert.strictEqual(first.redactString('second-run-value'), 'second-run-value');
  assert.strictEqual(second.redactString('second-run-value'), '[redacted:TWO]');
  assert.deepStrictEqual(
    redactForLog({ message: 'first-run-value second-run-value' }),
    { message: '[redacted:ONE] [redacted:TWO]' }
  );
});

// --- real browser ---------------------------------------------------------------

let browser;
let site;
let elsewhere;

const PAGES = {
  '/': '<input id="f" type="password">',
  '/text': '<input id="f" type="text">',
  '/label': '<label id="f" for="g">name</label><input id="g">',
  '/disabled': '<input id="f" type="password" disabled>',
  // Replaces the (disabled) field repeatedly, then settles on an enabled one.
  '/rerender': `<div id="r"><input id="f" type="password" disabled></div><script>
    let n = 0;
    const timer = setInterval(() => {
      n += 1;
      const done = n >= 10;
      if (done) clearInterval(timer);
      r.innerHTML = '<input id="f" type="password"' + (done ? '' : ' disabled') + '>';
    }, 40);
  </script>`,
  '/srcdoc': '<iframe srcdoc="<input id=f type=password>"></iframe>',
};

function serve() {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(PAGES[req.url] ?? PAGES['/']);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` }));
  });
}

test.before(async () => {
  [site, elsewhere] = await Promise.all([serve(), serve()]);
  browser = await chromium.launch({ headless: true });
});
test.after(async () => {
  await browser?.close();
  site?.server.close();
  elsewhere?.server.close();
});

async function withPage(path, fn) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(site.origin + path);
    return await fn(page);
  } finally {
    await context.close();
  }
}

const options = (entries = [site.origin], extra = {}) => ({
  env: { PW: SECRET }, security: { env: { PW: entries } }, registry: createSecretRegistry(), timeout: 3000, ...extra,
});

// Runs `between` after the element is pinned and before it is filled, `times` times.
function interrupted(locator, between, times = 1) {
  const counter = { pins: 0 };
  return {
    counter,
    elementHandle: async (opts) => {
      const handle = await locator.elementHandle(opts);
      counter.pins += 1;
      if (counter.pins <= times) {
        const fill = handle.fill.bind(handle);
        handle.fill = async (...args) => { await between(); return fill(...args); };
      }
      return handle;
    },
  };
}

const replaceField = (page, type = 'password') => page.locator('#f').evaluate((el, t) => {
  const next = document.createElement('input');
  next.id = 'f';
  next.type = t;
  el.replaceWith(next);
}, type);

test('a fill records the value in the run registry', async () => {
  await withPage('/', async (page) => {
    const opts = options();
    await fillWithSecrets(page.locator('#f'), '{{env:PW}}', opts);
    assert.strictEqual(await page.locator('#f').inputValue(), SECRET);
    assert.strictEqual(opts.registry.redactString(await page.locator('#f').inputValue()), '[redacted:PW]');
  });
});

test('a placeholder fill without a registry is refused before anything is typed', async () => {
  await withPage('/', async (page) => {
    await assert.rejects(
      fillWithSecrets(page.locator('#f'), '{{env:PW}}', { ...options(), registry: undefined }),
      /registry/
    );
    assert.strictEqual(await page.locator('#f').inputValue(), '');
  });
});

test('a malformed placeholder is never typed', async () => {
  await withPage('/', async (page) => {
    await assert.rejects(fillWithSecrets(page.locator('#f'), '{{ env:PW }}', options()), /malformed/);
    assert.strictEqual(await page.locator('#f').inputValue(), '');
  });
});

for (const path of ['/text', '/label']) {
  test(`a secret is not typed into a non-password field (${path}) without anyField`, async () => {
    await withPage(path, async (page) => {
      const opts = options();
      await assert.rejects(fillWithSecrets(page.locator('#f'), '{{env:PW}}', opts), { code: 'SECRET_FIELD_NOT_ALLOWED' });
      assert.strictEqual(await page.locator(path === '/label' ? '#g' : '#f').inputValue(), '');
      assert.strictEqual(opts.registry.hasSecrets, false);
    });
  });
}

test('anyField allows a text field on that origin', async () => {
  await withPage('/text', async (page) => {
    await fillWithSecrets(page.locator('#f'), '{{env:PW}}', options([{ origin: site.origin, anyField: true }]));
    assert.strictEqual(await page.locator('#f').inputValue(), SECRET);
  });
});

test('a srcdoc iframe is refused with its parent named', async () => {
  await withPage('/srcdoc', async (page) => {
    await assert.rejects(
      fillWithSecrets(page.frameLocator('iframe').locator('#f'), '{{env:PW}}', options()),
      (err) => err.message.includes('about:blank/srcdoc') && err.message.includes(`inside ${site.origin}`)
    );
  });
});

test('a field replaced between pinning and filling is pinned again and filled', async () => {
  await withPage('/', async (page) => {
    const target = interrupted(page.locator('#f'), () => replaceField(page));
    await fillWithSecrets(target, '{{env:PW}}', options());
    assert.strictEqual(target.counter.pins, 2);
    assert.strictEqual(await page.locator('#f').inputValue(), SECRET);
  });
});

test('a page that keeps re-rendering the field is filled once it settles', async () => {
  await withPage('/rerender', async (page) => {
    await fillWithSecrets(page.locator('#f'), '{{env:PW}}', options());
    assert.strictEqual(await page.locator('#f').inputValue(), SECRET);
  });
});

test('the retry re-checks the field type', async () => {
  await withPage('/', async (page) => {
    const target = interrupted(page.locator('#f'), () => replaceField(page, 'text'));
    await assert.rejects(fillWithSecrets(target, '{{env:PW}}', options()), { code: 'SECRET_FIELD_NOT_ALLOWED' });
    assert.strictEqual(await page.locator('#f').inputValue(), '');
  });
});

test('the retry re-checks the origin: navigating away never receives the secret', async () => {
  await withPage('/', async (page) => {
    const target = interrupted(page.locator('#f'), () => page.goto(elsewhere.origin));
    await assert.rejects(fillWithSecrets(target, '{{env:PW}}', options()), (err) => {
      assert.strictEqual(err.code, 'SECRET_NOT_APPROVED');
      clean(err);
      return true;
    });
    assert.strictEqual(await page.locator('#f').inputValue(), '');
  });
});

test('all retries share one deadline', async () => {
  await withPage('/', async (page) => {
    const target = interrupted(page.locator('#f'), () => replaceField(page), Infinity);
    const started = Date.now();
    await assert.rejects(fillWithSecrets(target, '{{env:PW}}', options(undefined, { timeout: 700 })), (err) => {
      assert.strictEqual(err.name, 'TimeoutError');
      clean(err);
      return true;
    });
    assert.ok(Date.now() - started < 2500, `took ${Date.now() - started}ms`);
    assert.ok(target.counter.pins > 1);
  });
});

test('a later failure that quotes an earlier secret is redacted', async () => {
  await withPage('/', async (page) => {
    const opts = options();
    await fillWithSecrets(page.locator('#f'), '{{env:PW}}', opts);
    // Strict-mode violations print the matching elements, attributes included.
    await page.evaluate((v) => {
      for (let i = 0; i < 2; i += 1) {
        const el = document.createElement('input');
        el.className = 'dup';
        el.setAttribute('value', v);
        document.body.append(el);
      }
    }, 'Zq9-plain');
    opts.registry.add('OTHER', 'Zq9-plain');
    await assert.rejects(fillWithSecrets(page.locator('.dup'), '{{env:PW}}', opts), (err) => { clean(err); return true; });
  });
});
