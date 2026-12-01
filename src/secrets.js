// secrets.js
//
// Resolves `{{env:NAME}}` placeholders inside a recorded `fill` step's `text` at
// replay time. Recording still captures whatever was typed verbatim (see ir.js's
// cleanAction) - there is no reliable signal in Playwright's action stream to tell
// "this was a password field" apart from any other text input, so this is a purely
// additive, opt-in-by-syntax mechanism: a literal fill value with no `{{env:...}}`
// in it is untouched. The documented workflow is to record normally, then hand-edit
// the fill step's `text` in flow.json to a placeholder before the file is ever
// committed - the same "flow.json is hand-editable" model already used for
// reordering selector candidates.
//
// A flow.json may come from somebody else, so replay must only ever fill through
// fillWithSecrets(), which requires the variable to be approved for the page's origin
// and field by the user's own security policy (see policy.js), and records every value
// it types in a per-run registry so it can be removed from whatever the run writes out.
// resolveSecrets() is the unchecked substitution underneath and enforces nothing.
const { PolicyError, assertSecretsApproved, normalizeSecurity } = require('./policy');

const { walkSteps } = require('./steps');

const PLACEHOLDER = /\{\{env:([A-Za-z_][A-Za-z0-9_]*)\}\}/g;
// Anything that opens like a placeholder but is not exactly one.
const MALFORMED = /\{\{\s*env\b/i;
const DEFAULT_FILL_TIMEOUT_MS = 30000;
const RETRY_PAUSE_MS = 50;
// Shorter lines of a multi-line secret are too likely to be ordinary text.
const MIN_LINE_LENGTH = 8;
// A shorter secret matches ordinary text, and is worth a warning.
const SHORT_SECRET_LENGTH = 6;

// Lower case one UTF-16 unit at a time, so that positions in the result are positions in
// the original (a few characters have a longer lower case, and are left alone).
const foldCase = (text) => text.replace(/[A-Z]|[^\x00-\x7f]/g, (character) => {
  const lower = character.toLowerCase();
  return lower.length === 1 ? lower : character;
});

const isMalformed = (text) => MALFORMED.test(text.replace(PLACEHOLDER, '\u0000'));

// Typing `{{ env:PW }}` into a site literally would look like a working run.
function assertWellFormed(text) {
  if (isMalformed(text)) {
    const err = new Error('malformed {{env:...}} placeholder in a fill step\'s text; write exactly {{env:NAME}}');
    err.code = 'MALFORMED_PLACEHOLDER';
    throw err;
  }
}

const placeholderNames = (text) => [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]))];

// Own properties only: {{env:toString}} must be "missing", not a function's source.
const readEnv = (env, name) => (Object.prototype.hasOwnProperty.call(env, name) ? env[name] : undefined);
const isMissing = (value) => value === undefined || value === '';

// UNCHECKED - no origin approval. Replaces every `{{env:NAME}}` in `text` with
// `env[NAME]`. Throws rather than silently typing the literal placeholder string (or
// nothing) into the site - that would look like a working run while quietly breaking
// every login it touches.
function resolveSecrets(text, env = process.env) {
  assertWellFormed(text);
  return text.replace(PLACEHOLDER, (match, name) => {
    const value = readEnv(env, name);
    if (isMissing(value)) {
      throw new Error(`Missing environment variable "${name}" (unset or empty) required by a fill step's {{env:${name}}} placeholder`);
    }
    return value;
  });
}

const fillText = (step) => (
  step.kind === 'action' && step.action?.name === 'fill' && typeof step.action.text === 'string'
    ? step.action.text
    : null
);

// Recursively walks a flow's steps collecting every `{{env:NAME}}` reference found
// in any fill step's text, for a preflight check (fail before launching a browser,
// not mid-run).
function findSecretRefs(steps) {
  const names = new Set();
  walkSteps(steps, (step) => {
    for (const name of placeholderNames(fillText(step) ?? '')) names.add(name);
  });
  return [...names];
}

// --- redaction -----------------------------------------------------------------

function escapeHtml(value, characters, apostrophe) {
  const entities = { '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": apostrophe };
  let out = value.replace(/&/g, '&amp;').replace(/ /g, '&nbsp;');
  for (const character of characters) out = out.split(character).join(entities[character]);
  return out;
}

function urlForms(value) {
  const forms = [new URLSearchParams({ v: value }).toString().slice(2)];
  for (const encode of [encodeURIComponent, encodeURI]) {
    try {
      forms.push(encode(value));
    } catch { /* a lone surrogate cannot be percent-encoded */ }
  }
  // The URL parser percent-encodes a different set in each component.
  for (const part of ['pathname', 'search', 'hash']) {
    const url = new URL('http://h/');
    url[part] = value;
    forms.push(url[part].slice(1));
  }
  return forms.flatMap((form) => [form, form.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase())]);
}

