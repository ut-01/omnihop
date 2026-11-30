#!/usr/bin/env node
// cli.js - record | play | verify | emit | list
const fs = require('fs');
const path = require('path');
const { parseArgs } = require('util');
const { chromium } = require('playwright');

const { recordSite, sitePaths: recordSitePaths, countSteps } = require('./record');
const { verifyFlow } = require('./verify');
const { runFlow } = require('./interpret');
const { emitFlow } = require('./emit');
const { writeOutput, toCsv, toJson, readJsonl, appendJsonl, mergeAppendRecords } = require('./output');
const drift = require('./drift');
const { probeRequiresHeaded } = require('./headless-probe');
const { logInfo, logWarn, logError, setLogFormat, setLogSiteId, EVENT } = require('./log');
const { buildRunRecord, writeRunRecord, runsDir } = require('./run-record');
const { CHROMIUM_ARGS, EXIT_CODE } = require('./constants');
const { ensureDisplay } = require('./display');
const { loadConfig, resolveOutputPath, resolveOutputFormat, resolveSitesDir, defaults, CONFIG_FILENAME } = require('./config');
const { findSecretRefs } = require('./secrets');
const { validateFlow } = require('./flow-validate');
// index.js's play() - the same orchestration `play --id=<id>` runs (config resolution,
// Xvfb setup, drift capture, run-record writing) - reused as-is for each site `run --all`
// touches, rather than re-implemented here. See index.js's own header comment for why it
// is a deliberate, parallel copy of cli.js's *helpers* but never the other way around;
// this is the one place cli.js reaches back into index.js, and only for the finished
// per-site function, never for index.js's internal helpers.
const { play: playSite } = require('../index');

const REPO_ROOT = path.resolve(__dirname, '..');
const COMMANDS = ['record', 'play', 'verify', 'emit', 'list', 'init', 'run', 'config', 'tag', 'validate'];

function usage() {
  console.log(`omnihop - record a web flow once, replay it every day.

Usage: node src/cli.js <command> [options]

  record --id <id> --url <url>   Record a flow. Use the R/F buttons in the browser to
                                 mark loops, then close the window. The recording is
                                 replayed immediately to verify it.
  play   --id <id>               Replay from the configured sites directory. Exits
                                 non-zero with a distinct code: 10 drift BROKEN, 11 a
                                 selector could not resolve, 12 zero actions ran, 13
                                 aborted mid-run. See README's "Exit codes" section.
  verify --id <id>               Replay and report, without updating the fingerprint.
  emit   --id <id>               Write a readable .js view of the flow (debug only).
  validate --id <id>             Static structural check of flow.json's steps - no
                                 browser, no network. Fast sanity check after a hand edit.
  init                           Scaffold a omnihop.config.json in the current
                                 directory with all defaults and explanations. Use
                                 --force to overwrite one that already exists.
  config --id <id>               Print the fully-resolved effective config for <id> -
                                 defaults merged with omnihop.config.json, env vars,
                                 flow.json's own "config", and any CLI flags given here -
                                 plus which layers actually contributed a value. Useful
                                 for debugging "why isn't my config change taking effect".
  list                           List recorded sites: verified/UNVERIFIED, headed/headless,
                                 step count, tags, last-run status, and start URL, aligned
                                 into a table. --porcelain reverts to the original plain
                                 tab-separated line (no tags/last-run columns), for any
                                 script parsing this command's output.
  tag --id <id>                  Add/remove a name from flow.json's top-level "tags"
                                 array (used by run --all --tag). Use --add=<name> and/or
                                 --remove=<name>; both may be given in one call.
  run --all                      Batch-play every recorded site (or every site matching
                                 --tag). Reuses the exact same play() each site would get
                                 from play --id=<id> - one Xvfb/browser/drift/run-record
                                 cycle per site. One site's failure (a thrown error, not
                                 just a non-zero exit) never aborts the batch; the
                                 aggregate process exit is 0 only if every site succeeded.
                                 Prints a per-site summary line and a final "N/M site(s)
                                 succeeded" line.

Options:
  --headless[=true|false]        Default: false for record/verify; for play, true unless
                                 the flow was auto-detected (or --requires-headed) as
                                 needing headed mode.
  --requires-headed[=true|false] record/verify only. Skip the automatic "does this site
                                 block a plain HTTP request" probe and set flow.json's
                                 requiresHeaded directly.
  --clear-tracking               record only. Wipe cookies/storage from the profile dir
                                 before and after recording, so the session starts and
                                 ends logged-out. Off by default - the profile persists
                                 so cookie banners and logins survive between sessions.
  --times <n>                    Override every repeat block's iteration count. Capped by
                                 config.repeat.maxTimes (default 50) - raise it in
                                 omnihop.config.json if you really mean more.
  --out <path>                   play/verify only. Where to write extracted rows (CSV or
                                 JSON by extension). Default sites/<id>/output.csv.
                                 Written only if the flow tags at least one field.
  --sites-dir <path>             Where per-site recordings live. Default ./sites.
  --force                        init only. Overwrite an existing omnihop.config.json
                                 instead of refusing to run.
  --all                          run only. Required - batch-plays every recorded site
                                 (subject to --tag). Reserved so a future "run --id=<id>"
                                 has room without a breaking change.
  --concurrency <n>              run only. How many sites' play() run at once. Default 1
                                 (sequential) - see the note on --log=json below for why.
  --tag <name>                   run only. Only play sites whose flow.json has <name> in
                                 a top-level "tags" array, e.g. "tags": ["daily"]. Use the
                                 tag command to add it, or edit flow.json by hand. Omit
                                 --tag to run every recorded site.
  --add <name>                   tag only. Add <name> to flow.json's tags array.
  --remove <name>                tag only. Remove <name> from flow.json's tags array.
  --porcelain                    list only. Plain tab-separated output, no tags/last-run
                                 columns - the original format, for scripts.
  --display <auto|off|:N>        How to get a real X display for a headed browser on a
                                 Linux box with no DISPLAY (e.g. an unattended cloud
                                 runner). "auto" (default) starts a scoped Xvfb on a free
                                 display number; "off" disables that and lets the launch
                                 fail naturally if no DISPLAY exists; ":N" pins a display
                                 number. No-op when DISPLAY is already set or on non-Linux.
  --screen <WxHxD>                Xvfb screen spec when Xvfb is started. Default 1920x1080x24.
  --disable-dev-shm-usage        play/verify only. Disable /dev/shm usage (useful in
                                 containers with small /dev/shm). Opt-in flag.
  --disable-gpu                  play/verify only. Disable GPU acceleration. Opt-in flag.
  --no-sandbox                   play/verify only. Disable Chromium sandbox (required
                                 when running as root in containers, but is an attack
                                 surface otherwise). Opt-in flag.
  --log <text|json>              Log output format. "text" (default) is today's
                                 human-readable "[iso] message" line. "json" is one JSON
                                 object per line (NDJSON) - level/ts/siteId/event/path/
                                 message - for a machine consumer. play/verify also write
                                 a per-run sites/<id>/runs/<iso>.json report regardless
                                 of this flag. NOTE: with run --all --concurrency > 1,
                                 log lines emitted from deep inside one site's play() run
                                 (interpret.js/drift.js step-level lines) do not carry an
                                 explicit siteId and fall back to whichever site's play()
                                 most recently called setLogSiteId() - with several sites
                                 genuinely running at once those lines can show the wrong
                                 siteId. This command's own per-site summary line and
                                 every sites/<id>/runs/<iso>.json report ARE correctly
                                 attributed regardless of concurrency (both carry siteId
                                 explicitly, never through that global). Use
                                 --concurrency=1 (the default) if exact per-line siteId
                                 attribution in a --log=json stream matters more than
                                 wall-clock time.
`);
}

