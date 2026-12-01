// The `if` step: conditions, branches, errors, and every walker that must see inside them.
require('./helpers/temp-home');
const test = require('node:test');
const assert = require('node:assert');
const { chromium } = require('playwright');
const { serve, delayed, FAST } = require('./helpers/http-site');
const { runFlow, collectExtractKeys } = require('../src/interpret');
const { validateFlow, stepKeyErrors } = require('../src/flow-validate');
const { verifyFlow, auditShape } = require('../src/verify');
const { countSteps } = require('../src/record');
const { findSecretRefs, preflightSecrets } = require('../src/secrets');
const { findDisallowedFlowUrls } = require('../src/policy');
const drift = require('../src/drift');
const { emitFlow } = require('../src/emit');
const { buildProfile, evaluateQuality, nextBaseline, optionalKeys } = require('../src/quality');
const { buildRunRecord } = require('../src/run-record');

const PAGE = `
  <h1>Results page</h1>
  <p id="hidden" style="display:none">hidden banner</p>
  <ul id="list">
    <li><span class="name">A</span> <span class="sale">$1</span></li>
    <li><span class="name">B</span> <span class="out">sold out</span></li>
    <li><span class="name">C</span> <span class="sale">$3</span></li>
  </ul>
  <button id="mark">mark</button>`;

let site;
let browser;
test.before(async () => {
  site = await serve({
    '/': PAGE,
    '/late': '<button id="mark">mark</button><script>setTimeout(() => { document.body.insertAdjacentHTML("beforeend", "<b id=late>late</b>"); }, 600);</script>',
    '/loading': `<button id="mark">mark</button><div id="root"></div><script>
      fetch('/slow').then(() => { document.getElementById('root').innerHTML = '<p class="error">boom</p>'; });
    </script>`,
    '/slow': delayed(900),
    '/polling': '<button id="mark">mark</button><script>setInterval(() => fetch("/tick"), 60);</script>',
    '/tick': delayed(400),
    '/churn': '<button id="mark">mark</button><div id="c"></div><script>setInterval(() => { const c = document.getElementById("c"); c.innerHTML = c.children.length > 3 ? "" : c.innerHTML + "<i></i>"; }, 30);</script>',
    '/p1': '<ul id="list"><li><span class="name">one</span></li></ul><a id="next" href="/p2">next</a>',
    '/p2': '<ul id="list"><li><span class="name">two</span></li></ul>',
  });
  browser = await chromium.launch();
});
test.after(async () => {
  await browser?.close();
  await site?.close();
});

async function run(steps, { path = '/', ...options } = {}) {
  const page = await browser.newPage();
  try {
    return await runFlow({ startUrl: site.url(path), steps }, { page, ...FAST, ...options });
  } finally {
    await page.close().catch(() => {});
  }
}

const mark = { kind: 'action', selectors: ['#mark'], action: { name: 'click' } };
const when = (condition, extra = {}) => ({ kind: 'if', condition, then: [mark], else: [mark], ...extra });
const branchOf = (stats) => stats.steps.filter((s) => s.kind === 'if').map((s) => s.branch);

for (const [condition, expected] of [
  [{ type: 'exists', selector: 'h1' }, 'then'],
  [{ type: 'exists', selector: '#nope' }, 'else'],
  [{ type: 'not-exists', selector: '#nope' }, 'then'],
  [{ type: 'not-exists', selector: 'h1' }, 'else'],
  [{ type: 'visible', selector: 'h1' }, 'then'],
  [{ type: 'visible', selector: '#hidden' }, 'else'],
  [{ type: 'visible', selector: '#nope' }, 'else'],
  [{ type: 'text-contains', selector: 'h1', value: 'Results' }, 'then'],
  [{ type: 'text-contains', selector: 'h1', value: 'Nothing' }, 'else'],
  [{ type: 'text-contains', selector: '#nope', value: 'x' }, 'else'],
  [{ type: 'url-contains', value: '127.0.0.1' }, 'then'],
  [{ type: 'url-contains', value: '/elsewhere' }, 'else'],
]) {
  test(`${condition.type} ${condition.selector ?? ''} ${condition.value ?? ''} -> ${expected}`, async () => {
    const stats = await run([when({ timeoutMs: 200, ...condition })]);
    assert.deepStrictEqual(stats.errors, []);
    assert.deepStrictEqual(branchOf(stats), [expected]);
  });
}

