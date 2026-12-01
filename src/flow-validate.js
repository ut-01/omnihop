// flow-validate.js - a pure, static (no browser, no network) structural check of a
// flow.json's steps. Complements interpret.js's runtime dispatch (its `switch (step.kind)`
// only recognizes known kinds while actually replaying) by catching a hand-edit mistake
// before ever launching a browser: an unknown step kind, an extract step outside a
// foreach (interpret.js tolerates this at runtime by writing null - useful to flag as a
// mistake anyway, not fatal), an empty selector array masquerading as "no selectors
// needed", or a repeat/foreach with nothing in its body.
const { WAIT_FOR_STATES } = require('./constants');

const KNOWN_KINDS = new Set(['action', 'repeat', 'foreach', 'extract', 'assert']);
const PAGE_LEVEL_ACTIONS = new Set(['openPage', 'closePage', 'navigate']);
const KNOWN_ACTION_NAMES = new Set(['click', 'check', 'uncheck', 'fill', 'press', 'select', 'hover', ...PAGE_LEVEL_ACTIONS]);
const KNOWN_ASSERT_CHECK_TYPES = new Set(['text-equals', 'text-contains', 'count', 'attribute', 'url']);

function isNonEmptyArray(value) {
  return Array.isArray(value) && value.length > 0;
}

function checkDuration(value, label, errors, { positive = false } = {}) {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (positive && value === 0)) {
    const rule = positive ? 'a number of milliseconds greater than 0' : 'a non-negative number of milliseconds';
    errors.push(`${label} must be ${rule}, got ${JSON.stringify(value)}`);
  }
}

// Every key a step may carry. `comment`, `note` and `description` are free text for
// whoever hand-edits the file.
const COMMON_KEYS = ['kind', 'timeoutMs', 'pauseMs', 'waitFor', 'comment', 'note', 'description'];
const TARGET_KEYS = ['scope', 'selectors', 'relativeSelectors', 'ariaSnapshot'];
const STEP_KEYS = {
  action: [...TARGET_KEYS, 'action', 'opensDetail', 'returnsToList', 'optional'],
  extract: [...TARGET_KEYS, 'key', 'optional'],
  assert: [...TARGET_KEYS, 'check', 'message'],
  repeat: ['times', 'untilGone', 'settle', 'body', 'allowNoopAdvance'],
  foreach: ['parentSelectors', 'itemSelectors', 'expectedCount', 'body'],
};

// Levenshtein distance, ignoring case.
function distance(a, b) {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  let row = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= y.length; j += 1) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[y.length];
}

function checkKeys(object, known, label, errors) {
  for (const key of Object.keys(object)) {
    if (known.includes(key)) continue;
    const [closest] = [...known].sort((a, b) => distance(key, a) - distance(key, b));
    const near = distance(key, closest) <= 2 || closest.toLowerCase().startsWith(key.toLowerCase());
    errors.push(`${label}: unknown key ${JSON.stringify(key)}${near ? ` - did you mean "${closest}"?` : ''}`);
  }
}

// Step keys and the values of the optional ones. Shared by `validate` and replay, which
// refuses to start on any of these: a misspelt wait key would otherwise silently do
// nothing in an unattended run.
function validateStepKeys(step, stepPath, errors) {
  checkKeys(step, [...COMMON_KEYS, ...STEP_KEYS[step.kind]], stepPath, errors);
  if (step.kind === 'repeat' && step.timeoutMs !== undefined) {
    errors.push(`${stepPath}: timeoutMs does nothing on a repeat - use settle.timeoutMs (the wait for each page turn)`);
  } else {
    checkDuration(step.timeoutMs, `${stepPath}: timeoutMs`, errors, { positive: true });
  }
  checkDuration(step.pauseMs, `${stepPath}: pauseMs`, errors);
  for (const [kind, flag] of [['action', 'optional'], ['extract', 'optional'], ['repeat', 'allowNoopAdvance']]) {
    if (step.kind === kind && step[flag] !== undefined && typeof step[flag] !== 'boolean') {
      errors.push(`${stepPath}: ${flag} must be a boolean, got ${JSON.stringify(step[flag])}`);
    }
  }
  if (step.settle && typeof step.settle === 'object') {
    checkKeys(step.settle, ['selector', 'timeoutMs'], `${stepPath}: settle`, errors);
    checkDuration(step.settle.timeoutMs, `${stepPath}: settle.timeoutMs`, errors, { positive: true });
  }

  const { waitFor } = step;
  if (waitFor === undefined) return;
  if (!waitFor || typeof waitFor !== 'object') {
    errors.push(`${stepPath}: waitFor must be an object { selector, state, timeoutMs? }`);
    return;
  }
  checkKeys(waitFor, ['selector', 'state', 'timeoutMs'], `${stepPath}: waitFor`, errors);
  if (typeof waitFor.selector !== 'string' || !waitFor.selector) {
    errors.push(`${stepPath}: waitFor needs a non-empty "selector"`);
  }
  if (!WAIT_FOR_STATES.includes(waitFor.state)) {
    errors.push(`${stepPath}: unknown waitFor state ${JSON.stringify(waitFor.state)} (expected ${WAIT_FOR_STATES.join(', ')})`);
  }
  checkDuration(waitFor.timeoutMs, `${stepPath}: waitFor.timeoutMs`, errors, { positive: true });
}