function loadFlow(siteId, sitesDir) {
  const { flow: flowPath } = sitePaths(siteId, sitesDir);
  if (!fs.existsSync(flowPath)) {
    throw new Error(`No flow for "${siteId}" (expected ${path.relative(process.cwd(), flowPath)}). Record it first.`);
  }
  const flow = JSON.parse(fs.readFileSync(flowPath, 'utf8'));
  if (!flow.steps?.length) throw new Error(`${path.relative(process.cwd(), flowPath)} has no steps.`);
  return flow;
}

// Fails fast, before any browser/display work, when a flow references a
// {{env:NAME}} secret placeholder (see secrets.js) whose env var isn't set. Without
// this, a misconfigured cron job's env would only surface as a step failure deep
// inside a headed/Xvfb run - this turns it into a one-line error in under a second.
function assertSecretsPresent(flow) {
  const missing = findSecretRefs(flow.steps).filter((name) => process.env[name] === undefined);
  if (missing.length) {
    throw new Error(`missing environment variable(s) required by this flow's {{env:...}} placeholders: ${missing.join(', ')}`);
  }
}

// Applied recursively so a one-off `--times 2` smoke run does not need flow.json edited.
// This stays cli.js's own post-load step rather than something config.js does: rewriting
// every repeat block's `times` is a stronger statement than "the default for blocks that
// name none" (config's repeat.defaultTimes), and doing it here keeps that distinction
// visible instead of hiding a mutation inside the config loader.
function overrideTimes(steps, times) {
  for (const step of steps || []) {
    if (step.kind === 'repeat') step.times = times;
    if (step.body) overrideTimes(step.body, times);
  }
}

// The subset of a resolved config that interpret.js's runFlow (and, via it, verifyFlow)
// actually consumes. Pulled out once so record/verify/play ask for it the same way.
function runFlowOptionsFrom(config) {
  return {
    resolveWaitMs: config.timeouts.resolveWaitMs,
    settleTimeoutMs: config.timeouts.settleMs,
    quietMs: config.timeouts.quietMs,
    minDelayMs: config.delays.minMs,
    maxDelayMs: config.delays.maxMs,
    repeatDefaultTimes: config.repeat.defaultTimes,
    repeatMaxTimes: config.repeat.maxTimes,
    // browser.args is EXTRA args appended to constants.js's CHROMIUM_ARGS (see
    // config.js) - this already carries whatever --disable-dev-shm-usage/--disable-gpu/
    // --no-sandbox mapped to via configFromCliArgs, so cli.js has no need to rebuild
    // that list by hand a second time.
    chromiumArgs: config.browser.args,
  };
}

// Where the default (non-append) output mode should stream rows to AS THE RUN
// HAPPENS, rather than buffering every row and writing once at the end - see
// interpret.js's chunkWriter. Append mode is deliberately left out: its dedupe merge
// (writeConfiguredOutput, below) needs the complete picture of this run's records
// alongside the prior JSONL history, so it keeps writing in one shot at the end.
function streamingOutputOptionsFrom(config, siteId) {
  if (config.output.mode === 'append') return {};
  const outputPath = resolveOutputPath(config, siteId);
  return { outputPath, outputFormat: resolveOutputFormat(config, outputPath) };
}

// Build site paths (flow.json, actions, failures dir) for a given sites directory.
// This wraps record.js's sitePaths but uses a resolved sitesDir from config instead of
// the hardcoded REPO_ROOT/sites.
function sitePaths(siteId, sitesDir) {
  const dir = path.join(sitesDir, siteId);
  return {
    dir,
    flow: path.join(dir, 'flow.json'),
    actions: path.join(dir, 'last-recording.actions.json'),
    failures: path.join(dir, 'failures'),
  };
}

// output.path/format come from config (defaults reproduce today's sites/<id>/output.csv,
// extension-sniffed). writeOutput() only looks at the path's extension, so an explicit
// output.format override (rather than 'auto') is applied by writing directly instead.
//
// No `baseDir` override here - deliberately, matching resolveSitesDir's own call below,
// which also passes none. Without this, a relative output.path always resolved against
// REPO_ROOT (this package's own install directory) instead of config.__meta.rootDir (the
// directory a discovered omnihop.config.json lives in, or cwd) - the same bug
// resolveSitesDir was already immune to. A --sites-dir pointed outside the repo, or this
// package used as a library from another project, silently wrote output.csv under
// REPO_ROOT/sites/<id>/ while flow.json/fingerprint.json/failures/ all correctly landed
// under the resolved sitesDir - splitting one run's artifacts across two unrelated
// directory trees. In the common case (no config file, invoked from the repo root),
// process.cwd() === REPO_ROOT, so this produces byte-identical paths to before.
// `siteDir` (sitePaths(...).dir) is where output.mode: 'append' keeps its durable
// source of truth, sites/<id>/output.records.jsonl - deliberately NOT wherever
// output.path/`--out` points, since that can be redirected anywhere while the JSONL
// history must stay a stable per-site artifact (same directory as flow.json,
// fingerprint.json, history.jsonl).
// `streamed` is true once the caller already passed streamingOutputOptionsFrom()'s
// outputPath/outputFormat into runFlow/verifyFlow - in that case interpret.js's
// chunkWriter already wrote the file progressively during the run, and re-building
// it here from the fully-buffered `records` would just redo that work (harmlessly -
// the content would be identical - but it's exactly the "hold everything, write
// once" pattern this was meant to avoid). Append mode is never streamed: its dedupe
// merge needs `records` (this run's rows) alongside the prior JSONL history anyway.
function writeConfiguredOutput(config, siteId, records, siteDir, streamed = false) {
  const outPath = resolveOutputPath(config, siteId);
  const format = resolveOutputFormat(config, outPath);

  if (config.output.mode === 'append') {
    // Append mode still writes nothing on a run that produced zero rows AND has no
    // prior history - matching overwrite mode's "an untagged flow writes no file"
    // rule - but once a JSONL history exists, output.path must keep reflecting it
    // even on a run with no new rows.
    const jsonlPath = path.join(siteDir, 'output.records.jsonl');
    const existing = readJsonl(jsonlPath);
    if ((!records || !records.length) && !existing.length) return null;
    appendJsonl(jsonlPath, records || []);
    const merged = mergeAppendRecords(existing, records || [], config.output.dedupeKey);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, format === 'json' ? toJson(merged) : toCsv(merged));
    return outPath;
  }

  if (!records || !records.length) return null;
  if (!streamed) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, format === 'json' ? toJson(records) : toCsv(records));
  }
  return outPath;
}