// Every spelling a value is likely to take on its way out: as is, as innerText or an
// input would trim it, line by line, JSON-escaped, URL-encoded and HTML-escaped.
function secretForms(value) {
  const bases = [value, value.trim(), value.replace(/[\r\n]/g, '')];
  if (/[\r\n]/.test(value)) {
    bases.push(...value.split(/[\r\n]+/).map((line) => line.trim()).filter((line) => line.length >= MIN_LINE_LENGTH));
  }
  const forms = new Set();
  for (const base of bases) {
    forms.add(base);
    forms.add(JSON.stringify(base).slice(1, -1));
    for (const form of urlForms(base)) forms.add(form);
    for (const characters of ['<>', '"', '"<>', '"\'<>']) {
      for (const apostrophe of ['&#39;', '&#x27;']) forms.add(escapeHtml(base, characters, apostrophe));
    }
  }
  forms.delete('');
  return forms;
}

// One pass over the original text: overlapping matches are merged, so no fragment of a
// second secret survives and a label is never rewritten.
function redactText(text, forms) {
  if (!forms.size) return text;
  const spans = [];
  // A site may show a user name or a token in another case than it was typed in.
  const folded = foldCase(text);
  for (const [exact, name] of forms) {
    const form = foldCase(exact);
    for (let at = folded.indexOf(form); at !== -1; at = folded.indexOf(form, at + 1)) {
      spans.push({ start: at, end: at + form.length, name });
    }
  }
  if (!spans.length) return text;
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [spans[0]];
  for (const span of spans.slice(1)) {
    const last = merged[merged.length - 1];
    if (span.start < last.end) last.end = Math.max(last.end, span.end);
    else merged.push(span);
  }
  let out = '';
  let done = 0;
  for (const { start, end, name } of merged) {
    out += `${text.slice(done, start)}[redacted:${name}]`;
    done = end;
  }
  return out + text.slice(done);
}

// Redacted deep copy of strings, numbers, arrays and objects. Object keys are kept:
// they are field names chosen by the flow, and renaming them would break output files.
function redactValue(value, forms, seen = new Map()) {
  if (typeof value === 'string') return redactText(value, forms);
  if (typeof value === 'number' || typeof value === 'bigint') {
    const text = String(value);
    const redacted = redactText(text, forms);
    return redacted === text ? value : redacted;
  }
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date || value instanceof RegExp || ArrayBuffer.isView(value)) return value;
  if (seen.has(value)) return seen.get(value);

  if (value instanceof Map || value instanceof Set) {
    const copy = new value.constructor();
    seen.set(value, copy);
    for (const [key, item] of value.entries()) {
      if (value instanceof Map) copy.set(key, redactValue(item, forms, seen));
      else copy.add(redactValue(item, forms, seen));
    }
    return copy;
  }

  const copy = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value));
  seen.set(value, copy);
  const keys = value instanceof Error
    ? [...new Set(['message', 'stack', 'cause', ...Object.keys(value)])].filter((key) => value[key] !== undefined)
    : Object.keys(value);
  for (const key of keys) {
    Object.defineProperty(copy, key, {
      value: redactValue(value[key], forms, seen), writable: true, enumerable: true, configurable: true,
    });
  }
  return copy;
}

// In place, so the error keeps its class, `code` and `fatal` flag when rethrown.
function redactErrorInPlace(err, forms, seen = new Set()) {
  if (!(err instanceof Error)) return redactValue(err, forms);
  if (seen.has(err)) return err;
  seen.add(err);
  for (const key of new Set(['message', 'stack', 'cause', 'errors', ...Object.keys(err)])) {
    const value = err[key];
    if (value === undefined) continue;
    const redacted = value instanceof Error ? redactErrorInPlace(value, forms, seen) : redactValue(value, forms);
    Object.defineProperty(err, key, {
      value: redacted, writable: true, configurable: true, enumerable: Object.keys(err).includes(key),
    });
  }
  return err;
}

// Every value any registry in this process has held, for the one shared logger.
const processForms = new Map();

function redactForLog(value) {
  return redactValue(value, processForms);
}

// One per run. Values live only in this closure, so printing the registry shows none.
function createSecretRegistry() {
  const forms = new Map();
  const short = new Set();
  return Object.freeze({
    add(name, value) {
      if (typeof value !== 'string' || !value) return;
      if (value.length < SHORT_SECRET_LENGTH) short.add(name);
      for (const form of secretForms(value)) {
        forms.set(form, name);
        processForms.set(form, name);
      }
    },
    get hasSecrets() {
      return forms.size > 0;
    },
    // A screenshot cannot be redacted, and page HTML can re-encode a value in ways no
    // list covers: once a secret has been used, capture neither.
    canCaptureArtifacts: () => forms.size === 0,
    shortNames: () => [...short],
    redactString: (text) => redactText(String(text), forms),
    redactHtml: (html) => redactText(String(html), forms),
    redactDeep: (value) => redactValue(value, forms),
    redactError: (err) => redactErrorInPlace(err, forms),
  });
}

