// post-run.js - everything that happens around the end of a `play` or `verify` run, shared
// by src/cli.js and index.js so the command line and the library behave identically: where
// rows are written, which gates a run must pass, the exit code, the baseline in
// fingerprint.json, and the run record. It logs nothing of its own beyond what the modules
// it calls do; callers report from the returned data.
//
// The rule for output files: the real output only ever holds rows from a run that passed.
//   play    streams to <output>.<pid>-<random>.partial, then renames it to
//             <output>                            when every gate passes
//             <name>.rejected.<time>.<ext>        when one fails or the run throws
//             <name>.times-<n>.<ext>              when it passes, but with a --times the
//                                                 baseline was not made with
//   verify  writes <name>.verify.<ext>, never the real output
// In append mode the durable history (output.records.jsonl) is updated by a published play,
// or by `accept`.
//
// Each run holds a lock on its site and on its output file from openOutput() until
// finishPlay()/finishVerify(), or until guardOutput() sees it throw.
const fs = require('fs');
const path = require('path');

const { toCsv, toJson, readJsonl, mergeAppendRecords } = require('./output');
const { resolveOutputPath, resolveOutputFormat } = require('./config');
const { collectExtractKeys } = require('./interpret');
const {
  buildProfile, evaluateQuality, nextBaseline, optionalKeys, occasionalKeys,
} = require('./quality');
const drift = require('./drift');
const { buildRunRecord, writeRunRecord, sanitizeTimestamp } = require('./run-record');
const { EXIT_CODE } = require('./constants');
const files = require('./files');
const { PolicyError } = require('./policy');

// The latest play's fingerprint and rows, kept only while `accept` may approve them.
const PENDING_FILE = 'pending-baseline.json';
const SITE_LOCK = '.run.lock';

// out/rows.csv, 'verify' -> out/rows.verify.csv
function siblingPath(filePath, tag) {
  const { dir, name, ext } = path.parse(filePath);
  return path.join(dir, `${name}.${tag}${ext}`);
}

const serialize = (format, records) => (format === 'json' ? toJson(records) : toCsv(records));

function deliver(filePath, data) {
  if (files.isDirectTarget(filePath)) files.writeDirect(filePath, data);
  else files.writeAtomic(filePath, data);
}

const lockSite = (siteId, siteDir) => files.acquireLock(path.join(siteDir, SITE_LOCK), `site "${siteId}"`);
const lockOutput = (filePath) => (files.isDirectTarget(filePath)
  ? () => {}
  : files.acquireLock(`${files.resolveTarget(filePath)}.lock`, `output ${filePath}`));

// Adds `records` to the append-mode history and rewrites the output as the merged view.
function mergeIntoHistory(siteDir, records, { outputPath, format, dedupeKey }) {
  const jsonlPath = path.join(siteDir, 'output.records.jsonl');
  const existing = readJsonl(jsonlPath);
  // Nothing now and nothing before: write no file, as overwrite mode does.
  if (!records.length && !existing.length) return null;
  if (records.length) files.appendLinesAtomic(jsonlPath, records.map((r) => JSON.stringify(r)));
  deliver(outputPath, serialize(format, mergeAppendRecords(existing, records, dedupeKey)));
  return outputPath;
}

function setVerified(siteDir, verified) {
  const flowPath = path.join(siteDir, 'flow.json');
  // Re-read: the in-memory flow may carry a one-off --times override.
  const flow = JSON.parse(fs.readFileSync(flowPath, 'utf8'));
  flow.verified = verified;
  files.writeAtomic(flowPath, JSON.stringify(flow, null, 2));
}

const STAGED = '.partial-';

// Left by a run that was killed. The caller holds the site's lock.
function sweepStagedDownloads(root) {
  if (!fs.existsSync(root)) return;
  for (const name of fs.readdirSync(root)) {
    if (name.startsWith(STAGED)) fs.rmSync(path.join(root, name), { recursive: true, force: true });
  }
}

// Moves a run's downloaded files into `target` (null: discards them). Returns their paths.
function deliverDownloads(staged, target) {
  if (!fs.existsSync(staged)) return [];
  const moved = [];
  if (target) {
    fs.mkdirSync(target, { recursive: true });
    for (const name of fs.readdirSync(staged)) {
      files.moveFile(path.join(staged, name), path.join(target, name));
      moved.push(path.join(target, name));
    }
  }
  fs.rmSync(staged, { recursive: true, force: true });
  return moved;
}