// A headed launch needs a real X display. On a normal desktop DISPLAY is already set
// and ensureDisplay() is a no-op; on an unattended headless Linux box (the actual point
// of `play` on a `requiresHeaded` site) it stands up a scoped Xvfb here. Skipped
// entirely when going headless - no display is needed, and ensureDisplay() would only
// do pointless work (or worse, throw over a missing Xvfb binary nobody needed).
async function withPage(headless, fn, displayArgs = {}, extraArgs = []) {
  const displayHandle = headless ? { dispose: () => {} } : await ensureDisplay({ mode: displayArgs.display, screen: displayArgs.screen });
  try {
    const allArgs = [...CHROMIUM_ARGS, ...extraArgs];
    const browser = await chromium.launch({ headless, args: allArgs });
    try {
      const context = await browser.newContext();
      return await fn(await context.newPage());
    } finally {
      await browser.close().catch(() => {});
    }
  } finally {
    // Same finally-tier as the browser close above, not a separate afterthought: an
    // orphaned Xvfb process is exactly the leak this module exists to prevent, and it
    // must be reaped on every exit path, including one where chromium.launch() itself
    // threw.
    displayHandle.dispose();
  }
}

// Sets flow.requiresHeaded, either from an explicit --requires-headed override or from the
// "curl equivalent" probe (see headless-probe.js). Shared by record and verify - both
// re-check on every run rather than diagnosing once and trusting it forever, since a site's
// bot-protection posture can change over time just as its selectors can.
async function resolveRequiresHeaded(flow, args, config) {
  if (args.requiresHeaded !== undefined) {
    flow.requiresHeaded = args.requiresHeaded;
    logInfo(`requiresHeaded set explicitly via --requires-headed=${args.requiresHeaded}`, { event: EVENT.REQUIRES_HEADED_RESOLVED });
    return;
  }
  const probe = await probeRequiresHeaded(flow.startUrl, { timeoutMs: config?.timeouts?.probeMs });
  flow.requiresHeaded = probe.requiresHeaded;
  logInfo(`headless capability: ${probe.reason} -> requiresHeaded=${probe.requiresHeaded}`, { event: EVENT.REQUIRES_HEADED_RESOLVED });
}

async function cmdRecord(args) {
  if (!args.id || !args.url) throw new Error('record needs --id <id> and --url <url>');

  // No flow exists yet, so this is defaults -> file -> env -> CLI; the flow.config layer
  // simply has nothing to contribute for a fresh recording.
  const config = loadConfig({ cwd: process.cwd(), cliOverrides: { sitesDir: args.sitesDir }, cliArgs: args });
  setLogFormat(config.log.format);
  const resolvedSitesDir = resolveSitesDir(config);

  // Recording is always headed - it needs a real Chromium window for the R/F buttons to
  // be clicked in - and the self-verify replay just below defaults headed too, so this
  // covers the whole command with one Xvfb instance rather than starting/stopping it
  // twice. On a normal desktop DISPLAY is already set and this is a no-op.
  const displayHandle = await ensureDisplay({ mode: config.display.mode, screen: config.display.screen });
  try {
    const { flow, paths } = await recordSite({
      siteId: args.id,
      url: args.url,
      clearTracking: config.profile.clearTracking,
      persist: config.profile.persist,
      dir: config.profile.dir,
      display: config.display.mode,
      screen: config.display.screen,
      chromiumArgs: config.browser.args,
      sitesDir: resolvedSitesDir,
    });
    if (!flow.steps.length) process.exitCode = 1;
    if (!flow.steps.length) return;

    await resolveRequiresHeaded(flow, args, config);

    logInfo('');
    logInfo('Replaying the recording now to check it actually works...');
    const { ok } = await verifyFlow(flow, {
      headless: args.headless ?? false,
      artifactsDir: paths.failures,
      ...runFlowOptionsFrom(config),
    });

    // `verified` is recorded in the file so `play` can warn when a flow was never proven
    // to work - a scheduled job silently running an unverified flow is how the previous
    // versions produced empty output for days without anyone noticing.
    flow.verified = ok;
    fs.writeFileSync(paths.flow, JSON.stringify(flow, null, 2));

    const emitted = path.join(paths.dir, 'flow.js');
    fs.writeFileSync(emitted, emitFlow(flow));
    logInfo(`Readable view written to ${path.relative(process.cwd(), emitted)} (debug only - flow.json is what runs).`);

    if (!ok) process.exitCode = 1;
  } finally {
    displayHandle.dispose();
  }
}

async function cmdVerify(args) {
  const startedAt = new Date();
  const runStart = Date.now();
  const config = loadConfig({ cwd: process.cwd(), cliOverrides: { sitesDir: args.sitesDir, log: { format: args.log } } });
  setLogFormat(config.log.format);
  const resolvedSitesDir = resolveSitesDir(config);
  const flow = loadFlow(args.id, resolvedSitesDir);
  assertSecretsPresent(flow);

  // Loaded AFTER the flow so flow.json's own `config` key (per-site tuning a human wrote
  // down by hand) takes part as the flow.config layer, one step under CLI flags.
  const configWithCliArgs = loadConfig({ cwd: process.cwd(), flow, cliOverrides: { sitesDir: args.sitesDir }, cliArgs: args });
  setLogFormat(configWithCliArgs.log.format);

  // Resolved and persisted BEFORE any `--times` override below - that override is a
  // one-off smoke-run convenience and must never leak into the saved flow.json.
  await resolveRequiresHeaded(flow, args, configWithCliArgs);
  fs.writeFileSync(sitePaths(args.id, resolvedSitesDir).flow, JSON.stringify(flow, null, 2));

  if (args.times !== undefined) overrideTimes(flow.steps, args.times);

  // verify defaults headed too ("replay headed + per-step report"), so it needs the
  // same Xvfb treatment as record on a headless Linux box. Skipped when explicitly run
  // headless.
  const verifyHeadless = args.headless ?? false;
  const displayHandle = verifyHeadless
    ? { dispose: () => {} }
    : await ensureDisplay({ mode: configWithCliArgs.display.mode, screen: configWithCliArgs.display.screen });
  try {
    const { ok, stats } = await verifyFlow(flow, {
      headless: verifyHeadless,
      artifactsDir: sitePaths(args.id, resolvedSitesDir).failures,
      ...runFlowOptionsFrom(configWithCliArgs),
      ...streamingOutputOptionsFrom(configWithCliArgs, args.id),
    });

    const written = writeConfiguredOutput(configWithCliArgs, args.id, stats.records, sitePaths(args.id, resolvedSitesDir).dir, true);
    if (written) logInfo(`wrote ${stats.records.length} row(s) to ${path.relative(process.cwd(), written)}`, { event: EVENT.OUTPUT_WRITTEN, path: written });
    if (stats.emptyRecordsSkipped) logInfo(`skipped ${stats.emptyRecordsSkipped} fully-empty row(s) (rows with at least one field are kept)`);

    if (!ok) process.exitCode = 1;

    writeRunRecord(sitePaths(args.id, resolvedSitesDir).dir, buildRunRecord({
      command: 'verify',
      siteId: args.id,
      startedAt,
      durationMs: Date.now() - runStart,
      exitCode: process.exitCode || 0,
      stats,
      outputPath: written,
    }));
  } finally {
    displayHandle.dispose();
  }
}

