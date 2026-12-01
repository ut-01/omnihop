// password.js - which `fill` steps type into a password field. A leaf module.
//
// New recordings carry `action.password` (record.js asks the live element). The selector
// test covers older recordings, hand-written steps, and a field that was gone before it
// could be asked. It errs towards "password": a false match only masks text in flow.js.
const PASSWORD_SELECTOR = /passw|passcode|(?:^|[^a-z])(?:pwd|pw)(?![a-z])|type=\\?["']?password/i;
const PLACEHOLDERS_ONLY = /^(?:\{\{env:[A-Za-z_][A-Za-z0-9_]*\}\})+$/;
const MASK = '********';

function isPasswordFill(step) {
  if (step?.kind !== 'action' || step.action?.name !== 'fill') return false;
  if (step.action.password === true) return true;
  return [...(step.selectors || []), ...(step.relativeSelectors || [])]
    .some((selector) => PASSWORD_SELECTOR.test(selector));
}

// A password step whose text is something other than placeholders.
const hasLiteralPassword = (step) => (
  isPasswordFill(step) && !!step.action.text && !PLACEHOLDERS_ONLY.test(step.action.text)
);

module.exports = { isPasswordFill, hasLiteralPassword, MASK };