// Call BEFORE the run: takes the locks and clears any pending approval. `runOptions` goes
// into runFlow()/verifyFlow() so rows stream to disk as they are produced.
function openOutput({ config, siteId, siteDir, command }) {
  const startedAt = new Date();
  const finalPath = resolveOutputPath(config, siteId);
  const format = resolveOutputFormat(config, finalPath);
  const isVerify = command === 'verify';
  const append = config.output.mode === 'append';
  const direct = files.isDirectTarget(finalPath);

  const releases = [lockSite(siteId, siteDir)];
  const release = () => releases.splice(0).reverse().forEach((r) => r());
  try {
    releases.push(lockOutput(finalPath));
    // A device has no directory to keep sibling files in; they go beside flow.json.
    const staging = direct ? path.join(siteDir, 'output') : files.resolveTarget(finalPath);
    files.sweepDeadTemporaries(siteDir);
    files.sweepDeadTemporaries(path.dirname(staging), path.basename(staging));
    fs.rmSync(path.join(siteDir, PENDING_FILE), { force: true });

    const partial = `${staging}.${files.unique()}.partial`;
    // Downloaded files follow the rows: only a passing play puts them in downloads/.
    const downloadsRoot = path.join(siteDir, 'downloads');
    sweepStagedDownloads(downloadsRoot);
    const stagedDownloads = path.join(downloadsRoot, `${STAGED}${files.unique()}`);
    const sibling = (tag) => (direct
      ? path.join(siteDir, `output.${tag}.${format}`)
      : siblingPath(finalPath, tag));
    const rejectedName = () => {
      const tag = `rejected.${sanitizeTimestamp(startedAt.toISOString())}`;
      let candidate = sibling(tag);
      for (let n = 2; fs.existsSync(candidate); n++) candidate = sibling(`${tag}-${n}`);
      return candidate;
    };

    // This run's rows to `destination`; null (and no file) when it has none.
    const keep = (destination, records = []) => {
      if (fs.existsSync(partial)) files.moveFile(partial, destination);
      else if (records.length) files.writeAtomic(destination, serialize(format, records));
      else return null;
      return destination;
    };

    const publishReal = (records) => {
      if (append) {
        fs.rmSync(partial, { force: true });
        return mergeIntoHistory(siteDir, records, { outputPath: finalPath, format, dedupeKey: config.output.dedupeKey });
      }
      // A passing run with no rows leaves the previous output where it is.
      if (!direct) return keep(finalPath, records);
      if (!records.length) return null;
      files.writeDirect(finalPath, fs.existsSync(partial) ? fs.readFileSync(partial) : serialize(format, records));
      fs.rmSync(partial, { force: true });
      return finalPath;
    };

    const output = {
      command,
      siteId,
      siteDir,
      startedAt,
      finalPath,
      format,
      append,
      dedupeKey: config.output.dedupeKey,
      runOptions: { outputPath: partial, outputFormat: format, downloadsDir: stagedDownloads },
      release,

      // kind: 'publish' | 'reject' | 'side' | 'verify' | 'discard'
      publish(kind, records = [], { times } = {}) {
        const written = { outputPath: null, rejectedPath: null, sidePath: null };
        const folder = {
          publish: '', verify: 'verify', side: `times-${times}`,
          reject: `rejected.${sanitizeTimestamp(startedAt.toISOString())}`,
        }[kind];
        const target = folder === undefined ? null : path.join(downloadsRoot, folder);
        // An older verify run's files must not pass for this run's.
        if (isVerify) fs.rmSync(path.join(downloadsRoot, 'verify'), { recursive: true, force: true });
        written.downloads = deliverDownloads(stagedDownloads, target);
        if (kind === 'discard') {
          fs.rmSync(partial, { force: true });
          // An older verify file must not pass for this run's.
          if (isVerify) fs.rmSync(sibling('verify'), { force: true });
        } else if (kind === 'publish') written.outputPath = publishReal(records);
        else if (kind === 'reject') written.rejectedPath = keep(rejectedName(), records);
        else if (kind === 'side') written.sidePath = keep(sibling(`times-${times}`), records);
        else {
          written.outputPath = keep(sibling('verify'), records);
          // An older verify file must not pass for this run's.
          if (!written.outputPath) fs.rmSync(sibling('verify'), { force: true });
        }
        return written;
      },

      // Checks that should stop a run before a browser opens.
      preflight() {
        if (!isVerify) drift.loadPreviousFingerprint(siteId, path.dirname(siteDir));
      },

      // The run threw: keep what it collected, record why, and tell the caller where.
      fail(err) {
        // Best effort: a second failure here must not hide the first.
        const attempt = (step, otherwise) => {
          try {
            return step();
          } catch {
            return otherwise;
          }
        };
        try {
          // A run the security policy stopped keeps no rows anywhere.
          const refused = err instanceof PolicyError;
          const kept = isVerify ? 'verify' : 'reject';
          const written = attempt(() => output.publish(refused ? 'discard' : kept), {});
          if (isVerify) attempt(() => setVerified(siteDir, false));
          err.rejectedPath = written.rejectedPath;
          err.runRecordPath = writeRunRecord(siteDir, buildRunRecord({
            command,
            siteId,
            startedAt,
            durationMs: Date.now() - startedAt.getTime(),
            exitCode: err instanceof PolicyError ? EXIT_CODE.SECURITY_BLOCKED : 1,
            error: err.message,
            ...written,
          }));
        } finally {
          release();
        }
      },
    };
    return output;
  } catch (err) {
    release();
    throw err;
  }
}

