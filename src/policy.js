// policy.js
//
// A flow.json may have been written or edited by somebody else. This file holds the
// pure rules that keep such a file from reading the user's secrets or local files:
//
//   1. which environment variables a {{env:NAME}} placeholder may send to which origin,
//      and into which kind of field,
//   2. which URLs the replay browser may be sent to,
//   3. which settings a flow or project file may never set.
//
// The policy ("security") comes ONLY from the user's ~/.omnihop/security.json, a file
// named with --security=<path> (see security-file.js), or an object a library caller
// passes in code - never from flow.json or a config file found in the working directory:
//
//   { "env": { "NAME": ["https://example.com",
//                       { "origin": "https://login.example.com", "anyField": true }] },
//     "allowFileUrls": false }
//
// A string entry allows the variable into input[type=password] on that origin only;
// `anyField` lifts that for one variable on one origin (needed for usernames). The
// loader adds `source: { path, found }` so refusals can name the file to edit.
//
// Every function takes that raw object and normalises it itself, so there is no way to
// call a check with an unvalidated policy. Absent means deny. Messages are single-line
// because replay reports only the first line of an error.

const { childLists } = require('./steps');

const USER_POLICY = '~/.omnihop/security.json';
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Scheme, "//", authority, optional single slash - nothing else. Deliberately stricter
// than the URL parser, which would silently repair backslashes, tabs and a missing "//".
const ORIGIN_ENTRY = /^https?:\/\/[^/\\?#@*\s\u0000-\u001f\u007f]+\/?$/i;
const WEB_PROTOCOLS = new Set(['http:', 'https:']);

// flow.config keys that do not grant anything by name but can defeat the rules above or
// reach local data: Chromium switches (--ignore-certificate-errors,
// --host-resolver-rules), a proxy, which binary is run, somebody's real browser profile,
// or file locations. Each maps to the command-line flag that also sets it, if any.
const PRIVILEGED_FLOW_CONFIG_FLAGS = {
  'browser.args': '--no-sandbox, --disable-gpu or --disable-dev-shm-usage',
  'browser.proxy': null,
  'profile.dir': null,
  sitesDir: '--sites-dir',
  'output.path': '--out',
  'browser.executablePath': null,
  'browser.channel': null,
  'profile.persist': null,
  'profile.clearTracking': '--clear-tracking',
  'profile.reuseForUnstamped': '--use-saved-profile',
};
const PRIVILEGED_FLOW_CONFIG_KEYS = Object.freeze(Object.keys(PRIVILEGED_FLOW_CONFIG_FLAGS));

// The keys an omnihop.config.json found in (or named from) a project may not set, because
// it can arrive together with a shared flow. They belong to the user: ~/.omnihop/config.json,
// the environment, the command line or library options.
const PRIVILEGED_PROJECT_CONFIG_KEYS = Object.freeze([
  'browser.executablePath', 'browser.args', 'browser.proxy', 'browser.channel', 'profile.dir',
  'profile.reuseForUnstamped',
]);

// Values that grant nothing and are a real choice: switching the saved profile off.
const HARMLESS_VALUES = { 'profile.persist': false };
// Values that say nothing (`init` writes them): dropped, so they override no one.
const isBlank = (dotted, value) => value === undefined || value === null
  || (Array.isArray(value) && !value.length)
  || (dotted === 'profile.reuseForUnstamped' && value === false);

class PolicyError extends Error {
  constructor(code, message, problems = []) {
    super(message);
    this.name = 'PolicyError';
    this.code = code;
    this.problems = problems;
  }
}

const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const own = (object, key) => (
  object !== null && typeof object === 'object' && has(object, key) ? object[key] : undefined
);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const unique = (list) => [...new Set(list)];

function parseUrl(url) {
  if (typeof url !== 'string') return null;
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

// The origin a page can be approved as, or null when it has none that is safe to name:
// file:, data:, about:, blob: and everything else non-http is never approvable.
function originOf(url) {
  const parsed = parseUrl(url);
  return parsed && WEB_PROTOCOLS.has(parsed.protocol) ? parsed.origin : null;
}

// --- the policy itself ---------------------------------------------------------

// Anything echoed from a policy may hold a password: hide userinfo, query and fragment.
function mask(text) {
  let out = text;
  const at = out.lastIndexOf('@');
  if (at >= 0) {
    const slashes = out.indexOf('//');
    const start = slashes >= 0 && slashes < at ? slashes + 2 : 0;
    out = `${out.slice(0, start)}***${out.slice(at)}`;
  }
  return out.replace(/([?#]).*$/s, '$1***');
}

const echo = (value) => String(JSON.stringify(value, (key, v) => (typeof v === 'string' ? mask(v) : v)));

// Best guess at what a rejected entry meant, or null. Never carries userinfo or a path.
function suggestOrigin(value) {
  if (typeof value !== 'string') return null;
  let text = value.replace(/[\s\u0000-\u001f\u007f]/g, '').replace(/\\/g, '/');
  if (!text || text.includes('*')) return null;
  const web = text.match(/^(https?):\/*(.*)$/i);
  if (web) return originOf(`${web[1]}://${web[2]}`);
  if (text.includes('://') || /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text)) return null;
  text = text.replace(/^\/+/, '');
  const origin = originOf(`https://${text}`);
  return origin && /\.|\/\/localhost(:|$)/.test(origin) ? origin : null;
}

function validOrigin(value) {
  const origin = typeof value === 'string' && ORIGIN_ENTRY.test(value) ? originOf(value) : null;
  return origin && !origin.includes('*') ? origin : null;
}

// Returns the canonical entry, or pushes one error and returns null.
function normalizeEntry(entry, label, errors) {
  const isEntryObject = isObject(entry);
  const rawOrigin = isEntryObject ? own(entry, 'origin') : entry;
  const rawAnyField = isEntryObject ? own(entry, 'anyField') ?? false : false;
  const extra = isEntryObject ? Object.keys(entry).filter((k) => k !== 'origin' && k !== 'anyField') : [];
  const origin = validOrigin(rawOrigin);
  if (origin && !extra.length && typeof rawAnyField === 'boolean') {
    return rawAnyField ? { origin, anyField: true } : origin;
  }

  const fixed = origin ?? suggestOrigin(rawOrigin);
  const anyField = rawAnyField === true || rawAnyField === 'true' || extra.some((k) => k.toLowerCase() === 'anyfield');
  const correction = fixed
    ? `use ${JSON.stringify(isEntryObject && anyField ? { origin: fixed, anyField: true } : fixed)}`
    : 'use exactly scheme, host and optional port, e.g. "https://example.com" (http or https; no wildcards)';
  errors.push(`${label}: ${echo(entry)} is not a valid entry, ${correction}`);
  return null;
}

function unknownKeyError(raw, key) {
  if (key === 'security') {
    return `security.security: remove the "security" wrapper, the top level is the policy itself: ${echo(raw[key])}`;
  }
  const name = key.replace(/^(security\.)?(env\.)?/, '');
  if (ENV_NAME.test(name) && (name !== key || Array.isArray(raw[key]))) {
    return `security.${key}: approvals go under "env", move it to security.env.${name}: ${echo({ env: { [name]: raw[key] } })}`;
  }
  return `security: unknown key ${echo(key)} (known keys: env, allowFileUrls)`;
}

// Validates and canonicalises a raw `security` object, reporting every problem at once.
// Only own properties are read, so nothing on a prototype chain can grant access.
// Idempotent.
function normalizeSecurity(raw) {
  if (raw === undefined || raw === null) return { env: Object.create(null), allowFileUrls: false };
  if (!isObject(raw)) throw new PolicyError('INVALID_POLICY', 'Invalid security policy: security must be an object.');

  const errors = [];
  const source = own(raw, 'source');
  const file = typeof own(source, 'path') === 'string' ? source.path : null;
  if (source !== undefined && !(file && typeof own(source, 'found') === 'boolean')) {
    errors.push('security.source: must be { "path": string, "found": boolean }');
  }

  for (const key of Object.keys(raw)) {
    if (!['env', 'allowFileUrls', 'source'].includes(key)) errors.push(unknownKeyError(raw, key));
  }

  const allowFileUrls = own(raw, 'allowFileUrls') ?? false;
  if (typeof allowFileUrls !== 'boolean') {
    const fixed = ['true', 'false'].includes(allowFileUrls) ? `use ${allowFileUrls} without quotes` : 'use true or false';
    errors.push(`security.allowFileUrls: ${echo(allowFileUrls)} is not a boolean, ${fixed}`);
  }

  const env = Object.create(null);
  const rawEnv = own(raw, 'env') ?? {};
  if (!isObject(rawEnv)) {
    errors.push('security.env: must be an object of { "NAME": ["https://host"] }');
  } else {
    for (const name of Object.keys(rawEnv)) {
      if (!ENV_NAME.test(name)) {
        errors.push(`security.env: ${echo(name)} is not an environment variable name (no wildcards)`);
      } else if (!Array.isArray(rawEnv[name])) {
        const fixed = suggestOrigin(rawEnv[name]);
        errors.push(`security.env.${name}: must be an array${fixed ? `, use ${JSON.stringify([fixed])}` : ' of origins'}`);
      } else {
        env[name] = rawEnv[name]
          .map((entry) => normalizeEntry(entry, `security.env.${name}`, errors))
          .filter(Boolean);
      }
    }
  }

  if (errors.length) {
    throw new PolicyError(
      'INVALID_POLICY',
      `Invalid security policy${file ? ` in ${file}` : ''}: ${errors.join('; ')}.`,
      errors
    );
  }
  const normalized = { env, allowFileUrls };
  if (source !== undefined) normalized.source = { path: source.path, found: source.found };
  return normalized;
}

// --- secret approval -------------------------------------------------------------

const entryOrigin = (entry) => (typeof entry === 'string' ? entry : entry.origin);

function frameRole(index, length) {
  if (index === 0) return length > 1 ? 'iframe' : 'page';
  return index === length - 1 ? 'top page' : 'parent frame';
}

function describeOpaque(urls, index) {
  const role = frameRole(index, urls.length);
  // The scheme is all that is safe to repeat: the rest may be a local path or data.
  const scheme = parseUrl(urls[index])?.protocol ?? 'unknown:';
  if (scheme === 'about:') {
    const parent = urls.slice(index + 1).map(originOf).find(Boolean);
    return `the ${role} is an about:blank/srcdoc frame${parent ? ` inside ${parent}` : ''}, and such frames cannot be approved`;
  }
  return `the ${role} is a "${scheme}" URL, which cannot be approved (secrets can only be filled on http or https pages)`;
}

// What to edit, and where, to allow the origin and field problems that can be fixed.
function remedy(normalized, problems, passwordField) {
  const { source, env } = normalized;
  const file = source ? source.path : `${USER_POLICY} (or the file given with --security=<path>)`;
  const parts = source ? [] : ['No policy file was loaded.'];
  const suggested = [];
  const additions = new Map();

  for (const name of unique(problems.map((p) => p.name))) {
    const entries = new Map();
    for (const { origin, index, reason } of problems.filter((p) => p.name === name)) {
      if (reason !== 'origin') continue;
      const needsAnyField = index === 0 && passwordField !== true;
      if (needsAnyField) entries.set(origin, { origin, anyField: true });
      else if (!entries.has(origin)) entries.set(origin, origin);
      suggested.push(entries.get(origin));
    }
    if (entries.size) additions.set(name, [...entries.values()]);
  }

  if (source && !source.found && additions.size) {
    parts.push(`No policy file was found at ${file}; create it with: ${JSON.stringify({ env: Object.fromEntries(additions) })}`);
  } else {
    for (const [name, entries] of additions) {
      const list = entries.map((entry) => JSON.stringify(entry)).join(', ');
      parts.push(env[name]
        ? `Append to the "env" -> "${name}" array in ${file}: ${list}`
        : `Add this line inside "env" in ${file}: ${JSON.stringify(name)}: [${list}]`);
    }
  }

  for (const { name, origin, reason } of problems) {
    if (reason !== 'field') continue;
    const replacement = { origin, anyField: true };
    suggested.push(replacement);
    parts.push(`To allow it anyway, in ${file} replace ${JSON.stringify(origin)} in the "env" -> "${name}" array with ${JSON.stringify(replacement)}`);
  }

  if (suggested.some((entry) => typeof entry !== 'string')) {
    parts.push('Warning: the target is not a password field, and "anyField" lets the value into visible fields where the page or an edited flow can read it back or publish it');
  }
  for (const origin of unique(suggested.map(entryOrigin))) {
    if (origin.startsWith('http:')) parts.push(`Warning: ${origin} is cleartext, so the value can be read on the network`);
  }
  parts.push('Only approve origins you trust; flow.json cannot grant approval');
  return parts.map((part) => (part.endsWith('.') ? part : `${part}.`));
}

// Checks every name against every URL involved - the target element's frame first, then
// each parent up to the top page - and throws ONE error listing all refusals.
// `passwordField` must be literally true for a string (password-only) entry to pass.
function assertSecretsApproved(security, names, pageUrls, { passwordField } = {}) {
  const normalized = normalizeSecurity(security);
  const urls = Array.isArray(pageUrls) ? pageUrls : [pageUrls];
  const quoted = names.map((name) => `"${name}"`).join(', ');
  if (!urls.some((url) => url !== undefined && url !== null)) {
    throw new PolicyError(
      'SECRET_NOT_APPROVED',
      `Environment variable ${quoted} is not approved: refusing to fill it without knowing the page URL.`
    );
  }

  const problems = [];
  for (const name of names) {
    const entries = normalized.env[name] ?? [];
    urls.forEach((url, index) => {
      const origin = originOf(url);
      const matches = entries.filter((entry) => entryOrigin(entry) === origin);
      let reason = null;
      if (origin === null) reason = 'opaque';
      else if (!matches.length) reason = 'origin';
      else if (index === 0 && passwordField !== true && !matches.some((entry) => entry.anyField === true)) reason = 'field';
      if (reason) problems.push({ name, origin, index, reason });
    });
  }
  if (!problems.length) return;

  const parts = problems.map(({ name, origin, index, reason }) => {
    if (reason === 'opaque') return `Environment variable "${name}" is not approved: ${describeOpaque(urls, index)}.`;
    if (reason === 'origin') {
      return `Environment variable "${name}" is not approved for ${frameRole(index, urls.length)} ${origin}.`;
    }
    return `Environment variable "${name}" may only be filled into input[type=password] on ${origin}, and the target is not a password field.`;
  });
  for (const name of unique(problems.filter((p) => p.reason === 'origin').map((p) => p.name))) {
    const current = (normalized.env[name] ?? [])
      .map((entry) => (typeof entry === 'string' ? entry : `${entry.origin} (anyField)`));
    parts.push(`Currently approved for "${name}": ${current.join(', ') || 'none'}.`);
  }
  if (problems.some((p) => p.reason === 'opaque')) {
    parts.push('Approving other origins will not help while part of the frame chain cannot be approved.');
  } else {
    parts.push(...remedy(normalized, problems, passwordField));
  }

  const code = problems.every((p) => p.reason === 'field') ? 'SECRET_FIELD_NOT_ALLOWED' : 'SECRET_NOT_APPROVED';
  throw new PolicyError(code, parts.join(' '), problems);
}

function assertSecretApproved(security, name, pageUrls, options) {
  assertSecretsApproved(security, [name], pageUrls, options);
}

function isSecretApproved(security, name, pageUrls, options) {
  try {
    assertSecretApproved(security, name, pageUrls, options);
    return true;
  } catch (err) {
    if (err.code === 'SECRET_NOT_APPROVED' || err.code === 'SECRET_FIELD_NOT_ALLOWED') return false;
    throw err;
  }
}

// --- what flow and project files may not set ------------------------------------

const securityKeys = (object) => (
  isObject(object) ? Object.keys(object).filter((key) => key === 'security' || key.startsWith('security.')) : []
);

const WHERE_APPROVALS_LIVE = `Approvals are read only from ${USER_POLICY} or a file named with --security=<path>.`;

// Returns the dotted location of every attempt by a flow to set `security`. config.js
// accepts literal dotted keys ("security.env"), so those count too. `flowConfig` is the
// separately-supplied flow layer that can override flow.config in loadConfig().
function findFlowSecurityKeys(flow, flowConfig) {
  const found = new Set();
  if (isObject(flow) && has(flow, 'security')) found.add('security');
  for (const layer of [flow?.config, flowConfig]) {
    for (const key of securityKeys(layer)) found.add(`config.${key}`);
  }
  return [...found];
}

function assertNoFlowSecurity(flow, flowConfig) {
  const found = findFlowSecurityKeys(flow, flowConfig);
  if (found.length) {
    throw new PolicyError(
      'FLOW_SECURITY_KEY',
      `flow.json may not set security policy (found: ${found.join(', ')}). Remove it. ${WHERE_APPROVALS_LIVE}`
    );
  }
}

// The same rule for omnihop.config.json, which may arrive alongside a shared flow.
function assertNoProjectSecurity(config, filePath = 'project config') {
  const found = securityKeys(config);
  if (found.length) {
    throw new PolicyError(
      'PROJECT_SECURITY_KEY',
      `${filePath} may not set security policy (found: ${found.join(', ')}). Remove it. ${WHERE_APPROVALS_LIVE}`
    );
  }
}

// Both spellings a layer accepts: nested, and a literal dotted key.
const valuesOf = (config, dotted) => {
  const [head, tail] = dotted.split('.');
  return [own(config, dotted), tail === undefined ? undefined : own(own(config, head), tail)];
};

// Which of `keys` a config layer sets to something that matters.
function findKeysSet(config, keys) {
  if (!isObject(config)) return [];
  return keys.filter((dotted) => valuesOf(config, dotted)
    .some((value) => !isBlank(dotted, value) && value !== HARMLESS_VALUES[dotted]));
}

// A copy of a layer without the blank values of `keys`.
function dropBlank(config, keys) {
  if (!isObject(config)) return config;
  const clean = { ...config };
  for (const dotted of keys) {
    const [head, tail] = dotted.split('.');
    if (has(clean, dotted) && isBlank(dotted, clean[dotted])) delete clean[dotted];
    if (tail !== undefined && isObject(clean[head]) && has(clean[head], tail) && isBlank(dotted, clean[head][tail])) {
      clean[head] = { ...clean[head] };
      delete clean[head][tail];
    }
  }
  return clean;
}

// Which of PRIVILEGED_FLOW_CONFIG_KEYS a flow.config sets.
const findPrivilegedFlowConfigKeys = (flowConfig) => findKeysSet(flowConfig, PRIVILEGED_FLOW_CONFIG_KEYS);

// "set it in ..., with REPLAYRIGHT_X, or with --flag": where a key may come from instead.
// The environment variable names follow config.js's convention (envNameFor).
function whereToSet(key) {
  const env = `REPLAYRIGHT_${key.split('.').map((s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()).join('_')}`;
  const file = PRIVILEGED_PROJECT_CONFIG_KEYS.includes(key) ? '~/.omnihop/config.json' : 'omnihop.config.json';
  const flag = PRIVILEGED_FLOW_CONFIG_FLAGS[key];
  return `${key} (set it in ${file}, with ${env}${flag ? `, or with ${flag}` : ''})`;
}

// The refusal, naming where each key may be set instead.
function privilegedFlowConfigMessage(keys) {
  return 'flow.json "config" may not set these, because a shared flow could use them to run a program, '
    + 'intercept traffic, write files or use saved logins (profile.persist may only be false). '
    + `Remove them from flow.json: ${keys.map(whereToSet).join('; ')}.`;
}

// Throws if a flow.config sets a privileged key. Returns the config without blank values of
// those keys, so a flow cannot clear what the user configured either.
function sanitizeFlowConfig(flowConfig) {
  const found = findPrivilegedFlowConfigKeys(flowConfig);
  if (found.length) throw new PolicyError('FLOW_PRIVILEGED_KEY', privilegedFlowConfigMessage(found));
  return dropBlank(flowConfig, PRIVILEGED_FLOW_CONFIG_KEYS);
}

// The same for an omnihop.config.json belonging to a project.
function sanitizeProjectConfig(config, filePath) {
  const found = findKeysSet(config, PRIVILEGED_PROJECT_CONFIG_KEYS);
  if (found.length) {
    throw new PolicyError(
      'PROJECT_PRIVILEGED_KEY',
      `${filePath} may not set these, because a project config can arrive together with a shared flow. `
      + `Move them out of it: ${found.map(whereToSet).join('; ')}. Library callers can pass them as options.`
    );
  }
  return dropBlank(config, PRIVILEGED_PROJECT_CONFIG_KEYS);
}

// --- navigation ------------------------------------------------------------------

function blocked(reason) {
  return new PolicyError('NAVIGATION_BLOCKED', `Navigation blocked: ${reason}.`);
}

// Returns the normalised URL to navigate to - pass THAT to goto(), so the browser sees
// the same URL that was checked. A file: URL needs the opt-in AND a stated provenance:
// either `startUrl: true` with no `fromUrl`, or a `fromUrl` that is itself a file:.
function assertNavigationAllowed(url, { security, fromUrl, startUrl } = {}) {
  const { allowFileUrls, source } = normalizeSecurity(security);
  const parsed = parseUrl(url);
  if (!parsed) throw blocked('not an absolute URL');
  if (WEB_PROTOCOLS.has(parsed.protocol) || parsed.href === 'about:blank') return parsed.href;
  if (parsed.protocol !== 'file:') {
    throw blocked(`"${parsed.protocol}" URLs are not allowed (only http, https and about:blank)`);
  }
  if (!allowFileUrls) {
    throw blocked(
      '"file:" URLs are disabled because they read local files. To allow them (security.allowFileUrls), set '
      + `"allowFileUrls": true in ${source?.path ?? `${USER_POLICY} or the file given with --security=<path>`}; `
      + 'this applies to every flow replayed with that policy, so only do it if you trust all of them'
    );
  }
  if (parsed.host) throw blocked('"file:" URLs naming a remote host are not allowed');
  const local = fromUrl === undefined ? startUrl === true : parseUrl(fromUrl)?.protocol === 'file:';
  if (!local) {
    throw blocked('only a flow\'s startUrl or a page that is itself a local file may lead to a "file:" URL');
  }
  return parsed.href;
}

// What to do with the href of a step that opens a detail page:
//   { action: 'open', url }  open that URL in a new tab
//   { action: 'click' }      no navigable href (none, or javascript:) - click in place,
//                            which is what a person would do; never goto() it
// Anything else disallowed throws, including file: when `fromUrl` is missing.
function classifyDetailHref(href, { security, fromUrl } = {}) {
  if (typeof href !== 'string' || !href || parseUrl(href)?.protocol === 'javascript:') {
    return { action: 'click' };
  }
  return { action: 'open', url: assertNavigationAllowed(href, { security, fromUrl }) };
}

// Static preflight over startUrl and every `navigate` step, before any browser work.
// Returns [{ where, message }]; empty means all allowed. A file: navigate is local only
// while the flow started on a file and no web URL can have been visited before it.
function findDisallowedFlowUrls(flow, security) {
  const normalized = normalizeSecurity(security);
  const problems = [];
  const check = (url, where, provenance) => {
    try {
      assertNavigationAllowed(url, { security: normalized, ...provenance });
    } catch (err) {
      if (!(err instanceof PolicyError)) throw err;
      problems.push({ where, message: err.message });
    }
  };
  const isNavigate = (step) => step?.kind === 'action' && step.action?.name === 'navigate';
  const visitsWeb = (steps) => Array.isArray(steps) && steps.some(
    (step) => (isNavigate(step) && originOf(step.action.url) !== null)
      || childLists(step).some((child) => visitsWeb(child.steps))
  );

  const localStart = parseUrl(flow?.startUrl)?.protocol === 'file:';
  let webVisited = false;
  const walk = (steps, prefix) => {
    if (!Array.isArray(steps)) return;
    steps.forEach((step, index) => {
      const where = `${prefix}[${index}]`;
      if (isNavigate(step)) {
        const { url } = step.action;
        check(url, where, { fromUrl: localStart && !webVisited ? flow.startUrl : 'about:blank' });
        if (originOf(url) !== null) webVisited = true;
      }
      // A loop body runs again, so a web visit anywhere inside precedes all of it.
      if ((step?.kind === 'repeat' || step?.kind === 'foreach') && visitsWeb(step.body)) webVisited = true;
      // An if inside a loop may take either branch first; outside one, treating `then` as
      // having happened before `else` only ever refuses more.
      for (const child of childLists(step)) walk(child.steps, `${where}.${child.key}`);
    });
  };
  if (flow?.startUrl) check(flow.startUrl, 'startUrl', { startUrl: true });
  walk(flow?.steps, 'steps');
  return problems;
}

module.exports = {
  PolicyError,
  PRIVILEGED_FLOW_CONFIG_KEYS,
  originOf,
  normalizeSecurity,
  isSecretApproved,
  assertSecretApproved,
  assertSecretsApproved,
  findFlowSecurityKeys,
  assertNoFlowSecurity,
  assertNoProjectSecurity,
  findPrivilegedFlowConfigKeys,
  privilegedFlowConfigMessage,
  sanitizeFlowConfig,
  sanitizeProjectConfig,
  assertNavigationAllowed,
  classifyDetailHref,
  findDisallowedFlowUrls,
};
