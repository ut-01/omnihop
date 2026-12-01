// table-read.js - reads every row and field of a list at one instant.
//
// Read cell by cell, a list that re-sorts or re-renders in between (a live price table)
// loses rows and puts one row's value beside another's name, with nothing to show for it.
// So a list whose steps only extract is copied by one script in the page, and the copy is
// what gets processed. The waiting rules for a missing or blank cell and the choice among a
// field's candidates are those of candidates.js, applied to the copy.
const { isPositional } = require('./generalize');
const { inPage: shownInPage } = require('./shown-text');
const { sleep } = require('./log');
const { DOM_QUIET_MS, LATER_FIELD_BUDGET_MS, FIELD_WAIT_MS } = require('./constants');

const POLL_MS = 100;

// Only steps that read can be answered from one copy: a click needs the live row.
const readsOnly = (steps) => !!steps?.length
  && steps.every((step) => step.kind === 'extract' && !step.waitFor && !step.pauseMs);

const selectorsOf = (step) => (step.relativeSelectors?.length ? step.relativeSelectors : ['']);

// Runs in the page. Returns null when this list cannot be copied by querySelectorAll:
// a Playwright-only selector, or content in a shadow root.
function copyRows(items, { fields }, shown) {
  try {
    for (const selector of fields.flat()) if (selector) document.createDocumentFragment().querySelector(selector);
  } catch {
    return null;
  }
  if (items.some((item) => item.shadowRoot || Array.from(item.querySelectorAll('*')).some((el) => el.shadowRoot))) {
    return null;
  }
  return items.map((item) => ({
    text: shown(item).trim(),
    cells: fields.map((selectors) => selectors.map((selector) => {
      const matches = selector === '' ? [item] : Array.from(item.querySelectorAll(selector));
      return matches.map((el) => shown(el).trim());
    })),
  }));
}

// One self-contained function for the page, so the whole copy happens in a single turn.
// eslint-disable-next-line no-new-func
const copyInPage = new Function('items', 'args', `return (${copyRows})(items, args, ${shownInPage});`);

// The candidate a field is read from, by candidates.resolve()'s rules for reads: the first
// unique one that does not go by position, else the first ambiguous one, and a positional
// fallback only when `last` says the waiting is over. null when nothing is usable.
function choose(matches, selectors, last) {
  const ambiguous = [];
  const positional = [];
  for (let index = 0; index < selectors.length; index += 1) {
    const texts = matches[index];
    if (!texts.length) continue;
    const found = { index, selector: selectors[index], texts };
    if (index > 0 && isPositional(found.selector)) positional.push(found);
    else if (texts.length > 1) ambiguous.push(found);
    else return { ...found, passedOver: ambiguous.find((a) => a.index === 0) };
  }
  if (ambiguous.length) return ambiguous[0];
  const fallback = last && (positional.find((p) => p.texts.length === 1) ?? positional[0]);
  return fallback ? { ...fallback, positional: true } : null;
}

// What interpret.js records about how one cell was read.
function readCell(matches, selectors) {
  const found = choose(matches, selectors, true);
  if (!found) return null;
  const { texts, selector, index, passedOver, positional } = found;
  const text = texts[0];
  const matters = texts.length > 1 ? new Set(texts).size > 1 : !!passedOver && !passedOver.texts.includes(text);
  return { text, selector, candidateIndex: index, positional: !!positional, ambiguous: matters ? selector : null };
}

// The same shape waits.readList() gives, so row identity and page turns compare like with
// like: each column is read through whichever of its candidates matches the most.
function snapshotOf(rows, fields) {
  const columns = fields.map((selectors, f) => {
    let best = [];
    for (let c = 0; c < selectors.length && !(c && best.length >= rows.length); c += 1) {
      const values = rows.flatMap((row) => row.cells[f][c]);
      if (values.length > best.length) best = values;
    }
    return best;
  });
  return { count: rows.length, rows: rows.map((row) => row.text), columns };
}

