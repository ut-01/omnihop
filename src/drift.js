// drift.js - carried over from jscrape's src/careers/drift.js, which was already the
// right shape for an unattended daily run: fingerprint how many elements each key
// selector matches, compare against last run, exit non-zero when something that used
// to match now matches nothing.
//
// Changed from the original: the selector list is DERIVED FROM THE FLOW rather than
// curated by hand. A flow already names the selectors that matter (the foreach parent
// and items, the pagination control), so asking the user to maintain a second list of
// them was duplication waiting to drift out of sync.
const fs = require('fs');
const path = require('path');
const { writeAtomic, appendLinesAtomic } = require('./files');
const { childLists, walkSteps } = require('./steps');

const WARNING_DROP_RATIO = 0.5;

function siteDir(siteId, sitesDir) {
  if (sitesDir) return path.join(sitesDir, siteId);
  return path.resolve(__dirname, '..', 'sites', siteId);
}

function fingerprintPath(siteId, sitesDir) {
  return path.join(siteDir(siteId, sitesDir), 'fingerprint.json');
}

// Walks the flow and collects the selectors whose match count is worth watching.
// Only primary candidates (index 0): a fallback already being in use is reported
// separately, by the interpreter, as it happens.
function driftSelectorsFor(flow) {
  if (Array.isArray(flow.driftSelectors) && flow.driftSelectors.length) return flow.driftSelectors;

  const bySelector = new Map();
  const add = (name, selector, conditional) => {
    if (!selector) return;
    const known = bySelector.get(selector);
    if (!known) bySelector.set(selector, { name, selector, ...(conditional && { conditional }) });
    // Used outside a branch as well: it is expected on every run.
    else if (!conditional) delete known.conditional;
  };

  const walk = (steps, prefix, conditional) => {
    (steps || []).forEach((step, i) => {
      const at = `${prefix}${i}`;
      if (step.kind === 'foreach') {
        add(`foreach[${at}].parent`, step.parentSelectors?.[0], conditional);
        add(`foreach[${at}].items`, step.itemSelectors?.[0], conditional);
      } else if (step.kind === 'repeat') {
        add(`repeat[${at}].advance`, step.untilGone, conditional);
      }
      for (const { key, steps: nested } of childLists(step)) {
        if (key === 'body') walk(nested, `${at}.`, conditional);
        else walk(nested, `${at}.${key}.`, true);
      }
    });
  };

  walk(flow.steps, '', false);
  return [...bySelector.values()];
}

// True when the flow has lists and every one of them sits inside an if branch.
function onlyConditionalLists(steps) {
  const lists = [];
  walkSteps(steps, (step, { conditional }) => {
    if (step.kind === 'foreach') lists.push(conditional);
  });
  return lists.length > 0 && lists.every(Boolean);
}

// Counts how many elements each watched selector matches on the page in its current
// state, plus the run's own loop counters. That is the whole structural snapshot.
async function captureFingerprint(page, flow, stats = {}) {
  // The page of a run stopped at its time limit is closed, and may never answer.
  if (stats.timedOut) return null;
  const selectorCounts = {};
  const watched = driftSelectorsFor(flow);
  const conditionalSelectors = watched.filter((w) => w.conditional).map((w) => w.name);
  for (const { name, selector } of watched) {
    try {
      selectorCounts[name] = await page.locator(selector).count();
    } catch {
      selectorCounts[name] = 0;
    }
  }
  return {
    siteId: flow.siteId,
    capturedAt: new Date().toISOString(),
    selectorCounts,
    foreachIterations: stats.foreachIterations ?? 0,
    repeatIterations: stats.repeatIterations ?? 0,
    // What an untaken branch may legitimately leave at zero.
    ...(conditionalSelectors.length && { conditionalSelectors }),
    ...(onlyConditionalLists(flow.steps) && { conditionalForeach: true }),
  };
}

const COMPARED_KEYS = ['selectorCounts', 'foreachIterations', 'repeatIterations', 'quality'];