// Replaces each value in `{ NAME: value }` found in `text`, in any of its spellings.
function redactSecrets(text, secrets) {
  const registry = createSecretRegistry();
  for (const [name, value] of Object.entries(secrets)) registry.add(name, value);
  return registry.redactString(text);
}

// --- checked resolution ----------------------------------------------------------

// resolveSecrets() behind the policy. Every referenced name must be approved for every
// URL in `pageUrls` (the frame being filled, then all its parents), and `passwordField`
// must be true unless the entry says anyField - all checked BEFORE anything is
// substituted. No policy or no URL means deny; text with no placeholder passes.
function resolveApprovedSecrets(text, {
  env = process.env, security, pageUrls, passwordField, registry,
} = {}) {
  assertWellFormed(text);
  const names = placeholderNames(text);
  if (!names.length) return text;
  assertSecretsApproved(security, names, pageUrls, { passwordField });
  const value = resolveSecrets(text, env);
  for (const name of names) registry?.add(name, readEnv(env, name));
  return value;
}

// Preflight, before any browser work: which referenced names are unset or empty, which
// have no approved origin at all (so no page could ever receive them), and which steps
// hold a malformed placeholder. Names and step locations only.
function preflightSecrets(steps, { env = process.env, security } = {}) {
  const approvals = normalizeSecurity(security).env;
  const names = findSecretRefs(steps);
  const malformed = [];
  walkSteps(steps, (step, { where }) => {
    const text = fillText(step);
    if (text !== null && isMalformed(text)) malformed.push(where);
  });
  return {
    missing: names.filter((name) => isMissing(readEnv(env, name))),
    unapproved: names.filter((name) => !approvals[name]?.length),
    malformed,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isDetached = async (handle) => !(await handle.evaluate((el) => el.isConnected).catch(() => false));

// The one way replay should perform a `fill`. A literal is passed to locator.fill().
// With a placeholder, the element is pinned first and the check is made against the
// frame that owns THAT element: if the page navigates afterwards the handle dies with
// its document, whereas a locator would re-resolve and fill the new page. If the element
// is detached (a re-render), it is pinned and checked again, all within one deadline.
async function fillWithSecrets(locator, text, {
  env = process.env, security, registry, timeout,
} = {}) {
  const fillOptions = timeout === undefined ? undefined : { timeout };
  assertWellFormed(text);
  const names = placeholderNames(text);
  if (!names.length) return locator.fill(text, fillOptions);
  if (!registry) {
    throw new TypeError('fillWithSecrets needs a per-run registry (createSecretRegistry()) to fill a {{env:...}} placeholder');
  }

  const limit = timeout ?? DEFAULT_FILL_TIMEOUT_MS;
  const deadline = limit === 0 ? Infinity : Date.now() + limit;
  // Playwright reads 0 as "no timeout", so a spent deadline must still pass at least 1.
  const remaining = () => (deadline === Infinity ? 0 : Math.max(1, deadline - Date.now()));
  const placeholders = names.map((name) => `{{env:${name}}}`).join(', ');
  // Playwright's messages quote typed values and element HTML. Keep only the redacted
  // headline (redacting BEFORE splitting, for multi-line values) and drop the original.
  const safeError = (name, message) => {
    const safe = new Error(`fill of ${placeholders} failed: ${registry.redactString(message).split('\n')[0]}`);
    safe.name = name;
    return safe;
  };

  do {
    let handle;
    try {
      handle = await locator.elementHandle({ timeout: remaining() });
      const pageUrls = [];
      for (let frame = await handle.ownerFrame(); frame; frame = frame.parentFrame()) pageUrls.push(frame.url());
      const passwordField = await handle.evaluate((el) => el instanceof HTMLInputElement && el.type === 'password');
      const value = resolveApprovedSecrets(text, {
        env, security, registry, pageUrls, passwordField,
      });
      return await handle.fill(value, { timeout: remaining() });
    } catch (err) {
      // A refusal or failure about a dead element says nothing: look at its replacement.
      if (!handle || !(await isDetached(handle))) {
        if (err instanceof PolicyError) throw err;
        throw safeError(err.name, String(err.message));
      }
    } finally {
      await handle?.dispose().catch(() => {});
    }
    await sleep(RETRY_PAUSE_MS);
  } while (Date.now() < deadline);

  throw safeError('TimeoutError', `Timeout ${limit}ms exceeded, the element kept being detached from the page`);
}

module.exports = {
  SHORT_SECRET_LENGTH,
  resolveSecrets,
  findSecretRefs,
  resolveApprovedSecrets,
  preflightSecrets,
  createSecretRegistry,
  redactForLog,
  redactSecrets,
  fillWithSecrets,
};
