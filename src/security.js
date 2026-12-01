// security.js - how the commands and the replay apply policy.js: loading the policy once,
// checking a flow before a browser opens, and navigating only where the policy allows.
const {
  PolicyError, normalizeSecurity, assertNavigationAllowed, findDisallowedFlowUrls, originOf,
} = require('./policy');
const { isPasswordFill } = require('./password');
const { loadSecurity, defaultSecurityPath } = require('./security-file');
const { preflightSecrets, findSecretRefs } = require('./secrets');
const { missingHandlers, missingHandlersMessage } = require('./handlers');
const { stepKeyErrors } = require('./flow-validate');
const { walkSteps } = require('./steps');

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

// One object to paste that approves every variable in `names` and keeps what the policy
// already holds. The origin can only be guessed here: the field may be on another page.
function approvalAdvice(flow, policy, names) {
  const file = policy.source?.path ?? `${defaultSecurityPath()} (or the file given with --security=<path>)`;
  const guess = originOf(flow.startUrl);
  const origin = guess ?? 'https://example.com';
  const outsidePassword = new Set();
  walkSteps(flow.steps, (step) => {
    if (step.action?.name !== 'fill' || isPasswordFill(step)) return;
    for (const name of findSecretRefs([step])) outsidePassword.add(name);
  });
  const env = { ...policy.env };
  for (const name of names) env[name] = [outsidePassword.has(name) ? { origin, anyField: true } : origin];
  const merged = JSON.stringify({ env, ...(policy.allowFileUrls && { allowFileUrls: true }) });

  const quoted = names.map((name) => `"${name}"`);
  const wide = names.filter((name) => outsidePassword.has(name));
  let save = `Create ${file} containing this one object`;
  if (policy.source?.found) save = `Replace the contents of ${file} with this one object (it keeps what is approved there)`;
  return [
    `Environment variable${names.length > 1 ? `s ${quoted.join(', ')} are` : ` ${quoted[0]} is`} not approved for any site.`,
    `${save}: ${merged}`,
    guess
      ? `- ${origin} is a GUESS taken from flow.json's startUrl: replace it with the origin of the page that really has the field if that differs (a login page is often on another host).`
      : `- ${origin} is a placeholder, because flow.json has no http(s) startUrl: replace it with the origin of the page that has the field.`,
    'A plain "https://host" string allows the value into a password field only. The object form with "origin" and "anyField": true also allows any other field (a user name needs it), where the page can read the value back or publish it.',
    ...(wide.length ? [`It is suggested for ${wide.join(', ')} because the field filled is not recognised as a password field; use the plain string if it is one.`] : []),
    'Only approve sites you trust.',
  ].join(' ');
}

// Everything about `flow` that can be known to fail before a browser opens:
//   blocked    what the policy refuses (one message each)
//   malformed  fill steps with a placeholder that is not exactly {{env:NAME}}
//   missing    referenced variables that are unset or empty
function inspectFlow(flow, { security, env = process.env } = {}) {
  const policy = normalizeSecurity(security);
  const { missing, unapproved, malformed } = preflightSecrets(flow.steps, { env, security: policy });
  const blocked = findDisallowedFlowUrls(flow, policy).map((p) => `${p.where}: ${p.message}`);
  if (unapproved.length) blocked.push(approvalAdvice(flow, policy, unapproved));
  return {
    blocked,
    malformed: malformed.map((where) => `${where}: malformed {{env:...}} placeholder; write exactly {{env:NAME}}`),
    missing,
  };
}

// A flow that branches or calls out has its steps checked before a browser opens, too.
function branchingErrors(flow) {
  // The depth limit comes first: stepKeyErrors stops at it, the other walkers do not.
  const errors = stepKeyErrors(flow.steps);
  let branching = errors.some((e) => e.includes('nested more than'));
  if (!branching) {
    walkSteps(flow.steps, (step) => { branching ||= step.kind === 'if' || step.kind === 'call'; });
  }
  return branching ? errors : [];
}

const missingMessage = (names) => (
  `missing environment variable(s) required by this flow's {{env:...}} placeholders: ${names.join(', ')}`
);

// Throws one error listing every problem. It is a PolicyError if the policy refuses
// anything, so that outranks a mistake in the setup.
function assertPreflight(flow, options) {
  const structure = branchingErrors(flow);
  if (structure.length) throw new Error(`flow.json has invalid step keys: ${structure.join('; ')}`);
  const { blocked, malformed, missing } = inspectFlow(flow, options);
  const uncallable = missingHandlers(flow.steps, options?.handlers);
  const problems = [
    ...blocked,
    ...malformed,
    ...(missing.length ? [missingMessage(missing)] : []),
    ...(uncallable.length ? [missingHandlersMessage(uncallable)] : []),
  ];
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
  const response = await page.goto(target, options);
  assertLanded(page.url(), { security, fromUrl: target });
  return response;
}

module.exports = { resolveSecurity, inspectFlow, assertPreflight, assertLanded, gotoAllowed };
