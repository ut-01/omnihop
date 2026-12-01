// Ways a run could destroy or silently replace good data: overlapping runs, stale approval,
// broken baseline files, smoke runs, thrown runs, symlinked and device outputs.
require('./helpers/file-policy').allowFileUrls();
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { play, verify, record, accept } = require('..');
const { EXIT_CODE } = require('../src/constants');
const { loadConfig } = require('../src/config');
const { openOutput, finishPlay } = require('../src/post-run');
const { makeListSite, goodRows } = require('./helpers/list-site');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const noPrices = (n) => goodRows(n).map(([name]) => [name, '']);

async function withSite(opts, fn) {
  const site = makeListSite(opts);
  const run = (extra = {}) => play({ siteId: site.id, sitesDir: site.sitesDir, headless: true, ...extra });
  const check = (extra = {}) => verify({ siteId: site.id, sitesDir: site.sitesDir, headless: true, requiresHeaded: false, ...extra });
  const ok = () => accept({ siteId: site.id, sitesDir: site.sitesDir });
  try {
    await fn(site, run, check, ok);
  } finally {
    site.cleanup();
  }
}

const cliFor = (site) => (...args) => spawnSync('node', [CLI, ...args, `--sites-dir=${site.sitesDir}`], { cwd: site.root, encoding: 'utf8' });
const filesMatching = (dir, pattern) => fs.readdirSync(dir).filter((f) => pattern.test(f)).sort();
const rejectedFiles = (site) => filesMatching(site.siteDir, /^output\.rejected\./);
const runRecords = (site) => (site.exists('runs') ? fs.readdirSync(site.file('runs')) : []);
const editFlow = (site, edit) => {
  const flow = site.json('flow.json');
  edit(flow);
  fs.writeFileSync(site.file('flow.json'), JSON.stringify(flow));
};
const inRepeat = (site) => editFlow(site, (flow) => { flow.steps = [{ kind: 'repeat', times: 1, body: flow.steps }]; });
// A pid that certainly belongs to no running process.
const deadPid = () => spawnSync('node', ['-e', '']).pid;
const withLivePid = async (fn) => {
  const child = spawn('node', ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    await fn(child.pid);
  } finally {
    child.kill();
  }
};
const lockBody = (pid) => JSON.stringify({ pid, host: require('node:os').hostname(), token: 'x' });

// 1. overlapping runs ---------------------------------------------------------------

test('two overlapping plays of one site: one runs, the other fails clearly, output survives', () => withSite({}, async (site, run) => {
  site.setRows(goodRows(3));
  const results = await Promise.allSettled([run(), run()]);
  const failed = results.filter((r) => r.status === 'rejected');
  assert.strictEqual(failed.length, 1);
  assert.match(failed[0].reason.message, /another run/i);
  assert.match(site.read('output.csv'), /Item 3/);
  assert.deepStrictEqual(filesMatching(site.siteDir, /\.(lock|partial|tmp)$/), []);
  assert.strictEqual((await run()).exitCode, 0);
}));

test('a lock held by a live process blocks play and verify; a dead one is taken over', () => withSite({}, async (site, run, check, ok) => {
  site.setRows(goodRows(3));
  await withLivePid(async (pid) => {
    fs.writeFileSync(site.file('.run.lock'), lockBody(pid));
    await assert.rejects(run(), new RegExp(`another run.*pid ${pid}.*\\.run\\.lock`, 's'));
    await assert.rejects(check(), /another run/i);
    await assert.rejects(ok(), /another run/i);
    assert.ok(site.exists('.run.lock'), 'someone else\'s lock is left in place');
  });
  fs.writeFileSync(site.file('.run.lock'), lockBody(deadPid()));
  assert.strictEqual((await run()).exitCode, 0);
  assert.ok(!site.exists('.run.lock'));
}));

test('two sites sharing one output path cannot write it at the same time', () => withSite({}, async (site, run) => {
  const outputPath = path.join(site.root, 'shared.csv');
  site.setRows(goodRows(3));
  await withLivePid(async (pid) => {
    fs.writeFileSync(`${outputPath}.lock`, lockBody(pid));
    await assert.rejects(run({ outputPath }), /shared\.csv.*another run/is);
    assert.ok(!site.exists('.run.lock'), 'the site lock is released again');
  });
}));