test('a false condition is not an error, and the branch is counted in stats and the run record', async () => {
  const stats = await run([{ kind: 'if', condition: { type: 'exists', selector: '#nope', timeoutMs: 100 }, then: [mark] }, mark]);
  assert.deepStrictEqual(stats.errors, []);
  assert.strictEqual(stats.actions, 1);
  assert.strictEqual(stats.branches.length, 1);
  assert.deepStrictEqual(
    [stats.branches[0].path, stats.branches[0].then, stats.branches[0].else],
    ['steps[0]', 0, 1],
  );
  const record = buildRunRecord({ command: 'play', siteId: 'x', startedAt: new Date(), stats });
  assert.deepStrictEqual(record.branches, stats.branches);
});

test('a condition waits for an element that appears after the page went quiet', async () => {
  const stats = await run([when({ type: 'exists', selector: '#late', timeoutMs: 2000 })], { path: '/late' });
  assert.deepStrictEqual(branchOf(stats), ['then']);
});

test('not-exists is not read while the page is still loading', async () => {
  const stats = await run([when({ type: 'not-exists', selector: '.error', timeoutMs: 100 })], { path: '/loading' });
  assert.deepStrictEqual(stats.errors, []);
  assert.deepStrictEqual(branchOf(stats), ['else']);
});

for (const type of ['exists', 'not-exists']) {
  test(`${type}: a page that never stops loading is an error, never a negative answer`, async () => {
    const stats = await run([when({ type, selector: '#nope', timeoutMs: 200 })], { path: '/polling', settleTimeoutMs: 600 });
    assert.deepStrictEqual(branchOf(stats), []);
    assert.strictEqual(stats.errors[0].type, 'CONDITION_FAILED');
    assert.match(stats.errors[0].message, /still loading/);
  });
}

test('endless DOM churn with no requests still decides, with a warning', async () => {
  const stats = await run([when({ type: 'not-exists', selector: '#nope', timeoutMs: 100 })], { path: '/churn', settleTimeoutMs: 600 });
  assert.deepStrictEqual(branchOf(stats), ['then']);
  assert.ok(stats.warnings.some((w) => w.type === 'condition-unsettled'));
});

for (const type of ['exists', 'not-exists', 'visible', 'text-contains']) {
  test(`${type}: an invalid selector is an error`, async () => {
    const condition = { type, selector: 'div[[[', timeoutMs: 100, ...(type === 'text-contains' && { value: 'x' }) };
    const stats = await run([when(condition)]);
    assert.deepStrictEqual(branchOf(stats), []);
    assert.strictEqual(stats.errors[0].type, 'CONDITION_FAILED');
    assert.strictEqual(stats.actions, 0);
    assert.ok(stats.aborted);
  });
}

test('an invalid fallback candidate is an error even when the first one matches', async () => {
  const stats = await run([{
    kind: 'foreach', parentSelectors: ['#list'], itemSelectors: ['li'],
    body: [{ kind: 'if', condition: { type: 'exists', relativeSelectors: ['.name', 'div[[['], timeoutMs: 100 }, then: [mark] }],
  }]);
  assert.strictEqual(stats.errors[0].type, 'CONDITION_FAILED');
  assert.strictEqual(stats.actions, 0);
});

for (const [name, kill] of [
  ['closed', (page) => page.close()],
  ['crashed', (page) => page.goto('chrome://crash').catch(() => {})],
]) {
  test(`a ${name} page is an error, never false`, async () => {
    const page = await browser.newPage();
    const timer = setTimeout(() => kill(page), 500);
    try {
      const stats = await runFlow({
        startUrl: site.url('/'),
        steps: [when({ type: 'exists', selector: '#nope', timeoutMs: 3000 })],
      }, { page, ...FAST });
      assert.deepStrictEqual(branchOf(stats), []);
      assert.strictEqual(stats.errors[0].type, 'CONDITION_FAILED');
    } finally {
      clearTimeout(timer);
      await page.close().catch(() => {});
    }
  });
}