async function cmdPlay(args) {
  const startedAt = new Date();
  const runStart = Date.now();
  const config = loadConfig({ cwd: process.cwd(), cliOverrides: { sitesDir: args.sitesDir, log: { format: args.log } } });
  setLogFormat(config.log.format);
  const resolvedSitesDir = resolveSitesDir(config);
  const flow = loadFlow(args.id, resolvedSitesDir);
  assertSecretsPresent(flow);
  const configWithCliArgs = loadConfig({ cwd: process.cwd(), flow, cliOverrides: { sitesDir: args.sitesDir }, cliArgs: args });
  setLogFormat(configWithCliArgs.log.format);

  if (args.times !== undefined) overrideTimes(flow.steps, args.times);
  if (!flow.verified) logWarn('this flow has never passed verification; run `verify --id ' + args.id + '` before trusting it');

  const paths = sitePaths(args.id, resolvedSitesDir);

  // `--headless` on the CLI still wins when passed explicitly; otherwise default to
  // headless UNLESS this site was auto-detected (or --requires-headed'd, at record/verify
  // time) as needing headed mode - see headless-probe.js.
  const { stats, fingerprint } = await withPage(args.headless ?? !flow.requiresHeaded, async (page) => {
    const runStats = await runFlow(flow, {
      page,
      artifactsDir: paths.failures,
      ...runFlowOptionsFrom(configWithCliArgs),
      ...streamingOutputOptionsFrom(configWithCliArgs, args.id),
    });
    // Captured while the browser is still open and sitting on the final page.
    return { stats: runStats, fingerprint: await drift.captureFingerprint(page, flow, runStats) };
  }, { display: configWithCliArgs.display.mode, screen: configWithCliArgs.display.screen }, configWithCliArgs.browser.args);

  logInfo(`done: ${stats.actions} action(s), ${stats.repeatIterations} repeat iteration(s), ${stats.foreachIterations} item(s)`, { event: EVENT.PLAY_COMPLETED });
  for (const f of stats.fallbacks) logWarn(`${f.path} ${f.message}`, { event: EVENT.STEP_FALLBACK, path: f.path });
  for (const w of stats.warnings) logWarn(`${w.path} ${w.type}: ${w.message}`, { event: EVENT.STEP_WARNING, path: w.path });
  for (const e of stats.errors) logError(`${e.path} ${e.type}: ${e.message}`, { event: EVENT.STEP_FAILED, path: e.path });

  const written = writeConfiguredOutput(configWithCliArgs, args.id, stats.records, paths.dir, true);
  if (written) logInfo(`wrote ${stats.records.length} row(s) to ${path.relative(process.cwd(), written)}`, { event: EVENT.OUTPUT_WRITTEN, path: written });
  if (stats.emptyRecordsSkipped) logInfo(`skipped ${stats.emptyRecordsSkipped} fully-empty row(s) (rows with at least one field are kept)`);

  const previous = drift.loadPreviousFingerprint(args.id, resolvedSitesDir);
  const { status, issues } = drift.classifyDrift(previous, fingerprint);

  if (status === 'OK') {
    logInfo(`drift check: OK ${JSON.stringify(fingerprint.selectorCounts)}`, { event: EVENT.DRIFT_OK });
  } else {
    const log = status === 'BROKEN' ? logError : logWarn;
    log(`drift check: ${status}`, { event: EVENT.DRIFT_DETECTED });
    for (const issue of issues) log(`  [${issue.severity}] ${issue.reason}`, { event: EVENT.DRIFT_DETECTED });
  }

  if (!drift.saveFingerprint(args.id, fingerprint, status, resolvedSitesDir)) {
    logWarn('keeping the previous fingerprint as the baseline so this stays BROKEN until it is fixed');
  }

  // A selector that resolved to nothing means the site changed - structural, and always
  // worth a non-zero exit even on the very first run, when there is no baseline to
  // compare against. Other step failures may be transient and do not fail the run on
  // their own.
  const structural = stats.errors.filter((e) => e.type === 'SELECTOR_UNRESOLVED').length;
  if (structural) logError(`${structural} step(s) could not resolve any selector candidate`);

  // An assert step failing means the page rendered and its own selectors resolved fine,
  // but the data/state didn't match what the flow expects - distinct from `structural`
  // above (an action's target vanished) and from drift (a watched selector's shape
  // changed).
  const assertFailures = stats.errors.filter((e) => e.type === 'ASSERT_FAILED').length;
  if (assertFailures) logError(`${assertFailures} assertion(s) failed`);

  // Distinct, documented exit codes (Phase 6.3, src/constants.js#EXIT_CODE) so an
  // unattended caller can branch on WHY a run failed without parsing stdout. Checked in
  // the same priority order CLAUDE.md's contract lists them in - the first match wins.
  if (status === 'BROKEN') process.exitCode = EXIT_CODE.DRIFT_BROKEN;
  else if (structural > 0) process.exitCode = EXIT_CODE.SELECTOR_UNRESOLVED;
  else if (assertFailures > 0) process.exitCode = EXIT_CODE.ASSERT_FAILED;
  else if (stats.aborted) process.exitCode = EXIT_CODE.ABORTED;
  else if (stats.actions === 0) process.exitCode = EXIT_CODE.ZERO_ACTIONS;

  // Mandatory per Phase 6.1: one sites/<id>/runs/<iso>.json per `play` run, so a cloud
  // agent can read what happened without scraping stdout. Never allowed to become a new
  // failure mode itself - writeRunRecord() degrades to a warning on its own.
  writeRunRecord(paths.dir, buildRunRecord({
    command: 'play',
    siteId: args.id,
    startedAt,
    durationMs: Date.now() - runStart,
    exitCode: process.exitCode || 0,
    stats,
    driftStatus: status,
    driftIssues: issues,
    outputPath: written,
  }));
}

