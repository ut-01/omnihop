// quality.js - data quality gates over the rows a run extracted.
//
// drift.js asks "do the selectors still match?". This asks "is what came out still data?",
// which catches the failure drift cannot see: every selector the fingerprint watches is
// fine, but a field quietly reads empty, or half the rows are gone.
//
// A leaf module: plain records in, a verdict out. No disk, no browser. The values it looks
// at are the raw ones, before any CSV escaping.

const { walkSteps, childLists } = require('./steps');

// How far a field's share of empty values may rise over the baseline (0.5 = 50 percentage
// points) before the run is suspect.
const MAX_EMPTY_RATE_INCREASE = 0.5;
// Share of a field's non-empty values that must look numeric for it to count as a number.
const NUMERIC_SHARE = 0.8;
const DEFAULT_MAX_ROW_DROP_RATIO = 0.5;
const DEFAULT_MAX_ITERATION_DROP_RATIO = 0.25;
// How many good runs the baseline remembers. Comparing only with the last one lets a slow
// decay through, a little at a time; the median of several does not move as fast.
const RECENT_RUNS = 7;
const OPTIONAL_HINT = 'if that is legitimate, set "optional": true on its extract step';

const NUMBERISH = /^[+-]?\s?(?:[$€£¥₹]\s?)?[+-]?\d[\d,.\s]*(?:%|\s?[$€£¥₹])?$/;

const text = (value) => String(value ?? '').trim();

// The field keys every one of whose `extract` steps says "optional": true.
function optionalKeys(steps) {
  const optional = new Map();
  walkSteps(steps, (step) => {
    if (step.kind === 'extract') optional.set(step.key, optional.get(step.key) !== false && step.optional === true);
  });
  return [...optional].filter(([, isOptional]) => isOptional).map(([key]) => key);
}

// The field keys every one of whose `extract` steps sits under an if that says
// "expect": "may-be-false": they may stop appearing.
function occasionalKeys(steps) {
  const occasional = new Map();
  const walk = (list, excused) => {
    for (const step of list || []) {
      if (step.kind === 'extract') occasional.set(step.key, occasional.get(step.key) !== false && excused);
      for (const child of childLists(step)) {
        walk(child.steps, excused || (step.kind === 'if' && step.expect === 'may-be-false'));
      }
    }
  };
  walk(steps, false);
  return [...occasional].filter(([, excused]) => excused).map(([key]) => key);
}

// The measurable shape of one run's rows. null when the flow extracts no fields at all:
// there is nothing to check. `times` is the run's --times override, if any: it changes how
// many rows to expect. `optional` names the fields that may legitimately be empty.
// `conditional` is interpret.js's account of fields extracted inside an if branch,
// { key: { ran, skipped, skippedRows } }: a row whose branch was not taken says nothing
// about the field, and a field whose branch never ran has no empty rate at all (null).
// `reads` is its account of how each field was read, { key: { fallback, positional,
// ambiguous, unresolved } }; `occasional` is occasionalKeys().
function buildProfile(records, fieldKeys, {
  emptyRecordsSkipped = 0, times, optional = [], conditional = {}, reads = {}, occasional = [], pageRows = {},
} = {}) {
  if (!fieldKeys?.length) return null;
  const rows = records || [];
  const columns = fieldKeys.map((key) => rows.map((row) => text(row[key])));

  const fields = {};
  fieldKeys.forEach((key, i) => {
    const filled = columns[i].filter(Boolean);
    const numeric = filled.filter((v) => NUMBERISH.test(v)).length;
    // A flow with two lists produces rows that carry only their own list's fields (null
    // when empty, absent when the field belongs to the other list).
    const branch = Object.hasOwn(conditional, key) ? conditional[key] : undefined;
    const applicable = rows.filter((row) => row[key] !== undefined).length - (branch?.skippedRows ?? 0);
    const neverApplied = !!branch && !branch.ran && branch.skipped > 0 && applicable <= 0;
    let emptyRate = applicable > 0 ? Math.max(0, applicable - filled.length) / applicable : 1;
    if (neverApplied) emptyRate = null;
    fields[key] = {
      emptyRate,
      type: !filled.length ? 'empty' : numeric / filled.length >= NUMERIC_SHARE ? 'number' : 'text',
      ...(optional.includes(key) && { optional: true }),
      ...(occasional.includes(key) && { occasional: true }),
      ...readProblems(Object.hasOwn(reads, key) ? reads[key] : undefined),
    };
  });

  const identicalColumns = [];
  // One row cannot tell two columns apart from coincidence.
  if (rows.length > 1) {
    for (let a = 0; a < fieldKeys.length; a++) {
      for (let b = a + 1; b < fieldKeys.length; b++) {
        if (columns[a].some(Boolean) && columns[a].every((v, r) => v === columns[b][r])) {
          identicalColumns.push([fieldKeys[a], fieldKeys[b]]);
        }
      }
    }
  }

  const lists = Object.fromEntries(Object.entries(pageRows).map(([path, pages]) => [path, pageSizes(pages)]));

  return { rowCount: rows.length, emptyRecordsSkipped, times: times ?? null, fields, identicalColumns, lists };
}

