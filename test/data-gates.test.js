// End to end: data quality gates, protected output files, baseline handling and `accept`,
// driven through the real play()/verify() and CLI against a local page.
require('./helpers/file-policy').allowFileUrls();
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { play, verify, accept } = require('..');
const { EXIT_CODE } = require('../src/constants');
const { loadConfig } = require('../src/config');
const { makeListSite, goodRows } = require('./helpers/list-site');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const noPrices = (n) => goodRows(n).map(([name]) => [name, '']);
const blankRows = (n) => Array.from({ length: n }, () => ['', '']);

async function withSite(opts, fn) {
  const site = makeListSite(opts);
  const run = (extra = {}) => play({ siteId: site.id, sitesDir: site.sitesDir, headless: true, ...extra });
  const check = (extra = {}) => verify({ siteId: site.id, sitesDir: site.sitesDir, headless: true, requiresHeaded: false, ...extra });
  try {
    await fn(site, run, check);
  } finally {
    site.cleanup();
  }
}

test('DATA_SUSPECT is exit code 15 and no existing code moved', () => {
  assert.deepStrictEqual({ ...EXIT_CODE }, {
    OK: 0, DRIFT_BROKEN: 10, SELECTOR_UNRESOLVED: 11, ZERO_ACTIONS: 12, ABORTED: 13, ASSERT_FAILED: 14, DATA_SUSPECT: 15, SECURITY_BLOCKED: 16, HANDLER_FAILED: 17,
  });
});

test('quality config defaults and validation', () => {
  const load = (quality) => loadConfig({ cwd: '/tmp', searchUp: false, env: {}, cliOverrides: { quality } });
  assert.deepStrictEqual(load({}).quality, { strict: true, maxRowDropRatio: 0.5, maxIterationDropRatio: 0.25 });
  assert.throws(() => load({ maxRowDropRatio: 1.5 }), /maxRowDropRatio/);
  assert.throws(() => load({ strict: 'yes' }), /quality\.strict/);
});

test('a good run publishes output, leaves no partial and records a quality baseline', () => withSite({}, async (site, run) => {
  site.setRows(goodRows(4));
  const result = await run();
  assert.strictEqual(result.exitCode, 0);
  assert.strictEqual(result.quality.status, 'OK');
  assert.match(site.read('output.csv'), /Item 4/);
  assert.deepStrictEqual(site.matching(/partial|rejected/), []);
  assert.strictEqual(site.json('fingerprint.json').quality.rowCount, 4);
}));

test('a suspect run keeps the previous output and baseline and writes a .rejected file', () => withSite({}, async (site, run) => {
  site.setRows(goodRows(4));
  await run();
  const output = site.read('output.csv');
  const baseline = site.read('fingerprint.json');

  site.setRows(noPrices(4));
  const result = await run();
  assert.strictEqual(result.exitCode, EXIT_CODE.DATA_SUSPECT);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.outputPath, null);
  assert.deepStrictEqual([result.rejectedPath], site.matching(/rejected/).map(site.file));
  assert.strictEqual(result.fingerprintSaved, false);
  assert.strictEqual(site.read('output.csv'), output);
  assert.strictEqual(site.read('fingerprint.json'), baseline);
  assert.match(fs.readFileSync(result.rejectedPath, 'utf8'), /Item 4/);
  assert.deepStrictEqual(site.matching(/partial/), []);
  assert.strictEqual(site.read('history.jsonl').trim().split('\n').length, 2);
  const record = JSON.parse(fs.readFileSync(result.runRecordPath, 'utf8'));
  assert.strictEqual(record.exitCode, 15);
  assert.strictEqual(record.quality.status, 'SUSPECT');
  assert.strictEqual(record.outputPath, null);
}));

test('a suspect FIRST run creates no output and no baseline', () => withSite({}, async (site, run) => {
  site.setRows(noPrices(3));
  const result = await run();
  assert.strictEqual(result.exitCode, 15);
  assert.ok(!site.exists('output.csv'));
  assert.ok(!site.exists('fingerprint.json'));
}));

test('every row fully empty exits DATA_SUSPECT with one combined reason and keeps earlier rejected files', () => withSite({}, async (site, run) => {
  site.setRows(noPrices(3));
  await run();
  assert.strictEqual(site.matching(/rejected/).length, 1);
  site.setRows(blankRows(3));
  const result = await run();
  assert.strictEqual(result.exitCode, 15);
  assert.deepStrictEqual(result.quality.issues.map((i) => i.code), ['all-fields-empty']);
  assert.strictEqual(result.rejectedPath, null);
  assert.strictEqual(site.matching(/rejected/).length, 1);
}));