function cmdEmit(args) {
  const config = loadConfig({ cwd: process.cwd(), cliOverrides: { sitesDir: args.sitesDir, log: { format: args.log } } });
  setLogFormat(config.log.format);
  const resolvedSitesDir = resolveSitesDir(config);
  const flow = loadFlow(args.id, resolvedSitesDir);
  const out = path.join(sitePaths(args.id, resolvedSitesDir).dir, 'flow.js');
  fs.writeFileSync(out, emitFlow(flow));
  logInfo(`wrote ${path.relative(process.cwd(), out)} (debug only - flow.json is what runs)`);
}

// Reads the most recently written sites/<id>/runs/<iso>.json (run-record.js's filenames
// are the sanitized ISO start timestamp, so a plain string sort is also chronological) and
// summarizes it as one short status word, for `list`'s "last run" column. Returns 'never
// run' rather than throwing when a site hasn't been played/verified yet, or when its
// runs/ directory is unreadable for any reason - this is informational, not load-bearing.
function lastRunSummary(siteDir) {
  const dir = runsDir(siteDir);
  let files;
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return 'never run';
  }
  if (!files.length) return 'never run';
  try {
    const record = JSON.parse(fs.readFileSync(path.join(dir, files[files.length - 1]), 'utf8'));
    const when = record.startedAt ? record.startedAt.slice(0, 19).replace('T', ' ') : '?';
    const outcome = record.drift?.status || (record.exitCode === 0 ? 'ok' : `exit ${record.exitCode}`);
    return `${outcome} @ ${when}`;
  } catch {
    return 'unreadable run record';
  }
}

// Pads every row's columns to the widest value in that column, for aligned table-style
// output. `rows` is an array of same-length string arrays.
function padColumns(rows) {
  if (!rows.length) return rows;
  const widths = rows[0].map((_, col) => Math.max(...rows.map((row) => row[col].length)));
  return rows.map((row) => row.map((cell, col) => cell.padEnd(widths[col])).join('  '));
}

function cmdList(args) {
  const config = loadConfig({ cwd: process.cwd(), cliOverrides: { sitesDir: args.sitesDir, log: { format: args.log } } });
  setLogFormat(config.log.format);
  const sitesDir = resolveSitesDir(config);
  if (!fs.existsSync(sitesDir)) return logInfo('no sites recorded yet');
  const entries = fs.readdirSync(sitesDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== '_template')
    .filter((e) => fs.existsSync(path.join(sitesDir, e.name, 'flow.json')));

  if (!entries.length) return logInfo('no sites recorded yet');

  // --porcelain reproduces the plain tab-separated format this command always had,
  // byte-for-byte, for any script parsing `list`'s output today - the richer aligned
  // table below is additive, not a breaking change to that contract.
  if (args.porcelain) {
    for (const entry of entries) {
      try {
        const flow = JSON.parse(fs.readFileSync(path.join(sitesDir, entry.name, 'flow.json'), 'utf8'));
        const headedness = flow.requiresHeaded ? 'headed' : 'headless';
        console.log(`${entry.name}\t${flow.verified ? 'verified' : 'UNVERIFIED'}\t${headedness}\t${countSteps(flow.steps)} steps\t${flow.startUrl}`);
      } catch (err) {
        console.log(`${entry.name}\t(unreadable flow.json: ${err.message})`);
      }
    }
    return;
  }

  const rows = entries.map((entry) => {
    const siteDir = path.join(sitesDir, entry.name);
    try {
      const flow = JSON.parse(fs.readFileSync(path.join(siteDir, 'flow.json'), 'utf8'));
      const headedness = flow.requiresHeaded ? 'headed' : 'headless';
      const tags = Array.isArray(flow.tags) && flow.tags.length ? flow.tags.join(',') : '-';
      return [
        entry.name,
        flow.verified ? 'verified' : 'UNVERIFIED',
        headedness,
        `${countSteps(flow.steps)} steps`,
        tags,
        lastRunSummary(siteDir),
        flow.startUrl,
      ];
    } catch (err) {
      return [entry.name, `(unreadable flow.json: ${err.message})`, '', '', '', '', ''];
    }
  });

  const header = ['ID', 'STATUS', 'MODE', 'STEPS', 'TAGS', 'LAST RUN', 'START URL'];
  for (const line of padColumns([header, ...rows])) console.log(line);
}

// Same directory scan cmdList uses (deliberately re-walked rather than calling index.js's
// list() a second time): a --tag filter needs each site's full flow.json anyway (the
// `tags` array isn't part of list()'s summary), so this reads flow.json once per site and
// gets both the id list and the tag check out of that one read, instead of one pass via
// list() for ids and a second pass here for tags.
//
// A site whose flow.json fails to parse is INCLUDED when no --tag was given (run --all
// with no filter means "attempt every recorded site", corrupt flow.json and all - that
// failure is exactly what runOneSite()'s try/catch below exists to catch and report
// without aborting the batch) and EXCLUDED when a --tag filter is active, since a file
// that can't even be parsed obviously can't be shown to contain the requested tag.
function enumerateSitesForRun(sitesDir, tag) {
  if (!fs.existsSync(sitesDir)) return [];
  const entries = fs.readdirSync(sitesDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== '_template')
    .filter((e) => fs.existsSync(path.join(sitesDir, e.name, 'flow.json')));

  const ids = [];
  for (const entry of entries) {
    if (!tag) {
      ids.push(entry.name);
      continue;
    }
    try {
      const flow = JSON.parse(fs.readFileSync(path.join(sitesDir, entry.name, 'flow.json'), 'utf8'));
      if (Array.isArray(flow.tags) && flow.tags.includes(tag)) ids.push(entry.name);
    } catch {
      // Unreadable flow.json can't be shown to carry the requested tag - skip it silently
      // here; an untagged run (no --tag) would still have included it and hit the same
      // parse error inside play() itself, where it's reported per-site instead.
    }
  }
  return ids;
}