// Only a MISSING fingerprint means "no history yet". One that cannot be read or parsed
// throws: treating it as absent would switch every comparison off and then overwrite it.
function loadPreviousFingerprint(siteId, sitesDir) {
  const file = fingerprintPath(siteId, sitesDir);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  let parsed;
  let problem = 'not a JSON object';
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    problem = err.message;
  }
  // An object holding nothing a run could be compared with ("{}") would switch every
  // check off just as quietly as no file at all.
  const isObject = !!parsed && typeof parsed === 'object' && !Array.isArray(parsed);
  const comparable = isObject && COMPARED_KEYS.some((key) => parsed[key] !== undefined);
  if (isObject && !comparable) problem = 'it holds nothing to compare a run with';
  if (!comparable) {
    throw new Error(`${file} is corrupt (${problem}). Repair it, or delete it to start a new baseline.`);
  }
  return parsed;
}

// The status of the latest line in history.jsonl, or null.
function lastStatus(siteId, sitesDir) {
  try {
    const lines = fs.readFileSync(path.join(siteDir(siteId, sitesDir), 'history.jsonl'), 'utf8').trim().split('\n');
    return JSON.parse(lines[lines.length - 1]).status ?? null;
  } catch {
    return null;
  }
}

// The baseline is only advanced by a run that was NOT broken.
//
// The original always overwrote, reasoning that the exit code already surfaced the
// problem. It does - exactly once. Saving a broken run's zero counts as the new baseline
// poisons it: the next day `previousCount` is 0, every comparison is skipped, and the
// check cheerfully reports OK while the flow scrapes nothing. For an unattended daily job
// that is the worst possible failure mode - it screams once, then goes quiet forever.
//
// history.jsonl still records every run, broken ones included, so the forensic trail is
// complete either way.
// `advance: false` holds the baseline for a reason this module does not know about (a run
// whose DATA is suspect, see quality.js); `dataStatus` records that verdict in history.
function saveFingerprint(siteId, fingerprint, status = 'OK', sitesDir, { advance = true, dataStatus } = {}) {
  const dir = siteDir(siteId, sitesDir);
  // The data baseline is not part of a run's history, and would grow every line.
  const { quality, ...observed } = fingerprint;
  appendLinesAtomic(path.join(dir, 'history.jsonl'), [JSON.stringify({ ...observed, status, dataStatus })]);
  if (status === 'BROKEN' || !advance) return false;
  writeAtomic(fingerprintPath(siteId, sitesDir), JSON.stringify(fingerprint, null, 2));
  return true;
}

// No previous fingerprint => OK (nothing to compare against yet).
// A selector that used to match something and now matches nothing => BROKEN.
// A large-but-not-total drop => WARNING. A run that used to do work and now does
// none also forces BROKEN, regardless of individual selector counts.
function classifyDrift(previous, current) {
  if (!previous) return { status: 'OK', issues: [] };

  const issues = [];

  if (previous.foreachIterations > 0 && current.foreachIterations === 0) {
    issues.push({
      name: 'foreachIterations',
      previousCount: previous.foreachIterations,
      currentCount: 0,
      severity: current.conditionalForeach ? 'WARNING' : 'BROKEN',
      reason: 'run processed 0 items; the previous run processed more than 0',
    });
  }

  for (const [name, currentCount] of Object.entries(current.selectorCounts || {})) {
    const previousCount = previous.selectorCounts?.[name] ?? 0;
    if (previousCount <= 0) continue;

    if (currentCount === 0) {
      issues.push({
        name,
        previousCount,
        currentCount,
        severity: current.conditionalSelectors?.includes(name) ? 'WARNING' : 'BROKEN',
        reason: `selector "${name}" matched ${previousCount} element(s) last run, 0 this run`,
      });
      continue;
    }

    const dropRatio = (previousCount - currentCount) / previousCount;
    if (dropRatio > WARNING_DROP_RATIO) {
      issues.push({
        name,
        previousCount,
        currentCount,
        severity: 'WARNING',
        reason: `selector "${name}" match count dropped ${Math.round(dropRatio * 100)}% (${previousCount} -> ${currentCount})`,
      });
    }
  }

  const status = issues.some((i) => i.severity === 'BROKEN')
    ? 'BROKEN'
    : issues.some((i) => i.severity === 'WARNING')
      ? 'WARNING'
      : 'OK';

  return { status, issues };
}

module.exports = {
  captureFingerprint,
  loadPreviousFingerprint,
  saveFingerprint,
  classifyDrift,
  driftSelectorsFor,
  lastStatus,
};