test('only the temporary files of dead processes are swept', () => withSite({}, async (site, run) => {
  site.setRows(goodRows(2));
  await withLivePid(async (pid) => {
    const dead = `output.csv.${deadPid()}-abc123.partial`;
    const live = `output.csv.${pid}-abc123.partial`;
    fs.writeFileSync(site.file(dead), 'stale');
    fs.writeFileSync(site.file(live), 'busy');
    await run();
    assert.ok(!site.exists(dead));
    assert.ok(site.exists(live));
  });
}));

// 2, 11. what may be approved -------------------------------------------------------

test('a suspect run that also had a failed step leaves nothing to accept', () => withSite({
  extraSteps: [{ kind: 'repeat', times: 1, body: [{ kind: 'assert', scope: 'page', selectors: ['#nope'], check: { type: 'count', op: 'gte', count: 1 } }] }],
}, async (site, run, check, ok) => {
  site.setRows(noPrices(3));
  const result = await run();
  assert.strictEqual(result.exitCode, EXIT_CODE.ASSERT_FAILED);
  assert.strictEqual(result.acceptable, false);
  assert.ok(!site.exists('pending-baseline.json'));
  await assert.rejects(ok(), /nothing to accept/i);
  const cli = cliFor(site)('play', `--id=${site.id}`, '--headless=true');
  assert.doesNotMatch(cli.stdout + cli.stderr, /accept --id/);
}));

test('accept refuses a pending file that records an aborted run or step errors', () => withSite({}, async (site, run, check, ok) => {
  for (const bad of [{ aborted: 'gave up', errorCount: 0 }, { aborted: null, errorCount: 2 }]) {
    fs.writeFileSync(site.file('pending-baseline.json'), JSON.stringify({ ...bad, issues: [], fingerprint: {} }));
    await assert.rejects(ok(), /cannot be accepted/i);
    assert.ok(!site.exists('fingerprint.json'));
  }
}));

// Synthetic stats: error codes from elsewhere (page-turn-failed, WAIT_TIMEOUT) must fail
// the run without this module knowing them.
function finishSynthetic(site, stats) {
  const config = loadConfig({ cwd: site.root, env: {}, cliOverrides: { sitesDir: site.sitesDir } });
  const common = { config, siteId: site.id, siteDir: site.siteDir };
  const output = openOutput({ ...common, command: 'play' });
  fs.writeFileSync(output.runOptions.outputPath, 'name,price\r\nnew,1\r\n');
  return finishPlay({
    ...common,
    sitesDir: site.sitesDir,
    flow: site.json('flow.json'),
    stats: {
      actions: 2, repeatIterations: 1, foreachIterations: 1, fallbacks: [], warnings: [], errors: [], aborted: null,
      emptyRecordsSkipped: 0, records: [{ name: 'new', price: '1' }], ...stats,
    },
    fingerprint: { siteId: site.id, selectorCounts: {}, foreachIterations: 1 },
    output,
    startedAt: new Date(),
    runStart: Date.now(),
  });
}

for (const type of ['page-turn-failed', 'WAIT_TIMEOUT', 'STEP_FAILED']) {
  test(`any step error (${type}) exits 13, publishes nothing and advances nothing`, () => withSite({}, async (site) => {
    fs.writeFileSync(site.file('output.csv'), 'good\n');
    const result = finishSynthetic(site, { errors: [{ path: '0', type, message: 'next page never came' }] });
    assert.strictEqual(result.exitCode, EXIT_CODE.ABORTED);
    assert.strictEqual(result.outputPath, null);
    assert.strictEqual(site.read('output.csv'), 'good\n');
    assert.match(fs.readFileSync(result.rejectedPath, 'utf8'), /new,1/);
    assert.ok(!site.exists('fingerprint.json'));
    assert.ok(!site.exists('pending-baseline.json'));
    assert.match(result.reasons.join(' '), new RegExp(type));
    assert.ok(!site.exists('.run.lock'));
  }));
}

test('a step error keeps the existing priority over the generic fallback', () => withSite({}, async (site) => {
  const result = finishSynthetic(site, {
    errors: [{ path: '0', type: 'WAIT_TIMEOUT', message: 'x' }, { path: '1', type: 'SELECTOR_UNRESOLVED', message: 'y' }],
  });
  assert.strictEqual(result.exitCode, EXIT_CODE.SELECTOR_UNRESOLVED);
}));

