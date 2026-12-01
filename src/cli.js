#!/usr/bin/env node
// cli.js - record | play | verify | emit | list
const fs = require('fs');
const path = require('path');
const { parseArgs } = require('util');

const { recordSite, sitePaths: recordSitePaths, countSteps } = require('./record');
const { verifyFlow } = require('./verify');
const { runFlow } = require('./interpret');
const { emitFlow, refreshFlowView } = require('./emit');
const { reportSavedProfileSteps } = require('./saved-profile');
const { openOutput, guardOutput, finishPlay, finishVerify, acceptBaseline, resetBaseline } = require('./post-run');
const drift = require('./drift');
const { settleHeadedness } = require('./headless-probe');
const { writeAtomic } = require('./files');
const { logInfo, logWarn, logError, setLogFormat, setLogSiteId, EVENT } = require('./log');
const { runsDir } = require('./run-record');
const { EXIT_CODE } = require('./constants');
const { ensureDisplay } = require('./display');
const { withBrowser, makeSnapshot, selfVerifyLaunch } = require('./browser');
const {
  PolicyError, assertNoFlowSecurity, assertNavigationAllowed, findPrivilegedFlowConfigKeys, privilegedFlowConfigMessage,
} = require('./policy');
const { loadConfig, resolveSitesDir, defaults, CONFIG_FILENAME } = require('./config');
const { resolveSecurity, inspectFlow, assertPreflight } = require('./security');
const { validateFlow } = require('./flow-validate');
const { loadHandlersFile, resolveMaxCalls } = require('./handlers');
const { walkSteps } = require('./steps');
// index.js's play() - the same orchestration `play --id=<id>` runs (config resolution,
// Xvfb setup, drift capture, run-record writing) - reused as-is for each site `run --all`
// touches, rather than re-implemented here. See index.js's own header comment for why it
// is a deliberate, parallel copy of cli.js's *helpers* but never the other way around;
// this is the one place cli.js reaches back into index.js, and only for the finished
// per-site function, never for index.js's internal helpers.
const { play: playSite } = require('../index');

const REPO_ROOT = path.resolve(__dirname, '..');
const COMMANDS = ['record', 'play', 'verify', 'emit', 'list', 'init', 'run', 'config', 'tag', 'validate', 'accept'];