// A list that matched nothing outside any repeat throws out of runFlow(). That is a data
// failure with a code and a run record, not a crash: stand in for the stats it never
// returned.
function emptyListRun(output, err) {
  const message = `a list matched no items (${err.message.split('\n')[0]})`;
  const stats = {
    actions: 0,
    repeatIterations: 0,
    foreachIterations: 0,
    fallbacks: [],
    warnings: [],
    errors: [{ path: '', type: 'EMPTY_LIST', message }],
    steps: [],
    records: [],
    emptyRecordsSkipped: 0,
    branches: [],
    calls: [],
    fieldReads: {},
    advancesNeverRun: [],
    aborted: null,
    emptyList: message,
  };
  if (output.command !== 'verify') return { stats, fingerprint: null };
  const quality = { status: 'SUSPECT', gate: true, issues: [{ severity: 'FAIL', code: 'empty-list', message }] };
  return {
    ok: false, reasons: [message], stats, shapeProblems: [], advisories: [], quality, unexercisedBranches: [],
  };
}

// Runs `fn` (the browser part of a run), settling files, record and locks if it throws.
async function guardOutput(output, fn) {
  try {
    output.preflight();
    return await fn();
  } catch (err) {
    if (err.code === 'SELECTOR_UNRESOLVED' && err.what === 'foreach items') return emptyListRun(output, err);
    output.fail(err);
    throw err;
  }
}

// Why a run failed, one line each, most important first.
function failureReasons({ exitCode, stats, driftIssues, quality, structuralErrors, assertFailures }) {
  if (stats.emptyList) return [stats.emptyList];
  const reasons = driftIssues.filter((i) => i.severity === 'BROKEN').map((i) => `drift BROKEN: ${i.reason}`);
  if (structuralErrors) reasons.push(`${structuralErrors} step(s) could not resolve any selector candidate`);
  if (assertFailures) reasons.push(`${assertFailures} assertion(s) failed`);
  for (const e of stats.errors) {
    if (e.type === 'HANDLER_FAILED') reasons.push(`handler call failed at ${e.path}: ${String(e.message).split('\n')[0]}`);
  }
  if (quality.gate) reasons.push(...quality.issues.filter((i) => i.severity === 'FAIL').map((i) => i.message));
  if (stats.aborted) reasons.push(`run aborted: ${stats.aborted}`);
  for (const e of stats.errors) {
    if (['SELECTOR_UNRESOLVED', 'ASSERT_FAILED', 'HANDLER_FAILED'].includes(e.type)) continue;
    reasons.push(`step failed [${e.type}] ${e.path}: ${String(e.message).split('\n')[0]}`);
  }
  if (exitCode === EXIT_CODE.ZERO_ACTIONS) reasons.push('zero actions ran');
  return reasons;
}

