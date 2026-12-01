// security.js - how the commands and the replay apply policy.js: loading the policy once,
// checking a flow before a browser opens, and navigating only where the policy allows.
const { PolicyError, normalizeSecurity, assertNavigationAllowed, findDisallowedFlowUrls } = require('./policy');
const { loadSecurity, defaultSecurityPath } = require('./security-file');
const { preflightSecrets } = require('./secrets');

// The policy for one command. A library caller passes `security` (an object) or
// `securityFile` (a path); the command line passes --security as `securityFile`. With
// neither, ~/.omnihop/security.json. Nothing else is ever consulted.
function resolveSecurity({ security, securityFile } = {}) {
  if (security === undefined) return loadSecurity({ file: securityFile });
  if (securityFile !== undefined) {
    throw new PolicyError('INVALID_POLICY', 'Pass either "security" or "securityFile", not both.');
  }
  return normalizeSecurity(security);
}

// Everything about `flow` that can be known to fail before a browser opens:
//   blocked    what the policy refuses (one message each)
//   malformed  fill steps with a placeholder that is not exactly {{env:NAME}}
//   missing    referenced variables that are unset or empty
function inspectFlow(flow, { security, env = process.env } = {}) {
  const policy = normalizeSecurity(security);
  const { missing, unapproved, malformed } = preflightSecrets(flow.steps, { env, security: policy });
  const file = policy.source?.path ?? `${defaultSecurityPath()} (or the file given with --security=<path>)`;
  const blocked = findDisallowedFlowUrls(flow, policy).map((p) => `${p.where}: ${p.message}`);
  for (const name of unapproved) {
    blocked.push(`Environment variable "${name}" is not approved for any site: add it under "env" in ${file}, `
      + `e.g. {"env":{${JSON.stringify(name)}:["https://example.com"]}}. Only approve sites you trust.`);
  }
  return {
    blocked,
    malformed: malformed.map((where) => `${where}: malformed {{env:...}} placeholder; write exactly {{env:NAME}}`),
    missing,
  };
}

const missingMessage = (names) => (
  `missing environment variable(s) required by this flow's {{env:...}} placeholders: ${names.join(', ')}`
);

// Throws one error listing every problem. It is a PolicyError if the policy refuses
// anything, so that outranks a mistake in the setup.
function assertPreflight(flow, options) {
  const { blocked, malformed, missing } = inspectFlow(flow, options);
  const problems = [...blocked, ...malformed, ...(missing.length ? [missingMessage(missing)] : [])];
  if (!problems.length) return;
  if (blocked.length) throw new PolicyError('PREFLIGHT_BLOCKED', problems.join(' '), blocked);
  throw new Error(problems.join(' '));
}

// Checks the URL a navigation ended on, after any redirect. The browser's own error page
// is left to the steps that follow: it is a failed load, not a place a flow was sent.
function assertLanded(url, { security, fromUrl }) {
  if (url.startsWith('chrome-error:')) return;
  assertNavigationAllowed(url, { security, fromUrl });
}

// The one way to send a page to a URL taken from a flow or the command line. `startUrl`
// or `fromUrl` says where the URL came from (see assertNavigationAllowed).
async function gotoAllowed(page, url, { security, fromUrl, startUrl, ...options } = {}) {
  const target = assertNavigationAllowed(url, { security, fromUrl, startUrl });
  await page.goto(target, options);
  assertLanded(page.url(), { security, fromUrl: target });
}

module.exports = { resolveSecurity, inspectFlow, assertPreflight, assertLanded, gotoAllowed };