const saleIf = (extra = {}) => ({
  kind: 'if',
  condition: { type: 'exists', relativeSelectors: ['.sale'], timeoutMs: 100 },
  then: [{ kind: 'extract', key: 'price', relativeSelectors: ['.sale'] }],
  else: [{
    kind: 'if',
    scope: 'item',
    condition: { type: 'text-contains', selector: '', value: 'sold out', timeoutMs: 100 },
    then: [{ kind: 'extract', key: 'status', relativeSelectors: ['.out'] }],
  }],
  ...extra,
});
const neverIf = {
  kind: 'if',
  condition: { type: 'visible', relativeSelectors: ['.never'], timeoutMs: 50 },
  then: [{ kind: 'extract', key: 'never', relativeSelectors: ['.never'] }],
};
const itemFlow = (extra) => [{
  kind: 'repeat',
  times: 1,
  body: [{
    kind: 'foreach',
    parentSelectors: ['#list'],
    itemSelectors: ['li'],
    body: [{ kind: 'extract', key: 'name', relativeSelectors: ['.name'] }, saleIf(extra), neverIf],
  }],
}];
const failures = (quality) => quality.issues.filter((i) => i.severity === 'FAIL').map((i) => i.field ?? i.code);

test('item-scoped conditions nest in repeat/foreach; branch fields keep columns and pass the gates', async () => {
  const steps = itemFlow();
  const stats = await run(steps);
  assert.deepStrictEqual(stats.errors, []);
  assert.deepStrictEqual(stats.records, [
    { name: 'A', price: '$1', status: null, never: null },
    { name: 'B', price: null, status: 'sold out', never: null },
    { name: 'C', price: '$3', status: null, never: null },
  ]);
  assert.deepStrictEqual(stats.branches.map((b) => [b.then, b.else]), [[2, 1], [1, 0], [0, 3]]);
  assert.strictEqual(stats.branches[1].path, 'steps[0].body[0].body[1].else[0]');

  const keys = collectExtractKeys(steps);
  assert.deepStrictEqual(keys, ['name', 'price', 'status', 'never']);
  const profile = buildProfile(stats.records, keys, { conditional: stats.conditionalFields });
  assert.strictEqual(profile.fields.price.emptyRate, 0);
  assert.strictEqual(profile.fields.status.emptyRate, 0);
  assert.strictEqual(profile.fields.never.emptyRate, null);
  assert.deepStrictEqual(failures(evaluateQuality(profile, null)), []);
  // A branch taken now and not last time is not a jump. The reverse loses a column, unless
  // the flow says its if may be false.
  const taken = { ...profile, fields: { ...profile.fields, never: { emptyRate: 0.9, type: 'text' } } };
  assert.deepStrictEqual(failures(evaluateQuality(taken, nextBaseline(profile, null))), []);
  assert.deepStrictEqual(evaluateQuality(profile, nextBaseline(taken, null)).issues.map((i) => i.code), ['field-vanished']);
  const allowed = buildProfile(stats.records, keys, { conditional: stats.conditionalFields, occasional: ['never'] });
  assert.deepStrictEqual(evaluateQuality(allowed, nextBaseline(taken, null)).issues, []);
});

test('a branch field that ran and never resolved still fails the empty gate', async () => {
  const steps = itemFlow({ then: [{ kind: 'extract', key: 'price', relativeSelectors: ['.gone'], timeoutMs: 50 }] });
  const stats = await run(steps);
  const profile = buildProfile(stats.records, collectExtractKeys(steps), { conditional: stats.conditionalFields });
  assert.deepStrictEqual(failures(evaluateQuality(profile, null)), ['price']);
});

test('a flow whose only fields sit in a branch never taken still reports no data', async () => {
  const steps = [{ kind: 'foreach', parentSelectors: ['#list'], itemSelectors: ['li'], body: [neverIf] }];
  const stats = await run(steps);
  const profile = buildProfile(stats.records, ['never'], { conditional: stats.conditionalFields });
  assert.deepStrictEqual(failures(evaluateQuality(profile, null)), ['all-fields-empty']);
});