test('a failed run that is not suspect does not advance the baseline', () => withSite({}, async (site, run) => {
  site.setRows(goodRows(6));
  await run();
  const baseline = site.read('fingerprint.json');
  editFlow(site, (flow) => flow.steps.unshift({
    kind: 'repeat', times: 1, body: [{ kind: 'assert', scope: 'page', selectors: ['li'], check: { type: 'count', op: 'eq', count: 99 } }],
  }));
  site.setRows(goodRows(5));
  assert.strictEqual((await run()).exitCode, EXIT_CODE.ASSERT_FAILED);
  assert.strictEqual(site.read('fingerprint.json'), baseline);
}));

test('any later run, including a verify or a thrown one, clears the pending approval', () => withSite({}, async (site, run, check, ok) => {
  site.setRows(goodRows(10));
  await run();
  const suspect = async () => {
    site.setRows(goodRows(2));
    assert.strictEqual((await run()).exitCode, 15);
    assert.ok(site.exists('pending-baseline.json'));
  };
  await suspect();
  await check();
  await assert.rejects(ok(), /nothing to accept/i);
  await suspect();
  const startUrl = site.json('flow.json').startUrl;
  editFlow(site, (flow) => { flow.startUrl = 'file:///not/here.html'; });
  await assert.rejects(run());
  editFlow(site, (flow) => { flow.startUrl = startUrl; });
  await assert.rejects(ok(), /nothing to accept/i);
}));

test('a zero-item list outside a repeat is a coded data failure with a run record', () => withSite({}, async (site, run, check) => {
  site.setRows(goodRows(3));
  await run();
  const output = site.read('output.csv');
  const baseline = site.read('fingerprint.json');
  site.setRows([]);
  const result = await run();
  assert.strictEqual(result.exitCode, EXIT_CODE.DATA_SUSPECT);
  assert.match(result.reasons.join(' '), /matched no items|foreach items/i);
  assert.strictEqual(JSON.parse(fs.readFileSync(result.runRecordPath, 'utf8')).exitCode, 15);
  assert.strictEqual(site.read('output.csv'), output);
  assert.strictEqual(site.read('fingerprint.json'), baseline);
  assert.ok(!site.exists('pending-baseline.json'));

  const verified = await check();
  assert.strictEqual(verified.ok, false);
  assert.ok(verified.runRecordPath);
  assert.strictEqual(cliFor(site)('play', `--id=${site.id}`, '--headless=true').status, 15);
}));

test('a failed verify sets verified:false and a passing one restores it, without saving --times', () => withSite({}, async (site, run, check) => {
  inRepeat(site);
  site.setRows(noPrices(2));
  await check({ times: 3 });
  assert.strictEqual(site.json('flow.json').verified, false);
  assert.strictEqual(site.json('flow.json').steps[0].times, 1);
  site.setRows(goodRows(2));
  // Without the bare repeat block, which verify would flag for having no advance step.
  editFlow(site, (flow) => { flow.steps = flow.steps[0].body; });
  await check();
  assert.strictEqual(site.json('flow.json').verified, true);
  editFlow(site, (flow) => { flow.startUrl = 'file:///not/here.html'; });
  await assert.rejects(check());
  assert.strictEqual(site.json('flow.json').verified, false);
}));

test('re-recording a site clears its baseline and pending approval', () => withSite({}, async (site) => {
  site.setRows(goodRows(3));
  fs.writeFileSync(site.file('fingerprint.json'), '{"quality":{"rowCount":900}}');
  fs.writeFileSync(site.file('pending-baseline.json'), '{}');
  await record({
    siteId: site.id,
    url: site.json('flow.json').startUrl,
    sitesDir: site.sitesDir,
    headless: true,
    requiresHeaded: false,
    persist: false,
    drive: async (page) => {
      await page.locator('.name').first().click();
      await page.waitForTimeout(500);
    },
  });
  assert.ok(!site.exists('fingerprint.json'));
  assert.ok(!site.exists('pending-baseline.json'));
}));

// 3. append mode --------------------------------------------------------------------