function gatePlay({ config, flow, siteId, sitesDir, siteDir, stats, fingerprint, times, output, startedAt, runStart }) {
  const previous = drift.loadPreviousFingerprint(siteId, sitesDir);
  const handlerFailures = stats.errors.filter((e) => e.type === 'HANDLER_FAILED').length;
  // A failed handler stops the run where it is: processing no items is its doing, not drift.
  const compared = handlerFailures && previous ? { ...previous, foreachIterations: 0 } : previous;
  // A run stopped at its time limit never reached a page worth comparing.
  const { status: driftStatus, issues: driftIssues } = stats.emptyList || stats.timedOut
    ? { status: null, issues: [] }
    : drift.classifyDrift(compared, fingerprint);

  // Pages and branches are judged only for a complete run (a failed step explains the
  // difference by itself).
  const complete = !stats.aborted && !stats.errors?.length;
  const rows = buildProfile(stats.records, collectExtractKeys(flow.steps), {
    pageRows: complete ? stats.pageRows : undefined,
    emptyRecordsSkipped: stats.emptyRecordsSkipped,
    times,
    optional: optionalKeys(flow.steps),
    conditional: stats.conditionalFields,
    reads: stats.fieldReads,
    occasional: occasionalKeys(flow.steps),
  });
  const profile = rows && { ...rows, repeatIterations: stats.repeatIterations };
  // Compared only with a good run made with the same --times.
  const previousTimes = previous?.times ?? previous?.quality?.times ?? null;
  const comparable = complete && !!previous && previousTimes === (times ?? null);
  const quality = stats.emptyList
    ? { status: 'SUSPECT', gate: true, issues: [{ severity: 'FAIL', code: 'empty-list', message: stats.emptyList }] }
    : evaluateQuality(profile, previous?.quality, config.quality, {
      branches: complete ? stats.branches : [],
      previousBranches: comparable ? previous.branches : undefined,
      repeatIterations: stats.repeatIterations,
      previousRepeatIterations: comparable ? previous.repeatIterations : undefined,
    });
  const suspect = quality.status === 'SUSPECT';

  // A selector that resolved to nothing means the site changed - structural, and always
  // worth a non-zero exit even on the very first run. An assert failing means the page
  // rendered and resolved, but its data/state did not match what the flow expects.
  const structuralErrors = stats.errors.filter((e) => e.type === 'SELECTOR_UNRESOLVED').length;
  const assertFailures = stats.errors.filter((e) => e.type === 'ASSERT_FAILED').length;

  // src/constants.js#EXIT_CODE, in priority order - the first match wins. ANY step error
  // fails the run: one with no code of its own counts as an incomplete run (ABORTED).
  let exitCode = EXIT_CODE.OK;
  if (stats.emptyList) exitCode = EXIT_CODE.DATA_SUSPECT;
  else if (driftStatus === 'BROKEN') exitCode = EXIT_CODE.DRIFT_BROKEN;
  else if (structuralErrors > 0) exitCode = EXIT_CODE.SELECTOR_UNRESOLVED;
  else if (assertFailures > 0) exitCode = EXIT_CODE.ASSERT_FAILED;
  else if (handlerFailures > 0) exitCode = EXIT_CODE.HANDLER_FAILED;
  else if (quality.gate) exitCode = EXIT_CODE.DATA_SUSPECT;
  else if (stats.aborted || stats.errors.length) exitCode = EXIT_CODE.ABORTED;
  else if (stats.actions === 0) exitCode = EXIT_CODE.ZERO_ACTIONS;
  const ok = exitCode === EXIT_CODE.OK;

  // A --times the baseline was not made with is a smoke run (or a change nobody approved
  // yet): it must not replace the real output.
  const before = previous?.quality;
  const offTimes = times != null && !!before && (before.times ?? null) !== times;
  const kind = !ok ? 'reject' : offTimes ? 'side' : 'publish';
  const { outputPath, rejectedPath, sidePath, downloads } = output.publish(kind, stats.records, { times });

  // The baseline only moves on a run that passed everything, was not suspect (which a run
  // can be and still pass, with quality.strict off) and was published as the real thing.
  const advance = ok && !suspect && !offTimes;
  // What the next run is compared with, besides what drift.js counts.
  const observed = fingerprint && {
    ...fingerprint,
    times: times ?? null,
    ...(stats.branches?.length && { branches: stats.branches }),
  };
  const fingerprintSaved = !!fingerprint && drift.saveFingerprint(
    siteId,
    advance && profile ? { ...observed, quality: nextBaseline(profile, before) } : observed,
    driftStatus,
    sitesDir,
    { advance, dataStatus: quality.status }
  );

  const reasons = ok ? [] : failureReasons({ exitCode, stats, driftIssues, quality, structuralErrors, assertFailures });
  const timesNote = offTimes
    ? `--times=${times} differs from the baseline run (${before.times == null ? 'no --times' : `--times=${before.times}`})`
    : null;

  // Only a complete run with no failed step can be approved: anything else would make a
  // half-finished scrape the new normal.
  const acceptable = !stats.aborted && !stats.errors.length
    && (suspect || driftStatus === 'BROKEN' || offTimes);
  if (acceptable) {
    files.writeAtomic(path.join(siteDir, PENDING_FILE), JSON.stringify({
      startedAt: startedAt.toISOString(),
      exitCode,
      driftStatus,
      aborted: null,
      errorCount: 0,
      issues: [
        ...driftIssues.map((i) => i.reason),
        ...quality.issues.map((i) => i.message),
        ...(timesNote ? [timesNote] : []),
      ],
      rejectedPath: rejectedPath || sidePath,
      // Approval starts a fresh baseline: older runs must not outvote it.
      fingerprint: profile ? { ...observed, quality: nextBaseline(profile, null) } : observed,
      append: output.append && !outputPath
        ? { records: stats.records, outputPath: output.finalPath, format: output.format, dedupeKey: output.dedupeKey }
        : null,
    }, null, 2));
  }

  const runRecordPath = writeRunRecord(siteDir, buildRunRecord({
    command: 'play',
    siteId,
    startedAt,
    durationMs: Date.now() - runStart,
    exitCode,
    stats,
    driftStatus,
    driftIssues,
    outputPath,
    rejectedPath,
    sidePath,
    quality,
  }));

  return {
    ok,
    exitCode,
    reasons,
    driftStatus,
    driftIssues,
    quality,
    fingerprintSaved,
    acceptable,
    timesNote,
    structuralErrors,
    assertFailures,
    outputPath,
    rejectedPath,
    sidePath,
    runRecordPath,
    downloads,
  };
}