function usage() {
  console.log(`omnihop - record a web flow once, replay it every day.

Usage: node src/cli.js <command> [options]

  record --id <id> --url <url>   Record a flow. Mark loops with the browser buttons
                                 "Repeat pages" and "For each item", then close the
                                 window. The recording is replayed immediately to
                                 verify it.
  play   --id <id>               Replay from the configured sites directory. Exits
                                 non-zero with a distinct code: 10 drift BROKEN, 11 a
                                 selector could not resolve, 12 zero actions ran, 13
                                 aborted mid-run or another step failed, 14 an assert
                                 failed, 15 the extracted data looks wrong. 1 means the
                                 run could not start or crashed. 16 (any command): the
                                 security policy refused a URL, a secret or a setting;
                                 it outranks the others and keeps no rows. Rows reach
                                 the output file only from a run that exits 0; otherwise
                                 they go to <name>.rejected.<time>.<ext>. With a --times
                                 the baseline was not made with, they go to
                                 <name>.times-<n>.<ext>. 17 a "call" step's handler
                                 failed or timed out, or the call limit was reached
                                 (ranks after 14 and before 15); nothing is published.
  verify --id <id>               Replay and report, without updating the fingerprint.
                                 Sets flow.json's "verified". Rows go to
                                 <name>.verify.<ext>, never the real output.
  accept --id <id>               Approve the latest play as the new baseline, when the
                                 site really did change (exit 10 or 15, or a --times
                                 side file). In append mode its rows join the output. A
                                 run that aborted or had failed steps cannot be approved.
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
                                 requiresHeaded directly. The choice is remembered.
  --clear-tracking               record only. Wipe cookies/storage from the profile dir
                                 before and after recording, so the session starts and
                                 ends logged-out. Off by default - record, verify and
                                 play share one profile per site in
                                 ~/.omnihop/profiles/<id>, so cookie banners and logins
                                 carry over. Replay never wipes it.
  --use-saved-profile            Replay a flow that has no profileVersion (recorded for a
                                 fresh browser) with the saved profile anyway.
  --times <n>                    Override every repeat block's iteration count. Capped by
                                 config.repeat.maxTimes (default 50) - raise it in
                                 omnihop.config.json if you really mean more.
  --out <path>                   play/verify only. Where to write extracted rows (CSV or
                                 JSON by extension). Default <sites-dir>/<id>/output.csv.
                                 Written only if the flow tags at least one field.
  --sites-dir <path>             Where per-site recordings live. Default ./sites.
  --security <path>              record/verify/play/run/validate. The approvals file that
                                 says which sites may receive each {{env:NAME}} secret and
                                 whether local file: pages are allowed. Default
                                 ~/.omnihop/security.json; without one, no secret is typed
                                 and no file: page is opened. Never read from flow.json or
                                 omnihop.config.json.
  --handlers <file>              record/play/verify/run. A CommonJS file exporting the functions
                                 that "call" steps name: module.exports = { name: async
                                 (ctx, args) => {} }. It is code and runs with your full
                                 user permissions. Never read from flow.json, a config
                                 file or the environment.
  --handlers-allow-page          Also give handlers the raw Playwright page (ctx.page).
                                 Without it they get read-only helpers only.
  --max-handler-calls <n>        How many handler calls one run may make. Default 1000.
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

// The approvals for this command: --security=<path>, else ~/.omnihop/security.json.
const securityFrom = (args) => resolveSecurity({ securityFile: args.security });

// Applied recursively so a one-off `--times 2` smoke run does not need flow.json edited.
// This stays cli.js's own post-load step rather than something config.js does: rewriting
// every repeat block's `times` is a stronger statement than "the default for blocks that
// name none" (config's repeat.defaultTimes), and doing it here keeps that distinction
// visible instead of hiding a mutation inside the config loader.
function overrideTimes(steps, times) {
  walkSteps(steps, (step) => {
    if (step.kind === 'repeat') step.times = times;
  });
}

// What `call` steps need, from the command line and nowhere else.
function handlerOptionsFrom(args) {
  const maxHandlerCalls = args.maxHandlerCalls === undefined ? undefined : resolveMaxCalls(Number(args.maxHandlerCalls));
  return {
    handlers: args.handlers === undefined ? undefined : loadHandlersFile(args.handlers),
    handlersAllowPage: args.handlersAllowPage,
    maxHandlerCalls,
  };
}

// A handler may leave a connection or timer open, or never return. A scheduled run must
// still end: give the process this long to drain, then stop it with the run's exit code.
const HANDLER_EXIT_GRACE_MS = 3000;
function exitAfterHandlers() {
  setTimeout(() => process.exit(process.exitCode ?? 0), HANDLER_EXIT_GRACE_MS).unref();
}

// The subset of a resolved config that interpret.js's runFlow (and, via it, verifyFlow)
// actually consumes. Pulled out once so record/verify/play ask for it the same way.
function runFlowOptionsFrom(config) {
  return {
    resolveWaitMs: config.timeouts.resolveWaitMs,
    settleTimeoutMs: config.timeouts.settleMs,
    quietMs: config.timeouts.quietMs,
    maxRunMs: config.timeouts.runMs,
    minDelayMs: config.delays.minMs,
    maxDelayMs: config.delays.maxMs,
    repeatDefaultTimes: config.repeat.defaultTimes,
    repeatMaxTimes: config.repeat.maxTimes,
    // Consumed by browser.js. browser.args already carries whatever
    // --disable-dev-shm-usage/--disable-gpu/--no-sandbox mapped to via configFromCliArgs.
    browser: config.browser,
    profile: config.profile,
    sitesDir: resolveSitesDir(config),
  };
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

// Shared by record and verify: both re-check on every run, since a site's bot protection can
// change just as its selectors can, unless the user has said which it is (headless-probe.js).
async function resolveRequiresHeaded(flow, args, config, security) {
  const { requiresHeaded, reason } = await settleHeadedness(flow, args.requiresHeaded, {
    timeoutMs: config?.timeouts?.probeMs, security,
  });
  logInfo(`headless capability: ${reason} -> requiresHeaded=${requiresHeaded}`, { event: EVENT.REQUIRES_HEADED_RESOLVED });
}

async function cmdRecord(args) {
  if (!args.id || !args.url) throw new Error('record needs --id <id> and --url <url>');

  // No flow exists yet, so this is defaults -> file -> env -> CLI; the flow.config layer
  // simply has nothing to contribute for a fresh recording.
  const config = loadConfig({ cwd: process.cwd(), cliOverrides: { sitesDir: args.sitesDir }, cliArgs: args });
  setLogFormat(config.log.format);
  const resolvedSitesDir = resolveSitesDir(config);
  const security = securityFrom(args);
  // Loaded first: a mistake in the file should not cost a recording.
  const handlerOptions = handlerOptionsFrom(args);
  // recordSite() checks this too; here it comes before any display is started.
  assertNavigationAllowed(args.url, { security, startUrl: true });

  // Recording is always headed - it needs a real Chromium window for the R/F buttons to
  // be clicked in - and the self-verify replay just below defaults headed too, so this
  // covers the whole command with one Xvfb instance rather than starting/stopping it
  // twice. On a normal desktop DISPLAY is already set and this is a no-op.
  const displayHandle = await ensureDisplay({ mode: config.display.mode, screen: config.display.screen });
  const snapshot = makeSnapshot();
  try {
    const { flow, paths, savedProfile, profileDir } = await recordSite({
      snapshotTo: snapshot.dir,
      siteId: args.id,
      url: args.url,
      clearTracking: config.profile.clearTracking,
      persist: config.profile.persist,
      dir: config.profile.dir,
      display: config.display.mode,
      screen: config.display.screen,
      browser: config.browser,
      sitesDir: resolvedSitesDir,
      security,
      handlerNames: handlerOptions.handlers && Object.keys(handlerOptions.handlers),
    });
    if (!flow.steps.length) {
      process.exitCode = 1;
      return;
    }
    resetBaseline({ siteId: args.id, siteDir: paths.dir });

    const emitted = path.join(paths.dir, 'flow.js');
    try {
      assertPreflight(flow, { security, ...handlerOptions });
    } catch (err) {
      // The recording is kept, marked as never having passed.
      flow.verified = false;
      writeAtomic(paths.flow, JSON.stringify(flow, null, 2));
      writeAtomic(emitted, emitFlow(flow));
      logWarn(`the recording is saved in ${path.relative(process.cwd(), paths.flow)} but was not checked`);
      throw err;
    }
    await resolveRequiresHeaded(flow, args, config, security);

    logInfo('');
    logInfo('Replaying the recording now to check it actually works...');
    const { ok } = await verifyFlow(flow, {
      headless: args.headless ?? false,
      artifactsDir: paths.failures,
      quality: config.quality,
      security,
      ...runFlowOptionsFrom(config),
      ...handlerOptions,
      ...selfVerifyLaunch({ siteId: args.id, savedProfile, snapshotDir: snapshot.dir }),
    });

    // `verified` is recorded in the file so `play` can warn when a flow was never proven
    // to work - a scheduled job silently running an unverified flow is how the previous
    // versions produced empty output for days without anyone noticing.
    flow.verified = ok;
    writeAtomic(paths.flow, JSON.stringify(flow, null, 2));

    writeAtomic(emitted, emitFlow(flow));
    logInfo(`Readable view written to ${path.relative(process.cwd(), emitted)} (debug only - flow.json is what runs).`);

    await reportSavedProfileSteps(flow, {
      siteId: args.id,
      profileDir,
      security,
      headless: args.headless ?? false,
      ...runFlowOptionsFrom(config),
    });

    if (!ok) process.exitCode = 1;
  } finally {
    snapshot.remove();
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
  refreshFlowView(sitePaths(args.id, resolvedSitesDir).dir);

  // Loaded AFTER the flow so flow.json's own `config` key (per-site tuning a human wrote
  // down by hand) takes part as the flow.config layer, one step under CLI flags.
  const configWithCliArgs = loadConfig({ cwd: process.cwd(), flow, cliOverrides: { sitesDir: args.sitesDir }, cliArgs: args });
  setLogFormat(configWithCliArgs.log.format);

  const security = securityFrom(args);
  const handlerOptions = handlerOptionsFrom(args);
  assertPreflight(flow, { security, ...handlerOptions });

  // Resolved and persisted BEFORE any `--times` override below - that override is a
  // one-off smoke-run convenience and must never leak into the saved flow.json.
  await resolveRequiresHeaded(flow, args, configWithCliArgs, security);
  writeAtomic(sitePaths(args.id, resolvedSitesDir).flow, JSON.stringify(flow, null, 2));

  if (args.times !== undefined) overrideTimes(flow.steps, args.times);

  // verify defaults headed too ("replay headed + per-step report"), so it needs the
  // same Xvfb treatment as record on a headless Linux box. Skipped when explicitly run
  // headless.
  const verifyHeadless = args.headless ?? false;
  const displayHandle = verifyHeadless
    ? { dispose: () => {} }
    : await ensureDisplay({ mode: configWithCliArgs.display.mode, screen: configWithCliArgs.display.screen });
  try {
    const siteDir = sitePaths(args.id, resolvedSitesDir).dir;
    const output = openOutput({ config: configWithCliArgs, siteId: args.id, siteDir, command: 'verify' });
    const result = await guardOutput(output, () => verifyFlow(flow, {
      headless: verifyHeadless,
      artifactsDir: sitePaths(args.id, resolvedSitesDir).failures,
      quality: configWithCliArgs.quality,
      siteId: args.id,
      security,
      ...handlerOptions,
      ...runFlowOptionsFrom(configWithCliArgs),
      ...output.runOptions,
    }));
    const { stats } = result;

    const { outputPath: written, exitCode, downloads } = finishVerify({ siteId: args.id, siteDir, result, output, startedAt, runStart });
    refreshFlowView(siteDir);
    // verifyFlow() prints its own report; a list that matched nothing never reached it.
    if (stats.emptyList) logError(`NOT VERIFIED: ${stats.emptyList}`);
    reportDownloads(downloads);
    if (written) logInfo(`wrote ${stats.records.length} row(s) to ${path.relative(process.cwd(), written)}`, { event: EVENT.OUTPUT_WRITTEN, path: written });
    if (stats.emptyRecordsSkipped) logInfo(`skipped ${stats.emptyRecordsSkipped} fully-empty row(s) (rows with at least one field are kept)`);

    if (exitCode) process.exitCode = exitCode;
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
  refreshFlowView(sitePaths(args.id, resolvedSitesDir).dir);
  const configWithCliArgs = loadConfig({ cwd: process.cwd(), flow, cliOverrides: { sitesDir: args.sitesDir }, cliArgs: args });
  setLogFormat(configWithCliArgs.log.format);
  const security = securityFrom(args);
  const handlerOptions = handlerOptionsFrom(args);
  assertPreflight(flow, { security, ...handlerOptions });

  if (args.times !== undefined) overrideTimes(flow.steps, args.times);
  if (!flow.verified) logWarn('this flow has never passed verification; run `verify --id ' + args.id + '` before trusting it');

  const paths = sitePaths(args.id, resolvedSitesDir);

  // `--headless` on the CLI still wins when passed explicitly; otherwise default to
  // headless UNLESS this site was auto-detected (or --requires-headed'd, at record/verify
  // time) as needing headed mode - see headless-probe.js.
  const output = openOutput({ config: configWithCliArgs, siteId: args.id, siteDir: paths.dir, command: 'play' });
  const launch = {
    flow,
    siteId: args.id,
    sitesDir: resolvedSitesDir,
    headless: args.headless ?? !flow.requiresHeaded,
    browser: configWithCliArgs.browser,
    profile: configWithCliArgs.profile,
  };
  // Chosen by the automatic check, not by anybody: worth saying when such a run fails.
  const guessedHeadless = launch.headless && args.headless === undefined && !flow.requiresHeadedSetByUser;
  const headlessHint = () => {
    if (!guessedHeadless) return;
    logWarn('this run used no visible window. If the site works in `verify` but not here, it may be blocking '
      + `headless browsers: run \`omnihop verify --id ${args.id} --requires-headed\` to always use a window`);
  };

  const { stats, fingerprint } = await guardOutput(output, () => withBrowser(launch, configWithCliArgs.display, async (page, { profileDir }) => {
    const runStats = await runFlow(flow, {
      page,
      savedProfile: !!profileDir,
      security,
      artifactsDir: paths.failures,
      ...handlerOptions,
      ...runFlowOptionsFrom(configWithCliArgs),
      ...output.runOptions,
    });
    // Captured while the browser is still open and sitting on the final page.
    return { stats: runStats, fingerprint: await drift.captureFingerprint(page, flow, runStats) };
  })).catch((err) => {
    // The start page not loading is the usual form a block takes.
    if (/net::ERR_|Timeout .*exceeded|page\.goto/.test(err.message)) headlessHint();
    throw err;
  });

  logInfo(`done: ${stats.actions} action(s), ${stats.repeatIterations} repeat iteration(s), ${stats.foreachIterations} item(s)`, { event: EVENT.PLAY_COMPLETED });
  for (const f of stats.fallbacks) logWarn(`${f.path} ${f.message}`, { event: EVENT.STEP_FALLBACK, path: f.path });
  for (const w of stats.warnings) logWarn(`${w.path} ${w.type}: ${w.message}`, { event: EVENT.STEP_WARNING, path: w.path });
  for (const e of stats.errors) logError(`${e.path} ${e.type}: ${e.message}`, { event: EVENT.STEP_FAILED, path: e.path });

  const result = finishPlay({
    config: configWithCliArgs,
    flow,
    siteId: args.id,
    sitesDir: resolvedSitesDir,
    siteDir: paths.dir,
    stats,
    fingerprint,
    times: args.times,
    output,
    startedAt,
    runStart,
  });
  reportPlay(result, stats, fingerprint, args.id);
  // A block more often shows as missing elements or empty data than as an error.
  const looksBlocked = [EXIT_CODE.DRIFT_BROKEN, EXIT_CODE.SELECTOR_UNRESOLVED, EXIT_CODE.DATA_SUSPECT].includes(result.exitCode);
  if (looksBlocked) headlessHint();
  process.exitCode = result.exitCode;
}

