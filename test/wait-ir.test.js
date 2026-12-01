// "Wait" in the IR: a pure function over a synthetic action stream. The marker rides
// in-band, the picked element out-of-band, and the result is a `waitFor` key on the
// action step that came before the press.
const test = require('node:test');
const assert = require('node:assert');

const { buildFlow } = require('../src/ir');
const { MARKER_PREFIX } = require('../src/constants');

const marker = (meaning) => ({ name: 'click', selector: `internal:role=button[name="${MARKER_PREFIX}${meaning}"i]`, clickCount: 1 });
const click = (name) => ({ name: 'click', selector: `internal:role=link[name="${name}"i]`, clickCount: 1 });
const log = (...actions) => actions.map((action, seq) => ({ seq, action }));
const start = { name: 'navigate', url: 'https://example.test/' };
const WAIT = marker('wait:pick');

const wait = (overrides = {}) => ({ type: 'wait', state: 'visible', timeoutMs: 30000, selectors: ['ul#results', 'body > ul'], ...overrides });
const scope = { type: 'F', phase: 'scope', parents: ['#results'], items: ['li.card'], count: 3 };
const inItem = (text) => ({ type: 'F', phase: 'bodyEvent', n: 0, inItem: true, text, rel: [''] });

const build = (actions, overlayEvents) => buildFlow({ siteId: 's', url: start.url, actionLog: log(start, ...actions), overlayEvents });
const types = (warnings) => warnings.map((w) => w.type);

test('a wait attaches to the preceding action step and adds no step of its own', () => {
  const { flow, warnings } = build([click('Load'), marker('ui:wait-toggle'), WAIT], [wait()]);
  assert.strictEqual(flow.steps.length, 1);
  assert.deepStrictEqual(flow.steps[0].waitFor, { selector: 'ul#results', state: 'visible', timeoutMs: 30000 });
  assert.ok(!JSON.stringify(flow).includes(MARKER_PREFIX));
  assert.deepStrictEqual(warnings, []);
});

test('"disappears" and a custom timeout are carried through', () => {
  const { flow } = build([click('Load'), WAIT], [wait({ state: 'hidden', timeoutMs: 5000, selectors: ['div#spinner'] })]);
  assert.deepStrictEqual(flow.steps[0].waitFor, { selector: 'div#spinner', state: 'hidden', timeoutMs: 5000 });
});

test('a wait with no preceding action step warns, and does not shift later waits', () => {
  const { flow, warnings } = build(
    [WAIT, click('Load'), WAIT],
    [wait({ selectors: ['#first'] }), wait({ selectors: ['#second'] })]
  );
  assert.deepStrictEqual(types(warnings), ['wait-without-step']);
  assert.strictEqual(flow.steps.length, 1);
  assert.strictEqual(flow.steps[0].waitFor.selector, '#second');
});

test('inside a foreach, a wait attaches to the preceding per-item step', () => {
  const { flow, warnings } = build(
    [marker('F:arm'), click('Alpha'), WAIT, marker('F:close')],
    [scope, inItem('Alpha'), wait()]
  );
  const [foreach] = flow.steps;
  assert.strictEqual(foreach.body[0].scope, 'item');
  assert.strictEqual(foreach.body[0].waitFor.selector, 'ul#results');
  assert.deepStrictEqual(warnings, []);
});

test('a wait looks back past field and check steps to the action before them', () => {
  const { flow, warnings } = build(
    [marker('F:arm'), click('Alpha'), marker('field:pick:title'), marker('assert:pick'), WAIT, marker('F:close')],
    [
      scope, inItem('Alpha'),
      { type: 'field', key: 'title', rel: ['a'] },
      { type: 'assert', checkType: 'count', op: 'gte', count: 1, selectors: ['h1'] },
      wait(),
    ]
  );
  const { body } = flow.steps[0];
  assert.deepStrictEqual(body.map((s) => s.kind), ['action', 'extract', 'assert']);
  assert.ok(body[0].waitFor);
  assert.deepStrictEqual(warnings, []);
});

test('a wait first thing inside a block attaches to the step before the block, with a warning', () => {
  const { flow, warnings } = build(
    [click('Search'), marker('R:start'), marker('F:arm'), WAIT, click('Alpha'), marker('F:close'), marker('R:end')],
    [scope, wait(), inItem('Alpha')]
  );
  assert.ok(flow.steps[0].waitFor);
  assert.strictEqual(flow.steps[1].body[0].body[0].waitFor, undefined);
  assert.ok(types(warnings).includes('wait-moved-before-block'), JSON.stringify(warnings));
});

test('a wait right after a closed block is skipped, not pushed into the loop', () => {
  const { flow, warnings } = build(
    [marker('F:arm'), click('Alpha'), marker('F:close'), WAIT],
    [scope, inItem('Alpha'), wait()]
  );
  assert.ok(!JSON.stringify(flow).includes('waitFor'));
  assert.deepStrictEqual(types(warnings), ['wait-after-block']);
});

test('pointing at an element inside one item warns, because replay searches the whole page', () => {
  const { flow, warnings } = build(
    [marker('F:arm'), click('Alpha'), WAIT, marker('F:close')],
    [scope, inItem('Alpha'), wait({ inItem: true })]
  );
  assert.ok(flow.steps[0].body[0].waitFor);
  assert.deepStrictEqual(types(warnings), ['wait-inside-item']);
});

test('a second wait on the same step replaces the first and says so', () => {
  const { flow, warnings } = build([click('Load'), WAIT, WAIT], [wait({ selectors: ['#a'] }), wait({ selectors: ['#b'] })]);
  assert.strictEqual(flow.steps[0].waitFor.selector, '#b');
  assert.deepStrictEqual(types(warnings), ['wait-replaced']);
});

test('an abandoned pick is silent and keeps later waits aligned', () => {
  const { flow, warnings } = build(
    [click('One'), WAIT, click('Two'), WAIT],
    [
      { type: 'wait', armed: true, id: 'a' }, { type: 'wait', cancelled: true, id: 'a' },
      { type: 'wait', armed: true, id: 'b' }, wait({ id: 'b', selectors: ['#real'] }),
    ]
  );
  assert.strictEqual(flow.steps[0].waitFor, undefined);
  assert.strictEqual(flow.steps[1].waitFor.selector, '#real');
  assert.deepStrictEqual(warnings, []);
});

test('a wait marker with no pick, or no usable selector, warns', () => {
  assert.deepStrictEqual(types(build([click('Load'), WAIT], []).warnings), ['wait-without-pick']);
  assert.deepStrictEqual(types(build([click('Load'), WAIT], [wait({ selectors: [] })]).warnings), ['wait-unaddressable']);
});

test('a wait on the paging click keeps it as the repeat block\'s advance control', () => {
  const { flow } = build([marker('R:start'), click('Next'), WAIT, marker('R:end')], [wait()]);
  const [repeat] = flow.steps;
  assert.match(repeat.untilGone, /Next/);
  assert.ok(repeat.body[0].waitFor);
});

test('block warnings use the button names a person can see', () => {
  const { warnings } = build([marker('R:end'), marker('F:close'), marker('F:arm'), marker('R:start')], []);
  const text = warnings.map((w) => w.message).join('\n');
  assert.match(text, /Repeat pages/);
  assert.match(text, /For each item/);
  assert.doesNotMatch(text, /\b[RF] (was|is)\b/);
});