// Gates a finished `play`, publishes or rejects its rows, advances or holds the baseline and
// writes the run record.
function finishPlay(run) {
  try {
    return gatePlay(run);
  } catch (err) {
    run.output.fail(err);
    throw err;
  } finally {
    run.output.release();
  }
}

// `result` is verifyFlow()'s return value. Never touches the baseline.
function finishVerify({ siteId, siteDir, result, output, startedAt, runStart }) {
  try {
    const { outputPath, downloads } = output.publish('verify', result.stats.records);
    setVerified(siteDir, result.ok);
    const exitCode = result.ok ? 0 : 1;
    const runRecordPath = writeRunRecord(siteDir, buildRunRecord({
      command: 'verify',
      siteId,
      startedAt,
      durationMs: Date.now() - runStart,
      exitCode,
      stats: result.stats,
      outputPath,
      quality: result.quality,
    }));
    return { outputPath, exitCode, runRecordPath, downloads };
  } catch (err) {
    output.fail(err);
    throw err;
  } finally {
    output.release();
  }
}

// Approves the latest `play` as the new baseline, for when the site really did change. In
// append mode its rows also join the history; in overwrite mode they stay in the rejected
// file and the next passing play publishes.
function acceptBaseline({ siteId, sitesDir, siteDir }) {
  if (!fs.existsSync(siteDir)) throw new Error(`nothing to accept for "${siteId}": no such site (${siteDir}).`);
  const releases = [lockSite(siteId, siteDir)];
  try {
    const pendingPath = path.join(siteDir, PENDING_FILE);
    if (!fs.existsSync(pendingPath)) {
      if (drift.lastStatus(siteId, sitesDir) === 'ACCEPTED') {
        throw new Error(`nothing to accept for "${siteId}": the latest run was already accepted.`);
      }
      throw new Error(`nothing to accept for "${siteId}": the latest run left nothing to approve `
        + '(a run that aborted or had failed steps cannot be accepted).');
    }
    const { fingerprint, append, aborted, errorCount, ...run } = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
    if (aborted || errorCount) {
      throw new Error(`the latest run of "${siteId}" cannot be accepted: it aborted or had failed steps. Fix those first.`);
    }
    let outputPath = null;
    if (append) {
      releases.push(lockOutput(append.outputPath));
      outputPath = mergeIntoHistory(siteDir, append.records, append);
    }
    drift.saveFingerprint(siteId, fingerprint, 'ACCEPTED', sitesDir);
    fs.rmSync(pendingPath);
    return { ...run, outputPath, mergedRows: append ? append.records.length : 0 };
  } finally {
    releases.reverse().forEach((release) => release());
  }
}

// A re-recorded flow is a different scraper: its old baseline and pending approval are void.
function resetBaseline({ siteId, siteDir }) {
  const release = lockSite(siteId, siteDir);
  try {
    for (const name of ['fingerprint.json', PENDING_FILE]) fs.rmSync(path.join(siteDir, name), { force: true });
  } finally {
    release();
  }
}

module.exports = { openOutput, guardOutput, finishPlay, finishVerify, acceptBaseline, resetBaseline };
