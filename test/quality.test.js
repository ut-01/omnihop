// src/quality.js - pure data-quality checks, no browser.
const test = require('node:test');
const assert = require('node:assert');

const { buildProfile, evaluateQuality, nextBaseline } = require('../src/quality');

const KEYS = ['name', 'price'];
const OPTIONS = { strict: true, maxRowDropRatio: 0.5 };
const rows = (n, make = (i) => ({ name: `Item ${i}`, price: `$${i}.00` })) => Array.from({ length: n }, (_, i) => make(i));

function run(records, { baseline = null, skipped = 0, options = OPTIONS, times } = {}) {
  const profile = buildProfile(records, KEYS, { emptyRecordsSkipped: skipped, times });
  return evaluateQuality(profile, baseline, options);
}
const codes = (result, severity) => result.issues.filter((i) => i.severity === severity).map((i) => i.code);
const baselineOf = (records) => buildProfile(records, KEYS);

test('a healthy run is OK with and without a baseline', () => {
  assert.strictEqual(run(rows(4)).status, 'OK');
  assert.strictEqual(run(rows(4), { baseline: baselineOf(rows(4)) }).status, 'OK');
});

test('a field is only measured over the rows that carry it (two lists in one flow)', () => {
  const profile = buildProfile([{ a: '1' }, { a: '2' }, { b: 'x' }], ['a', 'b']);
  assert.strictEqual(profile.fields.a.emptyRate, 0);
  assert.strictEqual(profile.fields.b.emptyRate, 0);
});

test('a flow with no extract fields is not data-checked', () => {
  assert.strictEqual(buildProfile([], []), null);
  assert.strictEqual(evaluateQuality(null, null, OPTIONS).status, 'OK');
});

test('a field empty on every row fails, naming the field', () => {
  const result = run(rows(3, (i) => ({ name: `Item ${i}`, price: i ? null : '  ' })));
  assert.strictEqual(result.status, 'SUSPECT');
  assert.strictEqual(result.gate, true);
  assert.deepStrictEqual(codes(result, 'FAIL'), ['field-empty']);
  assert.strictEqual(result.issues[0].field, 'price');
});

test('every field failing is reported once, mentioning the skipped empty rows', () => {
  const result = run([], { skipped: 7, baseline: baselineOf(rows(7)) });
  assert.deepStrictEqual(codes(result, 'FAIL'), ['all-fields-empty']);
  assert.match(result.issues[0].message, /name, price/);
  assert.match(result.issues[0].message, /7 fully empty row/);
});

test('zero rows from an extracting flow fails even with nothing skipped', () => {
  assert.deepStrictEqual(codes(run([]), 'FAIL'), ['all-fields-empty']);
});

test('an empty-rate jump fails; a small increase does not', () => {
  const baseline = baselineOf(rows(10));
  const mostlyEmpty = rows(10, (i) => ({ name: `Item ${i}`, price: i < 8 ? '' : '$1' }));
  assert.deepStrictEqual(codes(run(mostlyEmpty, { baseline }), 'FAIL'), ['empty-rate-jump']);
  const slightlyEmpty = rows(10, (i) => ({ name: `Item ${i}`, price: i < 2 ? '' : '$1' }));
  assert.strictEqual(run(slightlyEmpty, { baseline }).status, 'OK');
});

test('row count drop beyond maxRowDropRatio fails; at the limit it passes', () => {
  const baseline = baselineOf(rows(10));
  assert.strictEqual(run(rows(5), { baseline }).status, 'OK');
  assert.deepStrictEqual(codes(run(rows(4), { baseline }), 'FAIL'), ['row-drop']);
  assert.strictEqual(run(rows(4), { baseline, options: { strict: true, maxRowDropRatio: 0.9 } }).status, 'OK');
});

test('row count is only compared between runs made with the same --times override', () => {
  const baseline = baselineOf(rows(10));
  assert.strictEqual(run(rows(2), { baseline, times: 1 }).status, 'OK');
});

test('a field changing between number and text warns only', () => {
  const result = run(rows(4, (i) => ({ name: `Item ${i}`, price: `call us ${i}` })), { baseline: baselineOf(rows(4)) });
  assert.strictEqual(result.status, 'OK');
  assert.deepStrictEqual(codes(result, 'WARN'), ['type-change']);
});

test('two columns becoming identical warns once, and not again once it is the baseline', () => {
  const same = rows(4, (i) => ({ name: `Item ${i}`, price: `Item ${i}` }));
  const result = run(same, { baseline: baselineOf(rows(4)) });
  assert.ok(codes(result, 'WARN').includes('identical-columns'));
  assert.ok(!codes(run(same, { baseline: baselineOf(same) }), 'WARN').includes('identical-columns'));
});

test('strict false reports the problem but does not gate the run', () => {
  const result = run([], { options: { strict: false, maxRowDropRatio: 0.5 } });
  assert.strictEqual(result.status, 'SUSPECT');
  assert.strictEqual(result.gate, false);
});

const goodRun = (previous, records) => nextBaseline(buildProfile(records, KEYS), previous);

test('gradual row decay is caught against the median of recent good runs', () => {
  let baseline = null;
  for (const n of [100, 100, 100, 60]) {
    assert.strictEqual(run(rows(n), { baseline }).status, 'OK');
    baseline = goodRun(baseline, rows(n));
  }
  // 40% under the last run, 64% under the median of the recent ones.
  const result = run(rows(36), { baseline });
  assert.deepStrictEqual(codes(result, 'FAIL'), ['row-drop']);
  assert.match(result.issues[0].message, /median/);
});

test('a gradually emptying field is caught against the median of recent good runs', () => {
  const withEmpty = (share) => rows(10, (i) => ({ name: `Item ${i}`, price: i < share ? '' : '$1' }));
  let baseline = null;
  for (const share of [0, 0, 0, 4]) baseline = goodRun(baseline, withEmpty(share));
  assert.deepStrictEqual(codes(run(withEmpty(7), { baseline }), 'FAIL'), ['empty-rate-jump']);
});

test('only the recent good runs are remembered', () => {
  let baseline = null;
  for (let i = 0; i < 20; i++) baseline = goodRun(baseline, rows(10));
  assert.strictEqual(baseline.recent.length, 7);
});

test('optional fields are not failed for being empty, and failures mention the option', () => {
  const noPrice = rows(4, (i) => ({ name: `Item ${i}`, price: '' }));
  const required = run(noPrice);
  assert.match(required.issues[0].message, /"optional": true/);
  const profile = buildProfile(noPrice, KEYS, { optional: ['price'] });
  assert.strictEqual(evaluateQuality(profile, baselineOf(rows(4)), OPTIONS).status, 'OK');
  const nothing = buildProfile([], KEYS, { optional: ['price'] });
  assert.strictEqual(evaluateQuality(nothing, null, OPTIONS).status, 'SUSPECT');
});

test('a baseline that already had a field empty (accepted) stops failing on it', () => {
  const noPrice = rows(4, (i) => ({ name: `Item ${i}`, price: '' }));
  assert.strictEqual(run(noPrice, { baseline: baselineOf(noPrice) }).status, 'OK');
  assert.strictEqual(run([], { baseline: baselineOf([]) }).status, 'OK');
});