test('a row drop is suspect until accepted; accept makes it the baseline', () => withSite({}, async (site, run) => {
  site.setRows(goodRows(10));
  await run();
  site.setRows(goodRows(3));
  assert.strictEqual((await run()).exitCode, 15);
  assert.strictEqual((await run()).exitCode, 15, 'stays suspect: the baseline did not advance');

  const accepted = await accept({ siteId: site.id, sitesDir: site.sitesDir });
  assert.strictEqual(accepted.exitCode, 15);
  assert.strictEqual(site.json('fingerprint.json').quality.rowCount, 3);
  await assert.rejects(accept({ siteId: site.id, sitesDir: site.sitesDir }), /nothing to accept/i);

  assert.strictEqual((await run()).exitCode, 0);
  assert.match(site.read('output.csv'), /Item 3/);
}));

test('a later good run discards the pending suspect run, so accept cannot apply stale data', () => withSite({}, async (site, run) => {
  site.setRows(goodRows(10));
  await run();
  site.setRows(goodRows(2));
  await run();
  site.setRows(goodRows(10));
  await run();
  await assert.rejects(accept({ siteId: site.id, sitesDir: site.sitesDir }), /nothing to accept/i);
}));

test('a drift BROKEN run outranks data suspect, is protected, and can be accepted', () => withSite({}, async (site, run) => {
  // Inside a repeat, as every recording is, so an empty list is a recorded step error
  // rather than an exception out of the run.
  const flow = site.json('flow.json');
  flow.steps = [{ kind: 'repeat', times: 1, body: flow.steps }];
  fs.writeFileSync(site.file('flow.json'), JSON.stringify(flow));

  site.setRows(goodRows(4));
  await run();
  const output = site.read('output.csv');
  site.setRows([]);
  assert.strictEqual((await run()).exitCode, EXIT_CODE.DRIFT_BROKEN);
  assert.strictEqual(site.read('output.csv'), output);
  // The empty list is also a failed step, so this run cannot be approved.
  await assert.rejects(accept({ siteId: site.id, sitesDir: site.sitesDir }), /nothing to accept/i);
  site.setRows(goodRows(4));
  assert.strictEqual((await run()).exitCode, 0);
}));

test('assert failure outranks data suspect', () => withSite({
  extraSteps: [{
    kind: 'repeat',
    times: 1,
    body: [{ kind: 'assert', scope: 'page', selectors: ['#nope'], check: { type: 'count', op: 'gte', count: 1 } }],
  }],
}, async (site, run) => {
  site.setRows(noPrices(3));
  const result = await run();
  assert.strictEqual(result.exitCode, EXIT_CODE.ASSERT_FAILED);
  assert.ok(!site.exists('output.csv'));
  assert.strictEqual(site.matching(/rejected/).length, 1);
  assert.ok(!site.exists('fingerprint.json'));
}));

test('quality.strict false reports the problem, publishes, but does not advance the baseline', () => withSite({}, async (site, run) => {
  site.setRows(goodRows(4));
  await run();
  const baseline = site.read('fingerprint.json');
  site.setRows(noPrices(4));
  const result = await run({ qualityStrict: false });
  assert.strictEqual(result.exitCode, 0);
  assert.strictEqual(result.quality.status, 'SUSPECT');
  assert.doesNotMatch(site.read('output.csv'), /\$/);
  assert.strictEqual(site.read('fingerprint.json'), baseline);
}));

test('a --times smoke run neither fails on row count nor replaces the full-run baseline', () => withSite({}, async (site, run) => {
  site.setRows(goodRows(10));
  await run();
  site.setRows(goodRows(2));
  assert.strictEqual((await run({ times: 1 })).exitCode, 0);
  assert.strictEqual(site.json('fingerprint.json').quality.rowCount, 10);
}));

test('a stale .partial from a killed run is never promoted', () => withSite({}, async (site, run) => {
  site.setRows(blankRows(2));
  fs.writeFileSync(site.file('output.csv.999999999-abc.partial'), 'stale\n');
  await run({ qualityStrict: false });
  assert.ok(!site.exists('output.csv'));
  assert.deepStrictEqual(site.matching(/partial/), []);
}));

test('a run that throws leaves the real output alone and no .partial behind', () => withSite({}, async (site, run) => {
  site.setRows(goodRows(2));
  await run();
  const output = site.read('output.csv');
  const flow = site.json('flow.json');
  flow.startUrl = 'file:///definitely/not/here.html';
  fs.writeFileSync(site.file('flow.json'), JSON.stringify(flow));
  await assert.rejects(run());
  assert.strictEqual(site.read('output.csv'), output);
  assert.deepStrictEqual(site.matching(/partial/), []);
}));