// Maps `run --all`'s own args onto the same options shape index.js's play() (via
// configOverridesFrom, see index.js's header) already accepts for a single `play --id=x`
// - deliberately narrow: only the flags run --all itself exposes (sitesDir, headless,
// times, display, screen, log, and the three opt-in Chromium args) flow through to each
// site. browserArgs is built the same way config.js's configFromCliArgs() builds it for
// a single play - `undefined` (not `[]`) when no disable flag was passed, so an empty
// array here never OUTRANKS a site's own browser.args set via omnihop.config.json or
// flow.config (config.js's CLI layer wins over both, and an array REPLACES rather than
// merges - see config.js's mergeLayer comment).
//
// `--out` is deliberately NOT forwarded here, unlike every other flag: it is one literal
// path, and `--out`'s own --help text already says "play/verify only" - forwarding it as
// every site's CLI-layer (highest-precedence) output.path would make every site in the
// batch collapse onto that same one file, each site's write silently clobbering the
// last. Each site keeps its own resolved output.path (its per-site default, or whatever
// its own omnihop.config.json/flow.config set) instead.
function playOptionsForRunAll(siteId, args) {
  const browserArgs = [];
  if (args.disableDevShmUsage) browserArgs.push('--disable-dev-shm-usage');
  if (args.disableGpu) browserArgs.push('--disable-gpu');
  if (args.noSandbox) browserArgs.push('--no-sandbox');

  return {
    siteId,
    sitesDir: args.sitesDir,
    headless: args.headless,
    times: args.times,
    display: args.display,
    screen: args.screen,
    browserArgs: browserArgs.length ? browserArgs : undefined,
    logFormat: args.log,
  };
}

// A hand-rolled concurrency-limited pool, not a library: N "runner" loops share one
// cursor into `items` and each pulls the next index as soon as it's free, so slot N+1
// starts the instant slot N's site finishes rather than waiting for a whole batch of N to
// land together (a naive chunked-batches-of-N approach would let one slow site hold up
// results that are otherwise ready). Order of `results` matches `items`, not completion
// order, so the printed summary reads top-to-bottom the same way regardless of timing.
async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function runner() {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  }
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, runner);
  await Promise.all(runners);
  return results;
}

// One entry's brief, human-readable failure reason for the per-site summary line - not
// the full stats/drift detail (that already lives in sites/<id>/runs/<iso>.json and in
// the per-step log lines play() itself emits), just enough to see WHY at a glance.
function describeExitCode(exitCode) {
  switch (exitCode) {
    case EXIT_CODE.DRIFT_BROKEN: return 'drift BROKEN';
    case EXIT_CODE.SELECTOR_UNRESOLVED: return 'selector unresolved';
    case EXIT_CODE.ASSERT_FAILED: return 'assertion failed';
    case EXIT_CODE.ABORTED: return 'aborted mid-run';
    case EXIT_CODE.ZERO_ACTIONS: return 'zero actions ran';
    default: return exitCode === EXIT_CODE.OK ? null : `exit code ${exitCode}`;
  }
}

// Runs one site's play() and never lets it throw past this point - "one site's failure
// never aborts the batch" (PLAN.md) means a genuine exception (corrupt flow.json, Xvfb
// failing to start for just this one site, an id that turns out not to exist) has to be
// caught HERE, not just a non-zero exitCode in play()'s normal return. Both paths reduce
// to the same { siteId, exitCode, ok, error } shape so the summary/aggregation logic
// below doesn't need to know which one happened.
async function runOneSiteForBatch(siteId, args) {
  try {
    const result = await playSite(playOptionsForRunAll(siteId, args));
    return { siteId, exitCode: result.exitCode, ok: result.ok, error: null };
  } catch (err) {
    return { siteId, exitCode: 1, ok: false, error: err.message };
  }
}

// run --all [--concurrency=N] [--tag=<tag>] - Phase 6.2. Batch-plays every recorded site
// (or every site whose flow.json lists --tag) by calling index.js's play() once per site -
// the exact same function `play --id=<id>` uses, config resolution/Xvfb/drift/run-record
// writing included - never re-implemented here. See runOneSiteForBatch's comment for why
// a thrown exception is caught per-site rather than allowed to end the batch, and the
// module-level EVENT/--log help text above for the one known concurrency caveat
// (per-line siteId attribution inside play()'s own step-level log lines, not anything
// that affects run-record.json or this command's own summary).
async function cmdRun(args) {
  if (!args.all) {
    throw new Error('run needs --all (the only mode Phase 6.2 implements) - usage: run --all [--concurrency=N] [--tag=<tag>]');
  }

  const config = loadConfig({ cwd: process.cwd(), cliOverrides: { sitesDir: args.sitesDir, log: { format: args.log } } });
  setLogFormat(config.log.format);
  const resolvedSitesDir = resolveSitesDir(config);

  const siteIds = enumerateSitesForRun(resolvedSitesDir, args.tag);
  const concurrency = Math.max(1, Number.isFinite(args.concurrency) ? args.concurrency : 1);

  if (!siteIds.length) {
    logWarn(
      args.tag
        ? `no recorded sites tagged "${args.tag}" under ${resolvedSitesDir}`
        : `no recorded sites under ${resolvedSitesDir}`
    );
    // Nothing matched is not the same as something failing - there is nothing to fail.
    // (Compare cmdList, which also treats an empty sites dir as informational, not an error.)
    process.exitCode = 0;
    return;
  }

  logInfo(
    `run --all: ${siteIds.length} site(s)${args.tag ? ` tagged "${args.tag}"` : ''}, concurrency=${concurrency}`,
    { event: EVENT.RUN_BATCH_STARTED }
  );

  // Concurrency > 1 means several play() calls are genuinely in flight at once, not just
  // queued - see the --log help text above for exactly what that does and doesn't affect.
  // Said once per batch, not per site, and only when it's actually relevant.
  if (concurrency > 1) {
    logWarn(
      `--concurrency=${concurrency}: step-level log lines from inside each site's play() run `
      + `(interpret.js/drift.js) do not carry an explicit siteId and can show the wrong one while `
      + `sites run in parallel - see 'node src/cli.js --help' for details. This command's own `
      + `per-site summary line and every sites/<id>/runs/<iso>.json report are unaffected.`
    );
  }

  const results = await runWithConcurrency(siteIds, concurrency, (siteId) => runOneSiteForBatch(siteId, args));

  let succeeded = 0;
  for (const r of results) {
    if (r.exitCode === 0) succeeded++;
    const reason = r.error || describeExitCode(r.exitCode);
    const line = `${r.siteId}: exit=${r.exitCode}${reason ? ` (${reason})` : ''}`;
    const meta = { event: EVENT.RUN_SITE_COMPLETED, siteId: r.siteId, exitCode: r.exitCode };
    if (r.exitCode === 0) logInfo(line, meta);
    else logError(line, meta);
  }

  logInfo(`run --all: ${succeeded}/${results.length} site(s) succeeded`, { event: EVENT.RUN_BATCH_COMPLETED });

  process.exitCode = succeeded === results.length ? 0 : 1;
}

