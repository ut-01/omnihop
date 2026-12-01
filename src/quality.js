// quality.js - data quality gates over the rows a run extracted.
//
// drift.js asks "do the selectors still match?". This asks "is what came out still data?",
// which catches the failure drift cannot see: every selector the fingerprint watches is
// fine, but a field quietly reads empty, or half the rows are gone.
//
// A leaf module: plain records in, a verdict out. No disk, no browser. The values it looks
// at are the raw ones, before any CSV escaping.

const { walkSteps } = require('./steps');

// How far a field's share of empty values may rise over the baseline (0.5 = 50 percentage
// points) before the run is suspect.
const MAX_EMPTY_RATE_INCREASE = 0.5;
// Share of a field's non-empty values that must look numeric for it to count as a number.
const NUMERIC_SHARE = 0.8;
const DEFAULT_MAX_ROW_DROP_RATIO = 0.5;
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

// The measurable shape of one run's rows. null when the flow extracts no fields at all:
// there is nothing to check. `times` is the run's --times override, if any: it changes how
// many rows to expect. `optional` names the fields that may legitimately be empty.
// `conditional` is interpret.js's account of fields extracted inside an if branch,
// { key: { ran, skipped, skippedRows } }: a row whose branch was not taken says nothing
// about the field, and a field whose branch never ran has no empty rate at all (null).
function buildProfile(records, fieldKeys, {
  emptyRecordsSkipped = 0, times, optional = [], conditional = {},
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

  return { rowCount: rows.length, emptyRecordsSkipped, times: times ?? null, fields, identicalColumns };
}

// -> { status: 'OK' | 'SUSPECT', gate, issues: [{ severity: 'FAIL' | 'WARN', code, field?, message }] }
//
// `baseline` is the last good run's profile plus `recent` (see nextBaseline), or null
// (first run, and `verify`), in which case only the checks that need no history apply.
// `gate` is whether the verdict should fail the run: false when quality.strict is off,
// which reports the same problems without failing. A field the baseline already records as
// always empty was approved that way (see `accept`), so it is not failed again.
function evaluateQuality(profile, baseline, options = {}) {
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
      checkRowCount(profile, baseline, options.maxRowDropRatio ?? DEFAULT_MAX_ROW_DROP_RATIO, fail);
    }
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

function checkRowCount(profile, baseline, maxDrop, fail) {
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
}

// The baseline after a good run: that run's profile (what fingerprint.json stores), plus a
// short summary of the recent good runs made the same way. Pass `previous` null to start
// over, which is what approving a run does.
function nextBaseline(profile, previous) {
  if (!profile) return previous;
  const sameShape = !!previous && (previous.times ?? null) === profile.times;
  const earlier = sameShape ? previous.recent ?? [summary(previous)] : [];
  return { ...profile, recent: [...earlier, summary(profile)].slice(-RECENT_RUNS) };
}

function summary(profile) {
  return {
    rowCount: profile.rowCount,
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

module.exports = { buildProfile, evaluateQuality, nextBaseline, optionalKeys };