test('append mode: a failed run or a verify updates neither the history nor the output', () => withSite({
  flowExtra: { config: { timeouts: { resolveWaitMs: 300 }, output: { mode: 'append' } } },
}, async (site, run, check) => {
  site.setRows(goodRows(4));
  await run();
  const history = site.read('output.records.jsonl');
  const output = site.read('output.csv');

  await check();
  assert.strictEqual(site.read('output.records.jsonl'), history, 'verify never updates history');
  assert.strictEqual(site.read('output.csv'), output);
  assert.ok(site.exists('output.verify.csv'));

  site.setRows(noPrices(4));
  assert.strictEqual((await run()).exitCode, 15);
  assert.strictEqual(site.read('output.records.jsonl'), history);
  assert.strictEqual(site.read('output.csv'), output);
  assert.match(site.read(site.matching(/rejected/)[0]), /Item 4/);

  site.setRows([...goodRows(4), ['Item 5', '$14.00']]);
  assert.strictEqual((await run()).exitCode, 0);
  assert.strictEqual(site.read('output.records.jsonl').trim().split('\n').length, 9);
  assert.match(site.read('output.csv'), /Item 5/);
}));

test('append mode: CSV is escaped once, history and dedupe keep raw values across runs', () => withSite({
  flowExtra: { config: { timeouts: { resolveWaitMs: 300 }, output: { mode: 'append', dedupeKey: ['name'] } } },
}, async (site, run) => {
  site.setRows([['=1+1', '-2,977.86'], ['@handle', '+3']]);
  await run();
  await run();
  assert.strictEqual(site.read('output.csv'), "name,price\r\n'=1+1,\"-2,977.86\"\r\n'@handle,+3\r\n");
  assert.deepStrictEqual(JSON.parse(site.read('output.records.jsonl').split('\n')[0]), { name: '=1+1', price: '-2,977.86' });
}));

test('the streamed (overwrite mode) CSV is neutralised too', () => withSite({}, async (site, run) => {
  site.setRows([['=HYPERLINK("http://x")', '-1.5%']]);
  await run();
  assert.strictEqual(site.read('output.csv'), 'name,price\r\n"\'=HYPERLINK(""http://x"")",-1.5%\r\n');
}));

test('JSON output follows the same naming rules', () => withSite({}, async (site, run, check) => {
  const outputPath = path.join(site.root, 'exports', 'rows.json');
  const exported = (name) => JSON.parse(fs.readFileSync(path.join(site.root, 'exports', name), 'utf8'));
  site.setRows(goodRows(2));
  await check({ outputPath });
  assert.ok(!fs.existsSync(outputPath));
  assert.strictEqual(exported('rows.verify.json').length, 2);
  await run({ outputPath });
  assert.strictEqual(exported('rows.json').length, 2);
  site.setRows(noPrices(2));
  await run({ outputPath });
  assert.strictEqual(exported('rows.json')[0].price, '$10.00');
  const rejected = fs.readdirSync(path.join(site.root, 'exports')).find((f) => f.startsWith('rows.rejected.'));
  assert.strictEqual(exported(rejected).length, 2);
}));

test('verify applies the no-baseline checks, writes only .verify output and never the baseline', () => withSite({}, async (site, run, check) => {
  site.setRows(goodRows(3));
  assert.strictEqual((await check()).ok, true);
  assert.ok(!site.exists('output.csv'));
  assert.ok(!site.exists('fingerprint.json'));

  site.setRows(noPrices(3));
  const bad = await check();
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.exitCode, 1);
  assert.match(bad.reasons.join(' '), /price/);
  assert.ok(!site.exists('output.csv'));
  assert.doesNotMatch(site.read('output.verify.csv'), /\$/);

  assert.strictEqual((await check({ qualityStrict: false })).ok, true);
}));

test('CLI: play exits 15, accept approves it, then play exits 0', () => withSite({}, async (site) => {
  const cli = (...args) => spawnSync('node', [CLI, ...args, `--sites-dir=${site.sitesDir}`], { cwd: site.root, encoding: 'utf8' });
  const playCli = () => cli('play', `--id=${site.id}`, '--headless=true');
  const text = (r) => r.stdout + r.stderr;

  site.setRows(goodRows(8));
  assert.strictEqual(playCli().status, 0);
  const output = site.read('output.csv');

  site.setRows(goodRows(2));
  const suspect = playCli();
  assert.strictEqual(suspect.status, 15, text(suspect));
  assert.match(text(suspect), /row count dropped/);
  assert.match(text(suspect), /output\.rejected\.[\dTZ-]+\.csv/);
  assert.strictEqual(site.read('output.csv'), output);

  const batch = cli('run', '--all', '--headless=true');
  assert.strictEqual(batch.status, 1);
  assert.match(text(batch), /exit=15 \(data suspect\)/);

  const accepted = cli('accept', `--id=${site.id}`);
  assert.strictEqual(accepted.status, 0, text(accepted));
  assert.strictEqual(playCli().status, 0);

  const nothing = cli('accept', `--id=${site.id}`);
  assert.strictEqual(nothing.status, 1);
  assert.match(text(nothing), /nothing to accept/i);

  site.setRows(noPrices(2));
  assert.strictEqual(cli('verify', `--id=${site.id}`, '--headless=true', '--requires-headed=false').status, 1);
  assert.ok(site.exists('output.verify.csv'));
}));