// config --id=<id> - prints the fully-resolved config exactly as play/verify would build
// it (same loadConfig() layering: defaults -> file -> env -> flow.config -> CLI), plus
// which layers actually contributed a value, for debugging "why isn't my config change
// taking effect" without tracing loadConfig() by hand. Doesn't require a flow.json to
// exist yet - a site not recorded yet just has no flow.config layer to merge.
function cmdConfig(args) {
  const config = loadConfig({ cwd: process.cwd(), cliOverrides: { sitesDir: args.sitesDir, log: { format: args.log } } });
  const resolvedSitesDir = resolveSitesDir(config);
  const flowPath = sitePaths(args.id, resolvedSitesDir).flow;

  let flow;
  if (fs.existsSync(flowPath)) {
    flow = JSON.parse(fs.readFileSync(flowPath, 'utf8'));
  } else {
    logWarn(`no flow.json for "${args.id}" yet at ${flowPath} - printing config without its flow.config layer`);
  }

  const resolved = loadConfig({ cwd: process.cwd(), flow, cliOverrides: { sitesDir: args.sitesDir }, cliArgs: args });
  console.log(JSON.stringify(resolved, null, 2));
  console.log(`\n# resolved from layers: ${resolved.__meta.layers.join(' -> ')}`);
  console.log(`# config file: ${resolved.__meta.configPath || '(none found)'}`);
  console.log(`# sitesDir resolves to: ${resolvedSitesDir}`);
  if (resolved.__meta.warnings.length) {
    console.log('# warnings:');
    for (const w of resolved.__meta.warnings) console.log(`#   ${w}`);
  }
}

// tag --id=<id> --add=<name> / --remove=<name> - the first code to ever write flow.json's
// top-level "tags" array (see enumerateSitesForRun above: today it is exclusively
// hand-edited, per this file's own --tag documentation). Same read-JSON/modify/write-back
// shape used everywhere else flow.json is touched by hand.
function cmdTag(args) {
  const config = loadConfig({ cwd: process.cwd(), cliOverrides: { sitesDir: args.sitesDir } });
  const resolvedSitesDir = resolveSitesDir(config);
  const flowPath = sitePaths(args.id, resolvedSitesDir).flow;
  const flow = loadFlow(args.id, resolvedSitesDir);

  const tags = new Set(Array.isArray(flow.tags) ? flow.tags : []);
  if (args.tagAdd) tags.add(args.tagAdd);
  if (args.tagRemove) tags.delete(args.tagRemove);
  flow.tags = [...tags];

  fs.writeFileSync(flowPath, JSON.stringify(flow, null, 2));
  logInfo(`${args.id} tags: ${flow.tags.length ? flow.tags.join(', ') : '(none)'}`);
}

// validate --id=<id> - a pure structural check of flow.json's shape (src/flow-validate.js),
// no browser, no network, no config resolution needed. For a fast sanity check right after
// a manual flow.json edit, since the only way to find out a hand edit broke something today
// is to run a full headed/headless verify or play against the live site.
function cmdValidate(args) {
  const resolvedSitesDir = resolveSitesDir(loadConfig({ cwd: process.cwd(), cliOverrides: { sitesDir: args.sitesDir } }));
  const flowPath = sitePaths(args.id, resolvedSitesDir).flow;
  if (!fs.existsSync(flowPath)) {
    throw new Error(`No flow for "${args.id}" (expected ${path.relative(process.cwd(), flowPath)}). Record it first.`);
  }
  const flow = JSON.parse(fs.readFileSync(flowPath, 'utf8'));
  const { errors, warnings } = validateFlow(flow);

  for (const w of warnings) logWarn(w);
  for (const e of errors) logError(e);

  if (errors.length) {
    logError(`${args.id}: ${errors.length} error(s)`);
    process.exitCode = 1;
  } else {
    logInfo(`${args.id}: flow.json is structurally valid${warnings.length ? ` (${warnings.length} warning(s))` : ''}`);
  }
}

function cmdInit(args = {}) {
  const configPath = path.join(process.cwd(), CONFIG_FILENAME);
  if (fs.existsSync(configPath) && !args.force) {
    throw new Error(`${CONFIG_FILENAME} already exists at ${configPath}. Remove it first, or re-run with --force to overwrite it.`);
  }

  const defaultConfig = defaults();
  // Emit clean JSON with just the structure and values
  const configContent = JSON.stringify(defaultConfig, null, 2);
  fs.writeFileSync(configPath, configContent);
  logInfo(`Scaffold config written to ${configPath}`);

  // Also write an example file with comments for reference
  const examplePath = path.join(process.cwd(), 'omnihop.config.example.jsonc');
  const exampleContent = buildExampleConfigWithComments();
  fs.writeFileSync(examplePath, exampleContent);
  logInfo(`Example config with comments written to ${examplePath}`);
}