test('a branch field may share its name with an object property', async () => {
  const steps = [{
    kind: 'foreach', parentSelectors: ['#list'], itemSelectors: ['li'],
    body: [saleIf({ then: [{ kind: 'extract', key: 'constructor', relativeSelectors: ['.sale'] }], else: [] })],
  }];
  const stats = await run(steps);
  const profile = buildProfile(stats.records, ['constructor'], { conditional: stats.conditionalFields });
  assert.strictEqual(profile.fields.constructor.emptyRate, 0);
});

test('a second list whose branch is never taken does not trip its field', async () => {
  const steps = [
    { kind: 'foreach', parentSelectors: ['#list'], itemSelectors: ['li'], body: [{ kind: 'extract', key: 'name', relativeSelectors: ['.name'] }] },
    { kind: 'foreach', parentSelectors: ['#list'], itemSelectors: ['li'], body: [neverIf] },
  ];
  const stats = await run(steps);
  const profile = buildProfile(stats.records, collectExtractKeys(steps), { conditional: stats.conditionalFields });
  assert.deepStrictEqual(failures(evaluateQuality(profile, null)), []);
});

test('a condition met only by a fallback candidate is reported as a fallback', async () => {
  const stats = await run([{
    kind: 'foreach',
    parentSelectors: ['#list'],
    itemSelectors: ['li'],
    body: [when({ type: 'exists', relativeSelectors: ['.gone', '.name'], timeoutMs: 100 })],
  }]);
  assert.deepStrictEqual(stats.fallbacks.map((f) => [f.what, f.candidateIndex]), [['if condition', 1]]);
});

test('expect "usually-true" warns once per step when false', async () => {
  const stats = await run(itemFlow({ expect: 'usually-true' }));
  const warnings = stats.warnings.filter((w) => w.type === 'expect-false');
  assert.strictEqual(warnings.length, 1);
  assert.match(warnings[0].message, /usually-true/);
  assert.deepStrictEqual(stats.errors, []);
});

test('an advance click inside a branch ends the repeat when its control is gone', async () => {
  const stats = await run([{
    kind: 'repeat',
    times: 5,
    untilGone: '#next',
    body: [
      { kind: 'foreach', parentSelectors: ['#list'], itemSelectors: ['li'], body: [{ kind: 'extract', key: 'name', relativeSelectors: ['.name'] }] },
      { kind: 'if', condition: { type: 'exists', selector: '#next', timeoutMs: 100 }, then: [{ kind: 'action', selectors: ['#next'], action: { name: 'click' } }] },
    ],
  }], { path: '/p1' });
  assert.deepStrictEqual(stats.errors, []);
  assert.deepStrictEqual(stats.records.map((r) => r.name), ['one', 'two']);
  assert.strictEqual(stats.repeatIterations, 2);
});

test('an item that disappears is an error for an item condition, never false', async () => {
  const remove = { kind: 'action', scope: 'page', selectors: ['#mark'], action: { name: 'click' } };
  const page = await browser.newPage();
  await page.addInitScript(() => {
    document.addEventListener('click', () => document.querySelectorAll('#list li').forEach((li) => li.remove()));
  });
  const stats = await runFlow({
    startUrl: site.url('/'),
    steps: [{
      kind: 'foreach', parentSelectors: ['#list'], itemSelectors: ['li'],
      body: [remove, { kind: 'if', condition: { type: 'not-exists', relativeSelectors: ['.sale'], timeoutMs: 100 }, then: [remove] }],
    }],
  }, { page, ...FAST, settleTimeoutMs: 400 });
  await page.close();
  assert.deepStrictEqual(branchOf(stats), []);
  // The row is looked for before the condition is asked about it.
  assert.match(stats.errors[0].type, /^LIST_(CHANGED|RESET)$/);
});