function reportDownloads(downloads) {
  for (const file of downloads || []) {
    logInfo(`saved download ${path.relative(process.cwd(), file)}`, { event: EVENT.OUTPUT_WRITTEN, path: file });
  }
}

// What post-run.js decided, narrated for a person (or --log=json).
function reportPlay(result, stats, fingerprint, siteId) {
  const { outputPath, rejectedPath, sidePath, quality, driftStatus, driftIssues } = result;
  const rel = (file) => path.relative(process.cwd(), file);

  if (stats.emptyRecordsSkipped) logInfo(`skipped ${stats.emptyRecordsSkipped} fully-empty row(s) (rows with at least one field are kept)`);

  for (const issue of quality.issues) {
    const log = issue.severity === 'FAIL' && quality.gate ? logError : logWarn;
    log(`data quality [${issue.severity}] ${issue.message}`, { event: EVENT.DATA_QUALITY });
  }

  // null: the run ended before there was a page state to compare.
  if (driftStatus === 'OK') {
    logInfo(`drift check: OK ${JSON.stringify(fingerprint.selectorCounts)}`, { event: EVENT.DRIFT_OK });
  } else if (driftStatus) {
    const log = driftStatus === 'BROKEN' ? logError : logWarn;
    log(`drift check: ${driftStatus}`, { event: EVENT.DRIFT_DETECTED });
    for (const issue of driftIssues) log(`  [${issue.severity}] ${issue.reason}`, { event: EVENT.DRIFT_DETECTED });
  }

  // Why, then where the rows went.
  if (!result.ok) logError(`run failed (exit ${result.exitCode}): ${result.reasons.join('; ')}`);
  reportDownloads(result.downloads);
  if (outputPath) logInfo(`wrote ${stats.records.length} row(s) to ${rel(outputPath)}`, { event: EVENT.OUTPUT_WRITTEN, path: outputPath });
  if (rejectedPath) logWarn(`${stats.records.length} row(s) written to ${rel(rejectedPath)}; the real output was left untouched`, { event: EVENT.OUTPUT_WRITTEN, path: rejectedPath });
  if (sidePath) logWarn(`${result.timesNote}: ${stats.records.length} row(s) written to ${rel(sidePath)}; the real output was left untouched`, { event: EVENT.OUTPUT_WRITTEN, path: sidePath });
  if (result.acceptable) {
    logWarn(`the baseline was not advanced; if this result is correct, approve it with \`accept --id ${siteId}\``);
  }
}