// Every page but the last that gave rows: the ones expected to be full.
function fullPages(pages) {
  let end = pages.length;
  while (end && !pages[end - 1]) end -= 1;
  return pages.slice(0, Math.max(0, end - 1));
}

// What a list's page size is: a number when at least two full pages all have it, null when
// they differ, absent when there are too few to tell.
function pageSizes(pages) {
  const full = fullPages(pages);
  if (full.length < 2) return { pages };
  return { pages, full: full.every((n) => n === full[0]) ? full[0] : null };
}

// A page shorter than the others is rows that never arrived. Judged against the size the
// good runs showed, else against what most of this run's pages agree on. A list whose
// accepted runs had pages of differing sizes (full: null) is not judged.
function checkPageSizes(profile, baseline, fail) {
  for (const [path, now] of Object.entries(profile.lists ?? {})) {
    const before = baseline?.lists?.[path]?.full;
    if (before === null) continue;
    const pages = fullPages(now.pages);
    let usual = before;
    let source = 'earlier good runs had';
    if (usual === undefined) {
      const times = (size) => pages.filter((n) => n === size).length;
      [usual] = [...new Set(pages)].sort((a, b) => times(b) - times(a) || b - a);
      if (!(times(usual) >= 2 && times(usual) > pages.filter((n) => n < usual).length)) continue;
      source = 'the other full pages have';
    }
    const short = pages.map((rows, i) => ({ rows, page: i + 1 })).filter(({ rows }) => rows < usual);
    if (!short.length) continue;
    const named = short.slice(0, 5).map(({ rows, page }) => `page ${page} had ${rows}`).join(', ');
    fail('short-page', `list ${path}: ${named}${short.length > 5 ? ', ...' : ''} row(s); ${source} ${usual}`);
  }
}

// What about the way a field was read makes its values doubtful.
function readProblems(read) {
  if (!read) return {};
  return {
    ...(read.positional.length && { positionalFallback: read.positional }),
    ...(read.fallback.length && read.unresolved && { mixedFallback: read.fallback }),
    ...(read.ambiguous.length && { ambiguous: read.ambiguous }),
  };
}

const READ_CHECKS = [
  ['positionalFallback', 'field-positional-fallback', (key, s) => `field "${key}" was read by the positional fallback ${s}, `
    + 'which may be another element: fix or delete that selector in flow.json'],
  ['mixedFallback', 'field-mixed-fallback', (key, s) => `field "${key}" was read by the fallback ${s} on some rows and `
    + 'not found at all on others: check its selectors in flow.json'],
  ['ambiguous', 'field-ambiguous', (key, s) => `field "${key}": ${s} matches several elements that read differently, `
    + 'so the value is a guess: put a selector that matches only the field first in flow.json'],
];

// A baseline holds these only when someone accepted a run that had them.
function checkReads(profile, baseline, fail) {
  for (const [key, now] of Object.entries(profile.fields)) {
    for (const [property, code, message] of READ_CHECKS) {
      const approved = baseline?.fields?.[key]?.[property] ?? [];
      const selectors = (now[property] ?? []).filter((s) => !approved.includes(s));
      if (selectors.length) fail(code, message(key, selectors.map((s) => JSON.stringify(s)).join(', ')), key);
    }
  }
}

// A field that had data in the last good run and whose step never ran now. (checkFields
// covers a step that ran and read nothing.)
function checkVanished(profile, baseline, fail) {
  for (const [key, now] of Object.entries(profile.fields)) {
    const before = baseline?.fields?.[key];
    if (now.emptyRate !== null || now.optional || now.occasional) continue;
    if (!before || before.emptyRate === null || before.emptyRate === 1) continue;
    fail('field-vanished', `field "${key}" had data in the last good run and its step never ran now; if that is `
      + 'legitimate, set "expect": "may-be-false" on the if around it', key);
  }
}