test('detail-scoped conditions read the detail tab', async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const stats = await runFlow({ startUrl: site.url('/p1'), steps: [{
    kind: 'foreach', parentSelectors: ['body'], itemSelectors: ['a#next'],
    body: [
      { kind: 'action', scope: 'item', relativeSelectors: [''], opensDetail: true, action: { name: 'click' } },
      {
        kind: 'if', scope: 'detail', condition: { type: 'url-contains', value: '/p2', timeoutMs: 100 },
        then: [{ kind: 'if', scope: 'detail', condition: { type: 'text-contains', selector: '#list', value: 'two', timeoutMs: 100 }, then: [{ kind: 'extract', key: 'seen', relativeSelectors: [''] }] }],
      },
    ],
  }] }, { page, ...FAST });
  await context.close();
  assert.deepStrictEqual(stats.errors, []);
  assert.deepStrictEqual(branchOf(stats), ['then', 'then']);
});

test('verify reports branches that never ran without failing on them', async () => {
  // Without the repeat, which verify would fault for having no advance selector.
  const result = await verifyFlow({ startUrl: site.url('/'), steps: itemFlow()[0].body }, { headless: true, ...FAST });
  assert.deepStrictEqual(result.unexercisedBranches.map((b) => b.split(' ')[0]), ['steps[0].body[2].then']);
  assert.strictEqual(result.ok, true, result.reasons.join('; '));
});

// --- static checks ----------------------------------------------------------------

const errorsOf = (step) => validateFlow({ startUrl: 'https://a.test/', steps: [step] }).errors.join('\n');
const good = { kind: 'if', condition: { type: 'exists', selector: 'h1' }, then: [mark] };

test('validate accepts a well-formed if and refuses malformed ones', () => {
  assert.strictEqual(errorsOf(good), '');
  for (const [patch, pattern] of [
    [{ condition: undefined }, /condition/],
    [{ condition: { type: 'exist', selector: 'h1' } }, /unknown condition type/],
    [{ condition: { type: 'exists' } }, /selector/],
    [{ condition: { type: 'exists', selector: '' } }, /selector/],
    [{ condition: { type: 'text-contains', selector: 'h1' } }, /value/],
    [{ condition: { type: 'url-contains' } }, /value/],
    [{ condition: { type: 'url-contains', value: 'x', selector: 'h1' } }, /selector/],
    [{ condition: { type: 'exists', selector: 'h1', timeout: 5 } }, /unknown key "timeout"/],
    [{ condition: { type: 'exists', selector: 'h1', timeoutMs: -1 } }, /timeoutMs/],
    [{ condition: { type: 'exists', relativeSelectors: [] } }, /relativeSelectors/],
    [{ scope: 'page', condition: { type: 'exists', relativeSelectors: ['a'] } }, /scope/],
    [{ scope: 'frame' }, /scope/],
    [{ scope: 'item' }, /foreach/],
    [{ then: undefined }, /then/],
    [{ then: [] }, /then/],
    [{ then: {} }, /then/],
    [{ else: 'x' }, /else/],
    [{ else: [{ kind: 'nope' }] }, /unknown step kind/],
    [{ expect: 'always' }, /expect/],
    [{ timeoutMs: 100 }, /condition\.timeoutMs/],
  ]) {
    assert.match(errorsOf({ ...good, ...patch }), pattern, JSON.stringify(patch));
  }
});

test('replay refuses a malformed if, and one nested too deep, before any page is opened', async () => {
  const before = site.hits.length;
  await assert.rejects(runFlow({ startUrl: site.url('/'), steps: [{ ...good, condition: { type: 'nope' } }] }), /unknown condition type/);
  const nest = (n) => (n ? { ...good, then: [nest(n - 1)] } : mark);
  assert.deepStrictEqual(stepKeyErrors([nest(10)]), []);
  assert.match(stepKeyErrors([nest(11)]).join('\n'), /nested more than 10/);
  assert.match(errorsOf(nest(11)), /nested more than 10/);
  await assert.rejects(runFlow({ startUrl: site.url('/'), steps: [nest(11)] }), /nested more than 10/);
  assert.strictEqual(site.hits.length, before);
});

