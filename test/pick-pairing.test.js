// How ir.js pairs toolbar presses with picks. New recordings announce every pick with an
// id when the button is pressed, so an abandoned pick can never hand its slot to a later
// one. Recordings made before that (no ids) must keep folding exactly as they did.
const test = require('node:test');
const assert = require('node:assert');

const { buildFlow } = require('../src/ir');
const { MARKER_PREFIX } = require('../src/constants');

const marker = (meaning, name = 'click') => ({ name, selector: `internal:role=button[name="${MARKER_PREFIX}${meaning}"i]`, clickCount: 1 });
const click = (name) => ({ name: 'click', selector: `internal:role=link[name="${name}"i]`, clickCount: 1 });
const log = (...actions) => actions.map((action, seq) => ({ seq, action }));
const start = { name: 'navigate', url: 'https://example.test/' };
const build = (actions, overlayEvents = []) => buildFlow({ siteId: 's', url: start.url, actionLog: log(start, ...actions), overlayEvents });
const types = (warnings) => warnings.map((w) => w.type);

const armed = (type, id) => (type === 'F' ? { type, phase: 'armed', id } : { type, armed: true, id });
const cancelled = (type, id) => (type === 'F' ? { type, phase: 'cancel', id } : { type, cancelled: true, id });
const scope = (id) => ({ type: 'F', phase: 'scope', parents: ['#results'], items: ['li.card'], count: 3, ...(id ? { id } : {}) });
const inItem = (text) => ({ type: 'F', phase: 'bodyEvent', n: 0, inItem: true, text, rel: [''] });
const check = (id, selector) => ({ type: 'assert', id, checkType: 'count', op: 'gte', count: 1, selectors: [selector] });

test('only a click is a marker: key presses and fills on toolbar controls are dropped', () => {
  const { flow, warnings } = build([
    marker('R:start', 'press'), marker('R:start'), click('Next'), marker('R:end', 'press'), marker('R:end'),
    marker('assert:pick', 'press'),
  ]);
  assert.deepStrictEqual(flow.steps.map((s) => s.kind), ['repeat']);
  assert.deepStrictEqual(flow.steps[0].body.map((s) => s.action.name), ['click']);
  assert.deepStrictEqual(warnings, []);
});

for (const [kind, meaning, result, read] of [
  ['assert', 'assert:pick', (id, s) => check(id, s), (step) => step.selectors[0]],
  ['wait', 'wait:pick', (id, s) => ({ type: 'wait', id, state: 'visible', timeoutMs: 1000, selectors: [s] }), (step) => step.waitFor.selector],
]) {
  for (const [how, extra] of [['cancelled', [cancelled(kind, 'a')]], ['lost without a cancel message', []]]) {
    test(`an abandoned ${kind} pick (${how}) never takes a later pick`, () => {
      const { flow } = build(
        [click('One'), marker(meaning), click('Two'), marker(meaning)],
        [armed(kind, 'a'), ...extra, armed(kind, 'b'), result('b', '#second')]
      );
      const steps = flow.steps.filter((s) => (kind === 'wait' ? s.waitFor : s.kind === 'assert'));
      assert.strictEqual(steps.length, 1);
      assert.strictEqual(read(steps[0]), '#second');
      assert.strictEqual(flow.steps.indexOf(steps[0]), kind === 'wait' ? 1 : 2);
    });
  }
}

test('an abandoned field pick never takes a later field', () => {
  const { flow } = build(
    [marker('F:arm'), marker('field:pick:price'), marker('field:pick:title'), marker('F:close')],
    [armed('F', 'f'), scope('f'), armed('field', 'a'), armed('field', 'b'), { type: 'field', id: 'b', key: 'title', rel: ['a'] }]
  );
  assert.deepStrictEqual(flow.steps[0].body.map((s) => s.key), ['title']);
});

test('a cancelled "For each item" press opens no block, and the next one gets its own list', () => {
  const { flow, warnings } = build(
    [marker('F:arm'), marker('ui:F:cancel'), click('Outside'), marker('F:arm'), click('Alpha'), marker('F:close')],
    [armed('F', 'a'), cancelled('F', 'a'), armed('F', 'b'), scope('b'), inItem('Alpha')]
  );
  assert.deepStrictEqual(flow.steps.map((s) => s.kind), ['action', 'foreach']);
  assert.deepStrictEqual(warnings, []);
});

test('a "For each item" block finished with nothing in it is left out', () => {
  const { flow, warnings } = build(
    [marker('R:start'), marker('F:arm'), marker('F:close'), click('Next'), marker('R:end')],
    [armed('F', 'a'), scope('a')]
  );
  assert.deepStrictEqual(flow.steps[0].body.map((s) => s.kind), ['action']);
  assert.deepStrictEqual(types(warnings), ['foreach-discarded']);
});

test('old recordings (no pick ids) fold as before', () => {
  const { flow } = build(
    [marker('F:arm'), marker('F:close'), click('One'), marker('assert:pick'), marker('assert:pick')],
    [scope(), check(undefined, '#a'), check(undefined, '#b')]
  );
  assert.deepStrictEqual(flow.steps.map((s) => s.kind), ['foreach', 'action', 'assert', 'assert']);
  assert.deepStrictEqual(flow.steps.slice(2).map((s) => s.selectors[0]), ['#a', '#b']);
});

test('buildFlow reports where a wait pressed now would go', () => {
  assert.strictEqual(build([]).waitTarget.step, null);
  assert.ok(build([click('One')]).waitTarget.step);
  const after = build([marker('F:arm'), click('Alpha'), marker('F:close')], [armed('F', 'a'), scope('a'), inItem('Alpha')]);
  assert.strictEqual(after.waitTarget.afterBlock, true);
});

test('warnings are written for people, not for this codebase', () => {
  const messages = [
    build([marker('F:arm'), click('Alpha'), click('Beta'), marker('F:close')], [scope(), inItem('zzz')]),
    build([marker('F:arm'), click('Alpha'), marker('F:close'), marker('field:pick:x'), marker('assert:pick')], [scope()]),
    build([marker('F:arm'), marker('F:close')], [scope()]),
  ].flatMap((r) => r.warnings.map((w) => w.message));
  assert.ok(messages.length >= 4, messages.join('\n'));
  for (const message of messages) {
    assert.doesNotMatch(message, /foreach|observation|selector|scope|assert|replayable|iteration/i, message);
  }
});
