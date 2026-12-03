// flow-validate.js - a pure, static (no browser, no network) structural check of a
// flow.json's steps. Complements interpret.js's runtime dispatch (its `switch (step.kind)`
// only recognizes known kinds while actually replaying) by catching a hand-edit mistake
// before ever launching a browser: an unknown step kind, an extract step outside a
// foreach (interpret.js tolerates this at runtime by writing null - useful to flag as a
// mistake anyway, not fatal), an empty selector array masquerading as "no selectors
// needed", or a repeat/foreach with nothing in its body.
const { WAIT_FOR_STATES, CONDITION_TYPES, MAX_IF_DEPTH } = require('./constants');
const { fieldCheckErrors } = require('./checks');
const { childLists } = require('./steps');

const KNOWN_KINDS = new Set(['action', 'repeat', 'foreach', 'extract', 'assert', 'if', 'call', 'wait', 'scroll']);
const SCROLL_TARGETS = ['top', 'bottom', 'element'];
const SCOPES = ['page', 'item', 'detail'];
const PAGE_LEVEL_ACTIONS = new Set(['openPage', 'closePage', 'navigate', 'goBack']);
const KNOWN_ACTION_NAMES = new Set(['click', 'check', 'uncheck', 'fill', 'press', 'select', 'hover', ...PAGE_LEVEL_ACTIONS]);
const KNOWN_ASSERT_CHECK_TYPES = new Set(['text-equals', 'text-contains', 'count', 'attribute', 'url', 'field']);
const ON_FAIL = ['fail', 'warn', 'skip'];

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
  action: [...TARGET_KEYS, 'action', 'opensDetail', 'returnsToList', 'optional', 'opensTab', 'download', 'dialogs'],
  extract: [...TARGET_KEYS, 'key', 'optional'],
  assert: [...TARGET_KEYS, 'check', 'message', 'onFail', 'call'],
  repeat: ['times', 'untilGone', 'settle', 'body', 'allowNoopAdvance'],
  foreach: ['parentSelectors', 'itemSelectors', 'expectedCount', 'statedCount', 'scroll', 'shortPages', 'minCount', 'body'],
  if: ['scope', 'condition', 'then', 'else', 'expect'],
  call: ['scope', 'handler', 'args'],
  wait: ['ms'],
  scroll: ['to', 'selectors', 'scope'],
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

const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value !== '';

// Whether a step reads the current foreach item.
const isItemScoped = (step) => step.scope === 'item' || step.condition?.relativeSelectors !== undefined;

function validateCondition(step, stepPath, errors) {
  const { condition } = step;
  const label = `${stepPath}: condition`;
  if (!isObject(condition)) {
    errors.push(`${stepPath}: if step needs a "condition" object { type, selector?, value?, timeoutMs? }`);
    return;
  }
  checkKeys(condition, ['type', 'selector', 'relativeSelectors', 'value', 'timeoutMs'], label, errors);
  checkDuration(condition.timeoutMs, `${label}.timeoutMs`, errors);
  const { type, selector, relativeSelectors, value } = condition;
  if (!CONDITION_TYPES.includes(type)) {
    errors.push(`${stepPath}: unknown condition type ${JSON.stringify(type)} (expected ${CONDITION_TYPES.join(', ')})`);
    return;
  }
  const needsValue = type === 'text-contains' || type === 'url-contains';
  if (needsValue && !isText(value)) errors.push(`${label} "${type}" needs a non-empty string "value"`);
  if (!needsValue && value !== undefined) errors.push(`${label} "${type}" does not use a "value"`);
  if (type === 'url-contains') {
    if (selector !== undefined || relativeSelectors !== undefined) errors.push(`${label} "url-contains" does not use a selector`);
    return;
  }
  if (relativeSelectors !== undefined) {
    if (selector !== undefined) errors.push(`${label}: give "selector" or "relativeSelectors", not both`);
    if (!isNonEmptyArray(relativeSelectors) || !relativeSelectors.every((s) => typeof s === 'string')) {
      errors.push(`${label}: relativeSelectors must be a non-empty array of strings`);
    }
    if (step.scope !== undefined && step.scope !== 'item') {
      errors.push(`${stepPath}: relativeSelectors are relative to the item, so scope must be "item" or left out`);
    }
    return;
  }
  // "" means the current item itself.
  if (typeof selector !== 'string' || (selector === '' && step.scope !== 'item')) {
    errors.push(`${label} "${type}" needs a "selector" (or "relativeSelectors" inside a foreach)`);
  }
}