test('every static walker sees inside then and else', () => {
  const fill = (name) => ({ kind: 'action', selectors: ['#x'], action: { name: 'fill', text: `{{env:${name}}}` } });
  const loop = (id) => ({
    kind: 'repeat',
    times: 2,
    untilGone: `#next-${id}`,
    body: [{ kind: 'foreach', parentSelectors: [`#p-${id}`], itemSelectors: [`.i-${id}`], body: [{ kind: 'extract', key: id, relativeSelectors: ['b'], optional: true }] }],
  });
  const steps = [{
    kind: 'if',
    condition: { type: 'exists', selector: 'h1' },
    then: [fill('THEN_PW'), loop('a')],
    else: [fill('ELSE_PW'), loop('b'), { kind: 'action', selectors: [], action: { name: 'navigate', url: 'file:///etc/hosts' } }],
  }];
  assert.strictEqual(countSteps(steps), 10);
  assert.deepStrictEqual(findSecretRefs(steps), ['THEN_PW', 'ELSE_PW']);
  const bad = JSON.parse(JSON.stringify(steps));
  bad[0].else[0].action.text = '{{ env:PW }}';
  assert.deepStrictEqual(preflightSecrets(bad).malformed, ['steps[0].else[0]']);
  assert.deepStrictEqual(findDisallowedFlowUrls({ startUrl: 'https://a.test/', steps }, {}).map((p) => p.where), ['steps[0].else[2]']);
  assert.deepStrictEqual(collectExtractKeys(steps), ['a', 'b']);
  assert.deepStrictEqual(optionalKeys(steps), ['a', 'b']);

  const watched = drift.driftSelectorsFor({ steps });
  assert.deepStrictEqual(watched.map((w) => w.selector), ['#next-a', '#p-a', '.i-a', '#next-b', '#p-b', '.i-b']);
  assert.ok(watched.every((w) => w.conditional));

  const { problems } = auditShape({ steps: [{ ...steps[0], else: [{ kind: 'action', scope: 'page', selectors: [], action: { name: 'click' } }] }] });
  assert.match(problems.join('\n'), /0\.else\.0: click step has no selector/);

  const script = emitFlow({ steps });
  for (const text of ['#p-a', '#p-b', '} else {']) assert.ok(script.includes(text), text);
  assert.doesNotThrow(() => new Function(script));
});

test('a file navigation after a web visit inside a branch is refused', () => {
  const nav = (url) => ({ kind: 'action', selectors: [], action: { name: 'navigate', url } });
  const steps = [{ kind: 'if', condition: { type: 'exists', selector: 'h1' }, then: [nav('https://a.test/')] }, nav('file:///tmp/x')];
  const found = findDisallowedFlowUrls({ startUrl: 'file:///tmp/a', steps }, { allowFileUrls: true });
  assert.deepStrictEqual(found.map((p) => p.where), ['steps[1]']);
});

test('a branch inside a foreach counts as touching the item', () => {
  const flow = {
    steps: [{
      kind: 'foreach', parentSelectors: ['#p'], itemSelectors: ['li'],
      body: [{ kind: 'if', condition: { type: 'exists', relativeSelectors: ['a'] }, then: [mark] }],
    }],
  };
  assert.deepStrictEqual(auditShape(flow).problems, []);
});

test('drift only warns for selectors that live in a branch', () => {
  const list = { kind: 'foreach', parentSelectors: ['#p'], itemSelectors: ['li'], body: [mark] };
  const flow = { steps: [{ kind: 'if', condition: { type: 'exists', selector: 'h1' }, then: [list] }] };
  const names = ['foreach[0.then.0].parent', 'foreach[0.then.0].items'];
  assert.deepStrictEqual(drift.driftSelectorsFor(flow).map((w) => w.name), names);
  const previous = { selectorCounts: { [names[0]]: 1, [names[1]]: 3 }, foreachIterations: 3 };
  const current = { selectorCounts: { [names[0]]: 0, [names[1]]: 0 }, foreachIterations: 0, conditionalSelectors: names, conditionalForeach: true };
  assert.strictEqual(drift.classifyDrift(previous, current).status, 'WARNING');
  // The same selector used outside a branch too stays strict.
  flow.steps.push(list);
  assert.ok(drift.driftSelectorsFor(flow).every((w) => !w.conditional));
});
