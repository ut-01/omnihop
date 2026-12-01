const test = require('node:test');
const assert = require('node:assert');
const { validateFlow, stepKeyErrors } = require('../src/flow-validate');

const click = (extra) => ({ kind: 'action', selectors: ['#a'], action: { name: 'click' }, ...extra });
const flow = (...steps) => ({ startUrl: 'https://example.com', profileVersion: 1, steps });

test('optional is accepted on action and extract steps, and profileVersion at the top level', () => {
  const { errors, warnings } = validateFlow(flow(
    click({ optional: true, timeoutMs: 100 }),
    {
      kind: 'foreach',
      parentSelectors: ['ul'],
      itemSelectors: ['li'],
      body: [{ kind: 'extract', key: 'a', optional: false }, click({ optional: false })],
    },
  ));
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(warnings, []);
});

test('optional must be a boolean', () => {
  const errors = stepKeyErrors([click({ optional: 'yes' })]);
  assert.strictEqual(errors.length, 1);
  assert.match(errors[0], /optional must be a boolean/);
});

test('optional warns where replay ignores it', () => {
  const { errors, warnings } = validateFlow(flow(
    click({ optional: true, opensDetail: true }),
    click({ optional: true, returnsToList: true }),
    { kind: 'action', action: { name: 'navigate', url: 'https://example.com' }, optional: true },
  ));
  assert.deepStrictEqual(errors, []);
  assert.strictEqual(warnings.length, 3);
  assert.match(warnings[0], /opensDetail/);
  assert.match(warnings[1], /returnsToList/);
  assert.match(warnings[2], /navigate/);
});