// Build a .jsonc (JSON with comments) example config explaining every key.
// Uses actual defaults from config.js to ensure they stay in sync.
function buildExampleConfigWithComments() {
  const def = defaults();
  return `{
  // Where per-site recordings live. Relative paths resolve against the directory the
  // config file was found in. Default is ${JSON.stringify(def.sitesDir)} (the repo's own sites/).
  "sitesDir": ${JSON.stringify(def.sitesDir)},

  "browser": {
    // Playwright browser channel ('chrome', 'msedge', ...). null = bundled Chromium,
    // which is what every recording so far was made against.
    "channel": ${JSON.stringify(def.browser.channel)},

    // EXTRA Chromium args, appended to the hardcoded defaults - not a replacement for them.
    // Used for environment-specific additions like '--no-sandbox' in a container.
    // Arrays REPLACE across config layers rather than concatenating.
    "args": ${JSON.stringify(def.browser.args)},

    // Viewport size: { width, height } or null to let Playwright pick its own default.
    "viewport": ${JSON.stringify(def.browser.viewport)},

    // User agent string or null to use the default.
    "userAgent": ${JSON.stringify(def.browser.userAgent)},

    // Browser locale like 'de-DE' or null.
    "locale": ${JSON.stringify(def.browser.locale)},

    // Timezone ID like 'Europe/Berlin' or null.
    "timezoneId": ${JSON.stringify(def.browser.timezoneId)},

    // Proxy configuration: { server, bypass?, username?, password? } or null.
    "proxy": ${JSON.stringify(def.browser.proxy)}
  },

  "display": {
    // How to get a real X display for headed mode on headless Linux.
    // 'auto' (default) starts a scoped Xvfb; 'off' disables it; ':N' pins a display number.
    "mode": ${JSON.stringify(def.display.mode)},

    // Xvfb screen spec when Xvfb is started. Default ${JSON.stringify(def.display.screen)}.
    "screen": ${JSON.stringify(def.display.screen)}
  },

  "profile": {
    // Recording profiles persist in os.tmpdir()/playright-profile-<id> so cookie banners
    // and logins survive between sessions. false = throwaway profile dir per recording.
    "persist": ${JSON.stringify(def.profile.persist)},

    // Wipe cookies/storage before and after recording, so the session starts and ends
    // logged-out. OFF by default: on by default is fatal for any flow behind a login.
    "clearTracking": ${JSON.stringify(def.profile.clearTracking)},

    // Override the profile directory entirely. null = use the os.tmpdir() convention.
    "dir": ${JSON.stringify(def.profile.dir)}
  },

  "timeouts": {
    // Wait time for selectors to resolve (ms). Increased for slow sites.
    "resolveWaitMs": ${JSON.stringify(def.timeouts.resolveWaitMs)},

    // Maximum time for page content to settle after navigation (ms).
    "settleMs": ${JSON.stringify(def.timeouts.settleMs)},

    // Headless probe timeout - how long to wait for the probe to complete (ms).
    "probeMs": ${JSON.stringify(def.timeouts.probeMs)},

    // How long a page (after an action) or a list (before it is read) must hold still (ms).
    "quietMs": ${JSON.stringify(def.timeouts.quietMs)}
  },

  "delays": {
    // Random pause after each real page load, to stay polite to the site (ms).
    "minMs": ${JSON.stringify(def.delays.minMs)},
    "maxMs": ${JSON.stringify(def.delays.maxMs)}
  },

  "repeat": {
    // Default iteration count for repeat blocks that don't specify their own 'times'.
    "defaultTimes": ${JSON.stringify(def.repeat.defaultTimes)},

    // Upper bound on any single repeat block's 'times', whether from flow.json or --times.
    // Prevents accidental high iteration counts.
    "maxTimes": ${JSON.stringify(def.repeat.maxTimes)}
  },

  "output": {
    // Template path for output files. {id} is substituted with the site id.
    // Default sites/{id}/output.csv reproduces today's behavior.
    "path": ${JSON.stringify(def.output.path)},

    // Output format: 'auto' (extension-based), 'csv', or 'json'.
    "format": ${JSON.stringify(def.output.format)},

    // 'overwrite' (default) replaces output.path with this run's rows every time.
    // 'append' accumulates every run's rows into sites/{id}/output.records.jsonl and
    // rewrites output.path as a materialized view of the full accumulated set.
    "mode": ${JSON.stringify(def.output.mode)},

    // Field name(s), matching an extract step's label, that identify "the same row"
    // across runs in 'append' mode (a later run's matching row replaces the earlier
    // one). null falls back to exact whole-row equality. Ignored in 'overwrite' mode.
    "dedupeKey": ${JSON.stringify(def.output.dedupeKey)}
  },

  "log": {
    // Log format: 'text' (human-readable) or 'json' (structured, reserved for future use).
    "format": ${JSON.stringify(def.log.format)}
  }
}
`;
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0] && !argv[0].startsWith('--') ? argv[0] : null;

  const { values } = parseArgs({
    args: command ? argv.slice(1) : argv,
    options: {
      id: { type: 'string' },
      url: { type: 'string' },
      headless: { type: 'string' },
      'requires-headed': { type: 'string' },
      'clear-tracking': { type: 'boolean' },
      times: { type: 'string' },
      out: { type: 'string' },
      'sites-dir': { type: 'string' },
      display: { type: 'string' },
      screen: { type: 'string' },
      'disable-dev-shm-usage': { type: 'boolean' },
      'disable-gpu': { type: 'boolean' },
      'no-sandbox': { type: 'boolean' },
      log: { type: 'string' },
      all: { type: 'boolean' },
      concurrency: { type: 'string' },
      tag: { type: 'string' },
      add: { type: 'string' },
      remove: { type: 'string' },
      force: { type: 'boolean' },
      porcelain: { type: 'boolean' },
      help: { type: 'boolean' },
    },
    allowPositionals: true,
  });

  // Best-effort, ahead of config.js even being loaded: a raw --log=json on the command
  // line should already apply to an "unknown command" or arg-parsing error below. Each
  // command's own loadConfig() call re-applies setLogFormat() once config.log.format is
  // fully resolved (file/env/flow.config/CLI merged), which is authoritative when this
  // flag is absent but a config file or env var still asks for json.
  if (values.log !== undefined) setLogFormat(values.log);

  if (values.help || !command) { usage(); process.exitCode = command ? 0 : 1; return; }
  if (!COMMANDS.includes(command)) { logError(`unknown command "${command}"`); usage(); process.exitCode = 1; return; }

  const args = {
    id: values.id,
    url: values.url,
    // `--headless` alone means true; `--headless=false` means false; absent means "let
    // the command decide". Bare `--headless false` also works via parseArgs.
    headless: values.headless === undefined ? undefined : values.headless !== 'false',
    // Same shape as `headless` - explicit override, skipping the automatic probe entirely
    // when set (record/verify only; play/emit/list ignore it).
    requiresHeaded: values['requires-headed'] === undefined ? undefined : values['requires-headed'] !== 'false',
    clearTracking: values['clear-tracking'] ?? false,
    times: values.times ? Number(values.times) : undefined,
    out: values.out,
    sitesDir: values['sites-dir'],
    // Passed straight through to ensureDisplay() as { mode, screen }; undefined means
    // "use its defaults" ('auto' mode, 1920x1080x24 screen).
    display: values.display,
    screen: values.screen,
    // Chromium args for server/container environments (play/verify only).
    // These are opt-in flags that append to CHROMIUM_ARGS from constants.js.
    disableDevShmUsage: values['disable-dev-shm-usage'] ?? false,
    disableGpu: values['disable-gpu'] ?? false,
    // --no-sandbox is a security tradeoff: required when running as root in containers,
    // but it disables a genuine sandbox escape protection otherwise. Never default it on.
    noSandbox: values['no-sandbox'] ?? false,
    log: values.log,
    // run --all only.
    all: values.all ?? false,
    concurrency: values.concurrency ? Number(values.concurrency) : undefined,
    tag: values.tag,
    // tag command only.
    tagAdd: values.add,
    tagRemove: values.remove,
    // init only.
    force: values.force ?? false,
    // list only.
    porcelain: values.porcelain ?? false,
  };
  if (command !== 'init' && command !== 'list' && command !== 'run' && !args.id) {
    throw new Error(`${command} needs --id <id>`);
  }

  // siteId context for json log lines from here on, even for commands (emit/list) that
  // don't get a run-record. Set as early as the id is actually known. `run` has no single
  // id of its own - each site it touches sets this itself via play() - so it is
  // deliberately left unset here.
  if (args.id) setLogSiteId(args.id);

  if (command === 'record') return cmdRecord(args);
  if (command === 'play') return cmdPlay(args);
  if (command === 'verify') return cmdVerify(args);
  if (command === 'emit') return cmdEmit(args);
  if (command === 'init') return cmdInit(args);
  if (command === 'list') return cmdList(args);
  if (command === 'run') return cmdRun(args);
  if (command === 'config') return cmdConfig(args);
  if (command === 'tag') return cmdTag(args);
  if (command === 'validate') return cmdValidate(args);
}

main().catch((err) => {
  logError(err.message);
  process.exit(1);
});