test('append mode: accept merges the rejected run into history and output', () => withSite({
  flowExtra: { config: { timeouts: { resolveWaitMs: 300 }, output: { mode: 'append', dedupeKey: ['name'] } } },
}, async (site, run, check, ok) => {
  site.setRows(goodRows(10));
  await run();
  site.setRows([['Newcomer', '$1'], ['Item 1', '$99']]);
  assert.strictEqual((await run()).exitCode, 15);
  assert.doesNotMatch(site.read('output.csv'), /Newcomer/);

  const accepted = await ok();
  assert.strictEqual(accepted.mergedRows, 2);
  assert.strictEqual(accepted.outputPath, site.file('output.csv'));
  assert.match(site.read('output.csv'), /Newcomer/);
  assert.match(site.read('output.csv'), /\$99/);
  assert.strictEqual(site.read('output.records.jsonl').trim().split('\n').length, 12);
  assert.strictEqual((await run()).exitCode, 0);
}));

// 4. the baseline file --------------------------------------------------------------

test('a corrupt fingerprint.json fails the run loudly instead of counting as no baseline', () => withSite({}, async (site, run) => {
  site.setRows(goodRows(3));
  await run();
  const output = site.read('output.csv');
  for (const junk of ['{"selectorCounts":', 'null']) {
    fs.writeFileSync(site.file('fingerprint.json'), junk);
    const before = runRecords(site).length;
    await assert.rejects(run(), /fingerprint\.json/);
    assert.strictEqual(site.read('fingerprint.json'), junk);
    assert.strictEqual(site.read('output.csv'), output);
    assert.strictEqual(runRecords(site).length, before + 1);
  }
  assert.deepStrictEqual(filesMatching(site.siteDir, /\.(lock|partial|tmp)$/), []);
}));

// 5. --times smoke runs -------------------------------------------------------------

test('a --times run that differs from the baseline writes a side file, until accepted', () => withSite({}, async (site, run, check, ok) => {
  inRepeat(site);
  site.setRows(goodRows(10));
  await run();
  const output = site.read('output.csv');
  const baseline = site.read('fingerprint.json');
  site.setRows(goodRows(2));
  const result = await run({ times: 1 });
  assert.strictEqual(result.exitCode, 0);
  assert.strictEqual(result.outputPath, null);
  assert.strictEqual(result.sidePath, site.file('output.times-1.csv'));
  assert.match(site.read('output.times-1.csv'), /Item 2/);
  assert.strictEqual(site.read('output.csv'), output);
  assert.strictEqual(site.read('fingerprint.json'), baseline);

  const cli = cliFor(site)('play', `--id=${site.id}`, '--headless=true', '--times=1');
  assert.match(cli.stdout + cli.stderr, /--times=1.*output\.times-1\.csv/s);

  await ok();
  assert.strictEqual((await run({ times: 1 })).outputPath, site.file('output.csv'));
}));

// 6. optional fields ----------------------------------------------------------------

test('an optional field may be empty in play and verify; a required one names the option', () => withSite({}, async (site, run, check) => {
  site.setRows(noPrices(3));
  const required = await check();
  assert.strictEqual(required.ok, false);
  assert.match(required.reasons.join(' '), /"price".*"optional": true/s);

  editFlow(site, (flow) => { flow.steps[0].body[1].optional = true; });
  assert.strictEqual((await check()).ok, true);
  site.setRows(goodRows(3));
  await run();
  site.setRows(noPrices(3));
  assert.strictEqual((await run()).exitCode, 0);
}));

// 8. telling the person what happened -----------------------------------------------

test('rejected files are timestamped and never deleted by a later run', () => withSite({}, async (site, run) => {
  site.setRows(noPrices(3));
  const first = await run();
  assert.match(path.basename(first.rejectedPath), /^output\.rejected\.\d{4}-\d\d-\d\dT[\d-]+Z\.csv$/);
  await run();
  site.setRows([['', '']]);
  await run();
  site.setRows(goodRows(3));
  await run();
  assert.strictEqual(rejectedFiles(site).length, 2);
}));