// accept --id=<id> - approve the latest play as the new baseline, for when the site really
// did change (fewer rows, a field that is gone for good).
function cmdAccept(args) {
  const config = loadConfig({ cwd: process.cwd(), cliOverrides: { sitesDir: args.sitesDir, log: { format: args.log } } });
  setLogFormat(config.log.format);
  const sitesDir = resolveSitesDir(config);
  const run = acceptBaseline({ siteId: args.id, sitesDir, siteDir: sitePaths(args.id, sitesDir).dir });
  logInfo(`accepted the run of ${run.startedAt} (exit ${run.exitCode}) as the new baseline for ${args.id}`);
  for (const issue of run.issues) logInfo(`  approved: ${issue}`);
  if (run.outputPath) {
    logInfo(`merged ${run.mergedRows} row(s) into the history and ${path.relative(process.cwd(), run.outputPath)}`);
  } else {
    if (run.rejectedPath) logInfo(`that run's rows stay in ${path.relative(process.cwd(), run.rejectedPath)}`);
    logInfo('the output file is unchanged; the next passing play publishes.');
  }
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
    const outcome = record.exitCode === EXIT_CODE.DATA_SUSPECT
      ? 'DATA SUSPECT'
      : record.drift?.status || (record.exitCode === 0 ? 'ok' : `exit ${record.exitCode}`);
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
      // It may well be one of the tagged ones: run it, so that the batch fails and says why
      // rather than passing without it.
      ids.push(entry.name);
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
function playOptionsForRunAll(siteId, args, security, handlerOptions) {
  const browserArgs = [];
  if (args.disableDevShmUsage) browserArgs.push('--disable-dev-shm-usage');
  if (args.disableGpu) browserArgs.push('--disable-gpu');
  if (args.noSandbox) browserArgs.push('--no-sandbox');

  return {
    siteId,
    security,
    ...handlerOptions,
    sitesDir: args.sitesDir,
    headless: args.headless,
    times: args.times,
    display: args.display,
    screen: args.screen,
    browserArgs: browserArgs.length ? browserArgs : undefined,
    useSavedProfile: args.useSavedProfile || undefined,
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
    case EXIT_CODE.SECURITY_BLOCKED: return 'security policy';
    case EXIT_CODE.DRIFT_BROKEN: return 'drift BROKEN';
    case EXIT_CODE.SELECTOR_UNRESOLVED: return 'selector unresolved';
    case EXIT_CODE.ASSERT_FAILED: return 'assertion failed';
    case EXIT_CODE.HANDLER_FAILED: return 'handler failed';
    case EXIT_CODE.DATA_SUSPECT: return 'data suspect';
    case EXIT_CODE.ABORTED: return 'aborted or a step failed';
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
async function runOneSiteForBatch(siteId, args, security, handlerOptions) {
  try {
    const result = await playSite(playOptionsForRunAll(siteId, args, security, handlerOptions));
    const { exitCode, ok, reasons, rejectedPath, sidePath, timesNote } = result;
    return { siteId, exitCode, ok, error: null, reasons: sidePath ? [timesNote] : reasons, rowsPath: rejectedPath || sidePath };
  } catch (err) {
    const refused = err instanceof PolicyError;
    const exitCode = refused ? EXIT_CODE.SECURITY_BLOCKED : 1;
    const error = refused ? `security policy: ${err.message}` : err.message;
    return { siteId, exitCode, ok: false, error, reasons: [], rowsPath: err.rejectedPath };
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

  // Once for the whole batch: a bad policy file stops it before any site starts.
  const security = securityFrom(args);
  const handlerOptions = handlerOptionsFrom(args);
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

  const results = await runWithConcurrency(siteIds, concurrency, (siteId) => runOneSiteForBatch(siteId, args, security, handlerOptions));

  let succeeded = 0;
  for (const r of results) {
    if (r.exitCode === 0) succeeded++;
    const reason = r.error || describeExitCode(r.exitCode);
    const detail = r.reasons.length ? ` ${r.reasons.join('; ')}` : '';
    const rows = r.rowsPath ? `; rows in ${path.relative(process.cwd(), r.rowsPath)}` : '';
    const line = `${r.siteId}: exit=${r.exitCode}${reason ? ` (${reason})` : ''}${detail}${rows}`;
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

  writeAtomic(flowPath, JSON.stringify(flow, null, 2));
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
  const security = securityFrom(args);
  const { errors, warnings } = validateFlow(flow);
  // What play and verify refuse, so a flow with any of it is not valid.
  const blocked = [];
  try {
    assertNoFlowSecurity(flow);
  } catch (err) {
    blocked.push(err.message);
  }
  const privileged = findPrivilegedFlowConfigKeys(flow.config);
  if (privileged.length) blocked.push(privilegedFlowConfigMessage(privileged));
  const found = inspectFlow(flow, { security });
  blocked.push(...found.blocked);
  errors.push(...blocked, ...found.malformed);
  // Depends on the machine and the moment, not on the file.
  if (found.missing.length) warnings.push(`not set here, needed to replay: ${found.missing.join(', ')}`);

  for (const w of warnings) logWarn(w);
  for (const e of errors) logError(e);

  if (errors.length) {
    logError(`${args.id}: ${errors.length} error(s)`);
    process.exitCode = blocked.length ? EXIT_CODE.SECURITY_BLOCKED : 1;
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
    // channel, executablePath, args and proxy are not accepted in this file, which may
    // arrive with a shared flow: set them in ~/.omnihop/config.json, with REPLAYRIGHT_*
    // environment variables, or on the command line where a flag exists.

    // Playwright browser channel ('chrome', 'msedge', ...). null = bundled Chromium,
    // which is what every recording so far was made against.
    "channel": ${JSON.stringify(def.browser.channel)},

    // EXTRA Chromium args, appended to the hardcoded defaults - not a replacement for them.
    // Used for environment-specific additions like '--no-sandbox' in a container.
    // Arrays REPLACE across config layers rather than concatenating.
    "args": ${JSON.stringify(def.browser.args)},

    // Path to another Chromium-based browser, e.g.
    // "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser". null = bundled
    // Chromium. Record and replay should use the same browser.
    "executablePath": ${JSON.stringify(def.browser.executablePath)},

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
    // Record, verify and play share one browser profile per site, in
    // ~/.omnihop/profiles/<id>, so logins and cookie choices carry over.
    // false = start every run with no saved state.
    "persist": ${JSON.stringify(def.profile.persist)},

    // Recording only: wipe cookies/storage before and after recording, so the session
    // starts and ends logged-out. Replay never wipes. OFF by default.
    "clearTracking": ${JSON.stringify(def.profile.clearTracking)},

    // Override the profile directory entirely. null = ~/.omnihop/profiles/<id>. Not
    // accepted in this file: set it in ~/.omnihop/config.json.
    "dir": ${JSON.stringify(def.profile.dir)},

    // Replay flows that have no profileVersion with the saved profile. Not accepted in
    // this file: set it in ~/.omnihop/config.json.
    "reuseForUnstamped": ${JSON.stringify(def.profile.reuseForUnstamped)}
  },

  "timeouts": {
    // Wait time for selectors to resolve (ms). Increased for slow sites.
    "resolveWaitMs": ${JSON.stringify(def.timeouts.resolveWaitMs)},

    // Maximum time for page content to settle after navigation (ms).
    "settleMs": ${JSON.stringify(def.timeouts.settleMs)},

    // Headless probe timeout - how long to wait for the probe to complete (ms).
    "probeMs": ${JSON.stringify(def.timeouts.probeMs)},

    // How long a page (after an action) or a list (before it is read) must hold still (ms).
    "quietMs": ${JSON.stringify(def.timeouts.quietMs)},

    // The longest one whole replay may take before it is stopped (ms); 0 for no limit.
    "runMs": ${JSON.stringify(def.timeouts.runMs)}
  },

  "delays": {
    // Random pause after each real page load, to stay polite to the site (ms).
    "minMs": ${JSON.stringify(def.delays.minMs)},
    "maxMs": ${JSON.stringify(def.delays.maxMs)}
  },

  "quality": {
    // true (default): a data quality failure fails the run - play exits 15 and does not
    // publish its rows, verify reports NOT VERIFIED. false: report only.
    "strict": ${JSON.stringify(def.quality.strict)},

    // Largest tolerated drop in row count against the last good run, from 0 to 1.
    "maxRowDropRatio": ${JSON.stringify(def.quality.maxRowDropRatio)},
    // Largest tolerated drop in repeat iterations (pages read) against the last good run,
    // 0..1. 1 turns the check off.
    "maxIterationDropRatio": ${JSON.stringify(def.quality.maxIterationDropRatio)}
  },

  "repeat": {
    // Default iteration count for repeat blocks that don't specify their own 'times'.
    "defaultTimes": ${JSON.stringify(def.repeat.defaultTimes)},

    // Upper bound on any single repeat block's 'times', whether from flow.json or --times.
    // Prevents accidental high iteration counts.
    "maxTimes": ${JSON.stringify(def.repeat.maxTimes)}
  },

  "output": {
    // Template path for output files. {id} is substituted with the site id. Left at the
    // default, output goes to <sitesDir>/{id}/output.csv; any other value resolves
    // against this file's directory.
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

// `--headless` and `--requires-headed` take an optional value, which parseArgs cannot
// express: spell out the value so a bare flag means true wherever it appears. A value that
// is neither true nor false is refused rather than guessed at.
const OPTIONAL_BOOLEAN_FLAGS = new Set(['--headless', '--requires-headed']);

function expandBooleanFlags(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const [flag, ...inline] = argv[i].split('=');
    if (!OPTIONAL_BOOLEAN_FLAGS.has(flag)) {
      out.push(argv[i]);
      continue;
    }
    let value = 'true';
    if (inline.length) value = inline.join('=');
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) value = argv[++i];
    const normalized = value.toLowerCase();
    if (normalized !== 'true' && normalized !== 'false') {
      throw new Error(`${flag} takes true or false, got ${JSON.stringify(value)}`);
    }
    out.push(`${flag}=${normalized}`);
  }
  return out;
}

// Playwright answers these by closing its browser and letting the program carry on, so a
// run that was told to stop would finish, and could publish. Exiting releases the locks,
// closes the browser and leaves the previous output as it was. `record` handles its own:
// there Ctrl+C means "finish the recording".
function stopOnSignals() {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    process.prependOnceListener(signal, () => {
      logError(`stopped by ${signal} before the run finished`);
      process.exit(code);
    });
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0] && !argv[0].startsWith('--') ? argv[0] : null;

  const { values } = parseArgs({
    args: expandBooleanFlags(command ? argv.slice(1) : argv),
    options: {
      id: { type: 'string' },
      url: { type: 'string' },
      headless: { type: 'string' },
      'requires-headed': { type: 'string' },
      'clear-tracking': { type: 'boolean' },
      'use-saved-profile': { type: 'boolean' },
      times: { type: 'string' },
      out: { type: 'string' },
      'sites-dir': { type: 'string' },
      security: { type: 'string' },
      handlers: { type: 'string' },
      'handlers-allow-page': { type: 'boolean' },
      'max-handler-calls': { type: 'string' },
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

  if (['play', 'verify', 'run'].includes(command)) stopOnSignals();

  const args = {
    id: values.id,
    url: values.url,
    // `--headless` alone means true; `--headless=false` means false; absent means "let
    // the command decide". `--headless false` also works (see expandBooleanFlags).
    headless: values.headless === undefined ? undefined : values.headless !== 'false',
    // Same shape as `headless` - explicit override, skipping the automatic probe entirely
    // when set (record/verify only; play/emit/list ignore it).
    requiresHeaded: values['requires-headed'] === undefined ? undefined : values['requires-headed'] !== 'false',
    clearTracking: values['clear-tracking'] ?? false,
    useSavedProfile: values['use-saved-profile'] ?? false,
    times: values.times ? Number(values.times) : undefined,
    out: values.out,
    sitesDir: values['sites-dir'],
    // The approvals file; an empty value is refused rather than ignored.
    security: values.security,
    // For `call` steps. An empty file path is refused rather than ignored.
    handlers: values.handlers,
    handlersAllowPage: values['handlers-allow-page'] ?? false,
    maxHandlerCalls: values['max-handler-calls'],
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
  if (args.handlers !== undefined) handlersInUse = true;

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
  if (command === 'accept') return cmdAccept(args);
}

let handlersInUse = false;

main().then(() => {
  if (handlersInUse) exitAfterHandlers();
}).catch((err) => {
  logError(err.message);
  if (err.rejectedPath) {
    logError(`rows collected before the failure are in ${path.relative(process.cwd(), err.rejectedPath)}; the real output was left untouched`);
  }
  process.exit(err instanceof PolicyError ? EXIT_CODE.SECURITY_BLOCKED : 1);
});