// A branch that stops being taken drops data without any step failing. "may-be-false"
// leaves an if unjudged; "usually-true" leaves its else branch free to go unused.
// `previous` is the last good run's branches, when the two runs are comparable.
function checkBranches(branches, previous, fail) {
  const optOut = 'if that is legitimate, set "expect": "may-be-false" on this if';
  for (const now of branches) {
    if (now.expect === 'may-be-false') continue;
    const label = `${now.path} (if ${now.condition})`;
    if (now.expect === 'usually-true' && !now.then && now.else) {
      fail('expect-never-true', `${label} is expected to be "usually-true" and was false all ${now.else} time(s)`);
    }
    const before = previous?.find((b) => b.path === now.path && b.condition === now.condition);
    if (!before) continue;
    for (const side of ['then', 'else']) {
      const other = side === 'then' ? 'else' : 'then';
      if (!now.steps[side] || (side === 'else' && now.expect === 'usually-true')) continue;
      if (before[side] > 0 && !now[side]) {
        fail('branch-vanished', `${label}: the "${side}" branch ran ${before[side]} time(s) in the last good run and `
          + `never now; ${optOut}`);
      } else if (now.holdsList?.[side] && now[side] < before[side] && now[other] > before[other]) {
        fail('branch-list-skipped', `${label}: the list in its "${side}" branch was skipped more often than in the last `
          + `good run (ran ${before[side]} -> ${now[side]}); ${optOut}`);
      }
    }
  }
}

// Pages read, against the last good run and the median of the recent ones.
function checkIterations(now, previous, baseline, maxDrop, fail) {
  const references = [{ label: 'the last good run', count: previous }];
  const counts = (baseline?.recent || []).map((r) => r.repeatIterations).filter((n) => n !== undefined);
  if (counts.length > 1) references.push({ label: `the median of the last ${counts.length} good runs`, count: median(counts) });
  for (const { label, count } of references) {
    const drop = count > 0 ? (count - now) / count : 0;
    if (drop <= maxDrop) continue;
    fail('page-drop', `repeat iterations (pages) dropped ${percent(drop)} against ${label} (${count} -> ${now}), `
      + `more than the ${percent(maxDrop)} limit (quality.maxIterationDropRatio)`);
    return;
  }
}

// -> { status: 'OK' | 'SUSPECT', gate, issues: [{ severity: 'FAIL' | 'WARN', code, field?, message }] }
//
// `baseline` is the last good run's profile plus `recent` (see nextBaseline), or null
// (first run, and `verify`), in which case only the checks that need no history apply.
// `gate` is whether the verdict should fail the run: false when quality.strict is off,
// which reports the same problems without failing. A field the baseline already records as
// always empty was approved that way (see `accept`), so it is not failed again.
//
// `run` is what happened besides the rows: { branches, previousBranches,
// repeatIterations, previousRepeatIterations }. The previous values are given only when
// the last good run is comparable (made with the same --times).
function evaluateQuality(profile, baseline, options = {}, run = {}) {
  const issues = [];
  const fail = (code, message, field) => issues.push({ severity: 'FAIL', code, field, message });
  const warn = (code, message, field) => issues.push({ severity: 'WARN', code, field, message });

  if (profile) {
    const keys = Object.keys(profile.fields);
    const wasAlwaysEmpty = (key) => baseline?.fields?.[key]?.emptyRate === 1;
    // null (a branch never taken) is no data either, but only fails along with the rest.
    const everyFieldEmpty = keys.every((key) => [1, null].includes(profile.fields[key].emptyRate));

    if (everyFieldEmpty) {
      // One message, not one per field plus a row-count complaint: they share one cause.
      // Optional fields do not excuse a run that produced no rows at all.
      const excused = keys.every(wasAlwaysEmpty)
        || (profile.rowCount > 0 && keys.every((key) => profile.fields[key].optional));
      if (!excused) {
        fail('all-fields-empty', `no extracted field has a value (${keys.join(', ')}): `
          + `${profile.rowCount} row(s) kept, ${profile.emptyRecordsSkipped} fully empty row(s) skipped`);
      }
    } else {
      checkFields(profile, baseline, { fail, warn, wasAlwaysEmpty });
    }

    if (!issues.some((i) => i.code === 'all-fields-empty')) {
      checkReads(profile, baseline, fail);
      checkVanished(profile, baseline, fail);
      checkRowCount(profile, baseline, options.maxRowDropRatio ?? DEFAULT_MAX_ROW_DROP_RATIO, { fail, warn });
      checkPageSizes(profile, baseline, fail);
    }
  }

  checkBranches(run.branches ?? [], run.previousBranches, fail);
  if (run.previousRepeatIterations > 0) {
    const maxDrop = options.maxIterationDropRatio ?? DEFAULT_MAX_ITERATION_DROP_RATIO;
    checkIterations(run.repeatIterations, run.previousRepeatIterations, baseline, maxDrop, fail);
  }

  const status = issues.some((i) => i.severity === 'FAIL') ? 'SUSPECT' : 'OK';
  return { status, gate: status === 'SUSPECT' && options.strict !== false, issues };
}