// The cells still missing or blank, as [row, field, 'missing' | 'blank'].
function gaps(rows, fields) {
  const found = [];
  rows.forEach((row, r) => fields.forEach((selectors, f) => {
    const cell = choose(row.cells[f], selectors, false);
    if (!cell) found.push([r, f, 'missing']);
    else if (cell.texts[0] === '') found.push([r, f, 'blank']);
  }));
  return found;
}

// How long these gaps are worth waiting on while nothing about them changes. A column
// empty in every row is probably still loading and gets the full wait; scattered empty
// cells are usually just empty.
function patience(missing, rows, steps, { resolveWaitMs, settleTimeoutMs }) {
  return Math.max(0, ...steps.map((step, f) => {
    const own = missing.filter(([, field]) => field === f);
    if (!own.length) return 0;
    const full = step.timeoutMs ?? (own.some(([, , why]) => why === 'missing')
      ? resolveWaitMs : Math.min(FIELD_WAIT_MS, settleTimeoutMs));
    return own.length === rows.length ? full : Math.min(full, step.timeoutMs ?? LATER_FIELD_BUDGET_MS);
  }));
}

// Copies the list `locate()` resolves, once its cells have filled in.
//   atLeast  the row count seen while the list was settling; fewer is waited out
// Resolves { rows, snapshot, selector, shrank }, or null when the list cannot be copied.
async function copyList(locate, steps, { atLeast, quietMs, resolveWaitMs, settleTimeoutMs }) {
  const fields = steps.map(selectorsOf);
  const hold = Math.min(quietMs, DOM_QUIET_MS);
  const started = Date.now();
  // The last copy that had all its rows.
  let result = null;
  let signature = '';
  let since = started;
  // Cells that were missing or blank at some look.
  const lagging = new Set();
  for (;;) {
    let copy;
    try {
      const items = await locate();
      const rows = await items.locator.evaluateAll(copyInPage, { fields });
      if (rows === null) return null;
      copy = { rows, selector: items.selector };
    } catch (err) {
      // Mid re-render or mid navigation; past the full wait it is a real failure.
      if (Date.now() - started >= resolveWaitMs) throw err;
      await sleep(POLL_MS);
      continue;
    }
    const missing = gaps(copy.rows, fields);
    const short = copy.rows.length < atLeast;
    // A later look with rows gone does not replace one that had them, until it has lasted.
    if (!result || !short || result.rows.length < atLeast) result = copy;
    // What fills in while we watch must stop changing too. Other cells may go on ticking.
    const filled = [...lagging].map((key) => {
      const [r, f] = key.split(',');
      return copy.rows[r]?.cells[f];
    });
    const now = JSON.stringify([short && copy.rows.length, missing, filled]);
    if (now !== signature) {
      signature = now;
      since = Date.now();
    }
    const quietFor = Date.now() - since;
    if (!missing.length && !short && (!lagging.size || quietFor >= hold)) break;
    const limit = short ? resolveWaitMs : patience(missing, copy.rows, steps, { resolveWaitMs, settleTimeoutMs });
    // Gaps that keep moving would never run out of patience, so the whole wait is bounded.
    const spent = Date.now() - started >= Math.max(resolveWaitMs, settleTimeoutMs) * 2;
    if (spent || ((missing.length || short) && quietFor >= limit)) {
      result = copy;
      break;
    }
    for (const [r, f] of missing) lagging.add(`${r},${f}`);
    await sleep(POLL_MS);
  }
  return { ...result, snapshot: snapshotOf(result.rows, fields), shrank: result.rows.length < atLeast };
}

// The list as it stands this instant, in the shape of waits.readList(); null when it
// cannot be copied. One round trip, however many fields.
async function snapshotNow(itemsLocator, steps) {
  const fields = steps.map(selectorsOf);
  const rows = await itemsLocator.evaluateAll(copyInPage, { fields });
  return rows && snapshotOf(rows, fields);
}

module.exports = { readsOnly, copyList, readCell, selectorsOf, snapshotNow };