const EXPECTATIONS = ['usually-true', 'may-be-false'];

function validateIf(step, stepPath, errors) {
  validateCondition(step, stepPath, errors);
  if (!Array.isArray(step.then)) errors.push(`${stepPath}: if step needs a "then" array`);
  if (step.else !== undefined && !Array.isArray(step.else)) errors.push(`${stepPath}: "else" must be an array`);
  if (!isNonEmptyArray(step.then) && !isNonEmptyArray(step.else)) {
    errors.push(`${stepPath}: if step needs at least one step in "then" or "else"`);
  }
  if (step.expect !== undefined && !EXPECTATIONS.includes(step.expect)) {
    errors.push(`${stepPath}: expect must be "usually-true" or "may-be-false" when given, got ${JSON.stringify(step.expect)}`);
  }
}

const hasPlaceholder = (value) => (typeof value === 'string'
  ? /\{\{\s*env\b/i.test(value)
  : !!value && typeof value === 'object' && Object.values(value).some(hasPlaceholder));

function validateCall(step, stepPath, errors) {
  if (!isText(step.handler)) errors.push(`${stepPath}: call step needs a "handler" name (a string)`);
  if (step.args === undefined) return;
  if (!isObject(step.args)) errors.push(`${stepPath}: args must be an object`);
  else if (hasPlaceholder(step.args)) {
    errors.push(`${stepPath}: {{env:...}} is not substituted in call args; read process.env in the handler`);
  }
}

// Step keys and the values of the optional ones. Shared by `validate` and replay, which
// refuses to start on any of these: a misspelt wait key would otherwise silently do
// nothing in an unattended run.
function validateStepKeys(step, stepPath, errors) {
  checkKeys(step, [...COMMON_KEYS, ...STEP_KEYS[step.kind]], stepPath, errors);
  if (step.kind === 'repeat' && step.timeoutMs !== undefined) {
    errors.push(`${stepPath}: timeoutMs does nothing on a repeat - use settle.timeoutMs (the wait for each page turn)`);
  } else if (step.kind === 'if' && step.timeoutMs !== undefined) {
    errors.push(`${stepPath}: timeoutMs does nothing on an if - use condition.timeoutMs`);
  } else {
    checkDuration(step.timeoutMs, `${stepPath}: timeoutMs`, errors, { positive: true });
  }
  checkDuration(step.pauseMs, `${stepPath}: pauseMs`, errors);
  if (step.kind === 'action' && step.dialogs !== undefined) {
    const valid = Array.isArray(step.dialogs) && step.dialogs.every((d) => d && typeof d.accept === 'boolean'
      && (d.text === undefined || typeof d.text === 'string'));
    if (!valid) errors.push(`${stepPath}: "dialogs" must be a list like [{ "accept": true, "text": "optional" }]`);
  }
  for (const [kind, flag] of [['action', 'optional'], ['action', 'opensTab'], ['action', 'download'], ['extract', 'optional'], ['repeat', 'allowNoopAdvance']]) {
    if (step.kind === kind && step[flag] !== undefined && typeof step[flag] !== 'boolean') {
      errors.push(`${stepPath}: ${flag} must be a boolean, got ${JSON.stringify(step[flag])}`);
    }
  }
  if ((step.kind === 'if' || step.kind === 'call') && step.scope !== undefined && !SCOPES.includes(step.scope)) {
    errors.push(`${stepPath}: unknown scope ${JSON.stringify(step.scope)} (expected ${SCOPES.join(', ')})`);
  }
  if (step.kind === 'if') validateIf(step, stepPath, errors);
  if (step.kind === 'assert') {
    if (step.onFail !== undefined && !ON_FAIL.includes(step.onFail)) {
      errors.push(`${stepPath}: onFail must be one of ${ON_FAIL.join(', ')}`);
    }
    if (step.call !== undefined && !(typeof step.call === 'string' && step.call)) {
      errors.push(`${stepPath}: call must be the name of a handler`);
    }
    if (step.check?.type === 'field') {
      errors.push(...fieldCheckErrors(step.check).map((problem) => `${stepPath}: field check ${problem}`));
    }
  }
  if (step.kind === 'wait' && !(Number.isFinite(step.ms) && step.ms > 0 && step.ms <= 600000)) {
    errors.push(`${stepPath}: wait needs "ms", a number of milliseconds above 0 and at most 600000`);
  }
  if (step.kind === 'scroll' && !SCROLL_TARGETS.includes(step.to)) {
    errors.push(`${stepPath}: scroll needs "to": ${SCROLL_TARGETS.join(', ')}`);
  } else if (step.kind === 'scroll' && step.to === 'element' && !step.selectors?.length) {
    errors.push(`${stepPath}: scroll to an element needs "selectors"`);
  }
  if (step.kind === 'foreach' && step.minCount !== undefined && !(Number.isInteger(step.minCount) && step.minCount > 0)) {
    errors.push(`${stepPath}: minCount must be a whole number above 0`);
  }
  if (step.kind === 'call') validateCall(step, stepPath, errors);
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

const tooDeep = (stepPath) => `${stepPath}: if steps are nested more than ${MAX_IF_DEPTH} deep`;

// The key errors of a whole step tree, for replay's preflight. Unknown step KINDS are
// left to the interpreter, which warns and skips them.
function stepKeyErrors(steps, pathPrefix = 'steps', errors = [], ifDepth = 0) {
  (Array.isArray(steps) ? steps : []).forEach((step, index) => {
    const stepPath = `${pathPrefix}[${index}]`;
    if (!KNOWN_KINDS.has(step?.kind)) return;
    const depth = ifDepth + (step.kind === 'if' ? 1 : 0);
    // Not descended into: the limit also bounds every later walk of the tree.
    if (depth > MAX_IF_DEPTH) {
      errors.push(tooDeep(stepPath));
      return;
    }
    validateStepKeys(step, stepPath, errors);
    for (const { key, steps: nested } of childLists(step)) {
      stepKeyErrors(nested, `${stepPath}/${key}`, errors, depth);
    }
  });
  return errors;
}

function validateSteps(steps, { path: pathPrefix, insideForeach, ifDepth = 0 }, errors, warnings) {
  if (!isNonEmptyArray(steps)) return;

  steps.forEach((step, index) => {
    const stepPath = `${pathPrefix}[${index}]`;

    if (!KNOWN_KINDS.has(step.kind)) {
      errors.push(`${stepPath}: unknown step kind ${JSON.stringify(step.kind)}`);
      return;
    }

    const depth = ifDepth + (step.kind === 'if' ? 1 : 0);
    if (depth > MAX_IF_DEPTH) {
      errors.push(tooDeep(stepPath));
      return;
    }

    validateStepKeys(step, stepPath, errors);

    if ((step.kind === 'if' || step.kind === 'call') && isItemScoped(step) && !insideForeach) {
      errors.push(`${stepPath}: ${step.kind} step is item-scoped but is not inside a foreach`);
    }

    if (step.kind === 'if') {
      for (const key of ['then', 'else']) {
        validateSteps(step[key], { path: `${stepPath}/${key}`, insideForeach, ifDepth: depth }, errors, warnings);
      }
    }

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
      if (step.scope === 'page' || step.scope === 'detail') {
        // A value of a page: read from the page, with or without a list.
        if (!isNonEmptyArray(step.selectors)) errors.push(`${stepPath}: extract step with scope "${step.scope}" needs a non-empty "selectors" array`);
        if (step.scope === 'detail' && !insideForeach) {
          errors.push(`${stepPath}: extract step with scope "detail" only works inside a foreach (it reads the item's own page)`);
        }
      } else if (!insideForeach) {
        warnings.push(`${stepPath}: extract step "${step.key}" is not inside a foreach - it will always write null at replay time (give it "scope": "page" and "selectors" to read a value from the page)`);
      }
      if (step.relativeSelectors !== undefined && !isNonEmptyArray(step.relativeSelectors)) {
        errors.push(`${stepPath}: extract step's relativeSelectors, when present, must be a non-empty array`);
      }
    }

    if (step.kind === 'assert') {
      const check = step.check || {};
      if (!insideForeach && (check.type === 'field' || step.onFail === 'skip')) {
        errors.push(`${stepPath}: ${check.type === 'field' ? 'a field check' : 'onFail "skip"'} only works inside a foreach`);
      }
      const selectors = step.scope === 'item' ? step.relativeSelectors : step.selectors;
      if (!KNOWN_ASSERT_CHECK_TYPES.has(check.type)) {
        errors.push(`${stepPath}: unknown assert check type ${JSON.stringify(check.type)}`);
      } else if (check.type === 'field') {
        // Its shape is checked with the step's keys; it reads the item's saved values.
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
      validateSteps(step.body, {
        path: `${stepPath}/body`, insideForeach: insideForeach || step.kind === 'foreach', ifDepth: depth,
      }, errors, warnings);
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