function checkFields(profile, baseline, { fail, warn, wasAlwaysEmpty }) {
  for (const [key, now] of Object.entries(profile.fields)) {
    const before = baseline?.fields?.[key];
    if (now.emptyRate === null) continue;
    if (now.emptyRate === 1) {
      if (!now.optional && !wasAlwaysEmpty(key)) {
        fail('field-empty', `field "${key}" is empty on all ${profile.rowCount} row(s); ${OPTIONAL_HINT}`, key);
      }
      continue;
    }
    if (!before) continue;
    if (!now.optional) {
      const references = before.emptyRate === null ? [] : [{ label: 'the last good run', rate: before.emptyRate }];
      const rates = (baseline.recent || []).map((r) => r.emptyRates?.[key]).filter((r) => r !== undefined && r !== null);
      if (rates.length > 1) references.push({ label: `the median of the last ${rates.length} good runs`, rate: median(rates) });
      const jumped = references.find((r) => now.emptyRate - r.rate > MAX_EMPTY_RATE_INCREASE);
      if (jumped) {
        fail('empty-rate-jump', `field "${key}" empty rate jumped from ${percent(jumped.rate)} (${jumped.label}) `
          + `to ${percent(now.emptyRate)}; ${OPTIONAL_HINT}`, key);
      }
    }
    if (before.type !== 'empty' && before.type !== now.type) {
      warn('type-change', `field "${key}" changed from ${before.type} to ${now.type}`, key);
    }
  }

  const known = new Set((baseline?.identicalColumns || []).map((pair) => JSON.stringify(pair)));
  for (const pair of profile.identicalColumns) {
    if (!known.has(JSON.stringify(pair))) {
      warn('identical-columns', `columns "${pair[0]}" and "${pair[1]}" are identical on every row`);
    }
  }
}

function checkRowCount(profile, baseline, maxDrop, { fail, warn }) {
  // Only runs made with the same --times are expected to find a similar number of rows.
  if (!baseline || (baseline.times ?? null) !== profile.times) return;
  const references = [{ label: 'the last good run', rows: baseline.rowCount }];
  const counts = (baseline.recent || []).map((r) => r.rowCount);
  if (counts.length > 1) references.push({ label: `the median of the last ${counts.length} good runs`, rows: median(counts) });

  for (const { label, rows } of references) {
    const drop = rows > 0 ? (rows - profile.rowCount) / rows : 0;
    if (drop <= maxDrop) continue;
    fail('row-drop', `row count dropped ${percent(drop)} against ${label} (${rows} -> ${profile.rowCount}), `
      + `more than the ${percent(maxDrop)} limit (quality.maxRowDropRatio)`);
    return;
  }
  if (profile.rowCount < baseline.rowCount) {
    warn('row-drop-warning', `row count dropped against the last good run (${baseline.rowCount} -> ${profile.rowCount}), `
      + 'within the quality.maxRowDropRatio limit');
  }
}

// The baseline after a good run: that run's profile (what fingerprint.json stores), plus a
// short summary of the recent good runs made the same way. Pass `previous` null to start
// over, which is what approving a run does.
function nextBaseline(profile, previous) {
  if (!profile) return previous;
  const sameShape = !!previous && (previous.times ?? null) === profile.times;
  const earlier = sameShape ? previous.recent ?? [summary(previous)] : [];
  // A list once approved with differing page sizes stays unjudged, and a run too short to
  // show a size leaves the known one.
  const lists = { ...previous?.lists };
  for (const [path, now] of Object.entries(profile.lists ?? {})) {
    const known = lists[path]?.full;
    const full = known === null || now.full === undefined ? known : now.full;
    lists[path] = { ...now, ...(full !== undefined && { full }) };
  }
  return { ...profile, lists, recent: [...earlier, summary(profile)].slice(-RECENT_RUNS) };
}

function summary(profile) {
  return {
    rowCount: profile.rowCount,
    ...(profile.repeatIterations !== undefined && { repeatIterations: profile.repeatIterations }),
    emptyRates: Object.fromEntries(Object.entries(profile.fields || {}).map(([key, f]) => [key, f.emptyRate])),
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function percent(ratio) {
  return `${Math.round(ratio * 100)}%`;
}

module.exports = {
  buildProfile, evaluateQuality, nextBaseline, optionalKeys, occasionalKeys,
};