// The key errors of a whole step tree, for replay's preflight. Unknown step KINDS are
// left to the interpreter, which warns and skips them.
function stepKeyErrors(steps, pathPrefix = 'steps', errors = []) {
  (Array.isArray(steps) ? steps : []).forEach((step, index) => {
    const stepPath = `${pathPrefix}[${index}]`;
    if (!KNOWN_KINDS.has(step?.kind)) return;
    validateStepKeys(step, stepPath, errors);
    stepKeyErrors(step.body, `${stepPath}/body`, errors);
  });
  return errors;
}

function validateSteps(steps, { path: pathPrefix, insideForeach }, errors, warnings) {
  if (!isNonEmptyArray(steps)) return;

  steps.forEach((step, index) => {
    const stepPath = `${pathPrefix}[${index}]`;

    if (!KNOWN_KINDS.has(step.kind)) {
      errors.push(`${stepPath}: unknown step kind ${JSON.stringify(step.kind)}`);
      return;
    }

    validateStepKeys(step, stepPath, errors);

    if (step.kind === 'action') {
      const action = step.action || {};
      if (!KNOWN_ACTION_NAMES.has(action.name)) {
        errors.push(`${stepPath}: unknown action name ${JSON.stringify(action.name)}`);
      }
      if (step.optional === true) {
        const cause = ['opensDetail', 'returnsToList'].find((flag) => step[flag])
          || (PAGE_LEVEL_ACTIONS.has(action.name) && `a "${action.name}" action`);
        if (cause) warnings.push(`${stepPath}: "optional" is ignored on a step with ${cause}`);
      }
      if (!PAGE_LEVEL_ACTIONS.has(action.name)) {
        const selectors = step.scope === 'item' ? step.relativeSelectors : step.selectors;
        if (!isNonEmptyArray(selectors)) {
          errors.push(`${stepPath}: action step needs a non-empty ${step.scope === 'item' ? 'relativeSelectors' : 'selectors'} array`);
        }
      }
    }

    if (step.kind === 'extract') {
      if (!step.key) errors.push(`${stepPath}: extract step is missing "key"`);
      if (!insideForeach) warnings.push(`${stepPath}: extract step "${step.key}" is not inside a foreach - it will always write null at replay time`);
      if (step.relativeSelectors !== undefined && !isNonEmptyArray(step.relativeSelectors)) {
        errors.push(`${stepPath}: extract step's relativeSelectors, when present, must be a non-empty array`);
      }
    }

    if (step.kind === 'assert') {
      const check = step.check || {};
      const selectors = step.scope === 'item' ? step.relativeSelectors : step.selectors;
      if (!KNOWN_ASSERT_CHECK_TYPES.has(check.type)) {
        errors.push(`${stepPath}: unknown assert check type ${JSON.stringify(check.type)}`);
      } else if (check.type === 'url') {
        if (check.value === undefined) errors.push(`${stepPath}: assert step's check needs a "value"`);
      } else if (check.type === 'count') {
        if (!isNonEmptyArray(selectors) || selectors.length !== 1) {
          errors.push(`${stepPath}: assert "count" step needs exactly one selector (0 matches is a valid outcome, so it can't use a ranked/fallback list)`);
        }
        if (check.count === undefined) errors.push(`${stepPath}: assert "count" step's check needs a "count"`);
      } else {
        if (!isNonEmptyArray(selectors)) {
          errors.push(`${stepPath}: assert step needs a non-empty ${step.scope === 'item' ? 'relativeSelectors' : 'selectors'} array`);
        }
        if (check.type === 'attribute' && !check.attribute) {
          errors.push(`${stepPath}: assert "attribute" step's check needs an "attribute" name`);
        }
        if (check.value === undefined) errors.push(`${stepPath}: assert step's check needs a "value"`);
      }
    }

    if (step.kind === 'repeat' || step.kind === 'foreach') {
      if (!isNonEmptyArray(step.body)) {
        errors.push(`${stepPath}: ${step.kind} step needs a non-empty "body" array`);
      }
      if (step.kind === 'foreach') {
        if (!isNonEmptyArray(step.parentSelectors)) errors.push(`${stepPath}: foreach step needs a non-empty "parentSelectors" array`);
        if (!isNonEmptyArray(step.itemSelectors)) errors.push(`${stepPath}: foreach step needs a non-empty "itemSelectors" array`);
      }
      validateSteps(step.body, { path: `${stepPath}/body`, insideForeach: insideForeach || step.kind === 'foreach' }, errors, warnings);
    }
  });
}

function validateFlow(flow) {
  const errors = [];
  const warnings = [];

  if (!flow || typeof flow !== 'object') {
    return { errors: ['flow.json must be a JSON object'], warnings };
  }
  if (!flow.startUrl) errors.push('flow.json is missing "startUrl"');
  if (!isNonEmptyArray(flow.steps)) {
    errors.push('flow.json is missing a non-empty "steps" array');
    return { errors, warnings };
  }

  validateSteps(flow.steps, { path: 'steps', insideForeach: false }, errors, warnings);

  return { errors, warnings };
}

module.exports = { validateFlow, stepKeyErrors };