test('a thrown run records the reason and where its rows went', () => withSite({
  flowExtra: {},
}, async (site, run) => {
  // Rows are collected first, then a top-level step throws.
  editFlow(site, (flow) => flow.steps.push({ kind: 'action', scope: 'page', selectors: ['#gone'], action: { name: 'click' } }));
  site.setRows(goodRows(3));
  // A failed step is reported like any other: a coded result, not a rejection.
  const result = await run();
  assert.strictEqual(result.exitCode, EXIT_CODE.SELECTOR_UNRESOLVED);
  assert.match(fs.readFileSync(result.rejectedPath, 'utf8'), /Item 3/);
  const written = JSON.parse(fs.readFileSync(result.runRecordPath, 'utf8'));
  assert.strictEqual(written.exitCode, EXIT_CODE.SELECTOR_UNRESOLVED);
  assert.match(JSON.stringify(written), /#gone/);
  assert.strictEqual(written.rejectedPath, result.rejectedPath);

  const cli = cliFor(site);
  const single = cli('play', `--id=${site.id}`, '--headless=true');
  const text = single.stdout + single.stderr;
  assert.strictEqual(single.status, EXIT_CODE.SELECTOR_UNRESOLVED, text);
  assert.ok(text.indexOf('#gone') >= 0 && text.indexOf('#gone') < text.indexOf('output.rejected.'), text);

  const batch = cli('run', '--all', '--headless=true');
  assert.match(batch.stdout + batch.stderr, /listing: exit=11.*output\.rejected\./s);
}));

test('a failure while publishing also leaves a run record, the rows and no locks', () => withSite({}, async (site, run) => {
  const outputPath = path.join(site.root, 'blocked.csv');
  fs.mkdirSync(outputPath); // a directory cannot be replaced by the finished file
  site.setRows(goodRows(2));
  const error = await run({ outputPath }).then(() => assert.fail('should throw'), (err) => err);
  assert.match(fs.readFileSync(error.rejectedPath, 'utf8'), /Item 2/);
  assert.strictEqual(JSON.parse(fs.readFileSync(error.runRecordPath, 'utf8')).exitCode, 1);
  assert.ok(!site.exists('.run.lock') && !fs.existsSync(`${outputPath}.lock`));
  assert.ok(!site.exists('fingerprint.json'));
}));

test('play, run --all and accept print the reason before the rejected path',() => withSite({}, async (site) => {
  const cli = cliFor(site);
  site.setRows(goodRows(8));
  cli('play', `--id=${site.id}`, '--headless=true');
  site.setRows(goodRows(2));
  for (const args of [['play', `--id=${site.id}`], ['run', '--all'], ['accept', `--id=${site.id}`]]) {
    if (args[0] === 'accept') cli('play', `--id=${site.id}`, '--headless=true');
    const result = cli(...args, '--headless=true');
    const text = result.stdout + result.stderr;
    const reason = text.indexOf('row count dropped');
    assert.ok(reason >= 0, text);
    assert.ok(text.lastIndexOf('output.rejected.') > reason, text);
  }
}));

test('--help lists every exit code and names the current overlay buttons', () => {
  const text = spawnSync('node', [CLI, '--help'], { encoding: 'utf8' }).stdout;
  for (const code of ['10', '11', '12', '13', '14', '15']) assert.match(text, new RegExp(`\\b${code}\\b`));
  assert.match(text, /Repeat pages/);
  assert.match(text, /For each item/);
  assert.doesNotMatch(text, /R\/F buttons/);
});

// 9. unusual output targets ---------------------------------------------------------

test('a symlinked output stays a symlink and its target is updated', () => withSite({}, async (site, run) => {
  const real = path.join(site.root, 'elsewhere', 'real.csv');
  fs.mkdirSync(path.dirname(real));
  fs.writeFileSync(real, 'old\n');
  fs.symlinkSync(real, site.file('output.csv'));
  site.setRows(goodRows(2));
  await run();
  assert.ok(fs.lstatSync(site.file('output.csv')).isSymbolicLink());
  assert.match(fs.readFileSync(real, 'utf8'), /Item 2/);
}));

test('--out /dev/stdout receives the rows, and only from a passing run', () => withSite({}, async (site) => {
  const go = () => cliFor(site)('play', `--id=${site.id}`, '--headless=true', '--out=/dev/stdout');
  site.setRows(goodRows(2));
  const good = go();
  assert.strictEqual(good.status, 0, good.stderr);
  assert.match(good.stdout, /name,price\r\nItem 1,\$10\.00\r\nItem 2,\$11\.00\r\n/);
  site.setRows(noPrices(2));
  const bad = go();
  assert.strictEqual(bad.status, 15, bad.stderr);
  assert.doesNotMatch(bad.stdout, /name,price/);
  assert.strictEqual(rejectedFiles(site).length, 1);
}));
