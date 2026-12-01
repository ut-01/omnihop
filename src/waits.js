// waits.js
//
// Everything replay waits on that Playwright's own auto-waiting cannot see: "has the
// page gone quiet after that action", "has this list finished rendering", "did the page
// actually turn", and the row identity the last two are judged by. Nothing here logs or
// touches run stats - each function reports what happened and interpret.js decides
// whether that is a warning, an error or nothing.
//
// Quiet windows come in three sizes. A page with xhr/fetch traffic gets the configured
// quietMs. A change with no request behind it is usually finished the moment it is seen,
// so it gets DOM_QUIET_MS; inside a single list item, ITEM_QUIET_MS.
const { shownText, shownTexts } = require('./shown-text');
const { sleep } = require('./log');
const { ACTIVITY_GRACE_MS, DOM_QUIET_MS, ITEM_QUIET_MS } = require('./constants');

const TRACKED_REQUESTS = new Set(['xhr', 'fetch', 'document']);

// Deliberately narrow, and matched against a whole row: "Loading Dock Manager" is a job
// title, not a spinner.
const LOADING_TEXT = /^(loading( (data|results|items|rows|more))?|please wait|fetching( (data|results))?)\s*(\.+|…)?$/i;

const pollInterval = (windowMs) => Math.min(200, Math.max(20, Math.floor(windowMs / 3)));

// --- request activity ---------------------------------------------------------

// Counts requests per page. Listeners go on lazily, before the first action on a page,
// and come off again in dispose() - runFlow may be driving a caller-owned page.
function createActivityTracker() {
  const pages = new Map();

  function watch(page) {
    let state = pages.get(page);
    if (state) return state;
    // `data` counts xhr/fetch only; `dataAtMark` is its value at the last action.
    state = { started: 0, data: 0, dataAtMark: 0, inflight: new Map(), crashed: false };
    const onRequest = (request) => {
      const type = request.resourceType();
      if (!TRACKED_REQUESTS.has(type)) return;
      state.started += 1;
      if (type !== 'document') state.data += 1;
      state.inflight.set(request, { at: Date.now(), data: type !== 'document' });
    };
    const onDone = (request) => state.inflight.delete(request);
    page.on('request', onRequest);
    page.on('requestfinished', onDone);
    page.on('requestfailed', onDone);
    const onCrash = () => { state.crashed = true; };
    page.on('crash', onCrash);
    state.detach = () => {
      page.off('crash', onCrash);
      page.off('request', onRequest);
      page.off('requestfinished', onDone);
      page.off('requestfailed', onDone);
    };
    pages.set(page, state);
    return state;
  }

  // Has the page asked its server for anything since the last action (or still is)?
  function fetching(page) {
    const state = watch(page);
    return state.data > state.dataAtMark || [...state.inflight.values()].some((r) => r.data);
  }

  // Is a request younger than maxAgeMs still in flight? An older one is a long poll.
  const loading = (page, maxAgeMs) => [...watch(page).inflight.values()]
    .some((r) => Date.now() - r.at < maxAgeMs);
  const crashed = (page) => watch(page).crashed;

  function dispose() {
    for (const state of pages.values()) state.detach();
    pages.clear();
  }

  return { watch, fetching, loading, crashed, dispose };
}

// --- after an action ----------------------------------------------------------

// "Content steady" measured as the number of elements, not their text: a page with
// live-updating prices never has steady text, but content arriving or leaving moves this
// number. `scope` narrows it to the item acted on, so churn elsewhere does not count.
async function elementCount(page, scope) {
  try {
    if (scope) return await scope.evaluate((el) => el.getElementsByTagName('*').length, null, { timeout: 200 });
    return await page.evaluate(() => document.getElementsByTagName('*').length);
  } catch {
    return null; // mid-navigation, or the item was replaced
  }
}

// Taken immediately before acting, so waitForQuiet can tell "this action did nothing
// observable" (return at once) from "something is happening" (wait it out).
async function markActivity(tracker, page, scope = null) {
  const state = tracker.watch(page);
  const count = await elementCount(page, scope);
  state.dataAtMark = state.data;
  return { state, scope, local: !!scope, at: Date.now(), started: state.started, count };
}

async function waitForQuiet(page, mark, { quietMs, timeoutMs }) {
  const since = Date.now();
  const { state, local } = mark;
  // Only requests this action could have caused: a long-poll already open is not one.
  const pending = () => [...state.inflight.values()].filter((r) => r.at >= mark.at - ACTIVITY_GRACE_MS).length;
  let { scope } = mark;
  const measure = async () => {
    const count = await elementCount(page, scope);
    if (count !== null || !scope) return count;
    scope = null; // the item is gone: judge by the whole page from here on
    return elementCount(page, null);
  };

  await sleep(Math.min(local ? ITEM_QUIET_MS : ACTIVITY_GRACE_MS, quietMs));
  let count = await measure();
  if (state.started === mark.started && !pending() && count !== null && count === mark.count && scope === mark.scope) {
    return { quiet: true };
  }

  let steadySince = Date.now();
  for (;;) {
    if (page.isClosed()) return { quiet: true };
    const window = state.data > state.dataAtMark ? quietMs
      : Math.min(quietMs, local ? ITEM_QUIET_MS : DOM_QUIET_MS);
    await sleep(Math.min(50, window));
    const next = await measure();
    const busy = pending();
    const now = Date.now();
    if (busy || next === null || next !== count) {
      steadySince = now;
      count = next;
    } else if (now - steadySince >= window) {
      return { quiet: true };
    }
    if (now - since >= timeoutMs) {
      return {
        quiet: false,
        waitedMs: now - since,
        reason: busy ? `${busy} request(s) still pending` : 'page content still changing',
      };
    }
  }
}

// --- lists --------------------------------------------------------------------

const trimmed = shownTexts;

// One round trip per column. `rows` is each item's whole text; `columns[n]` is the n-th
// extract field's values across the list, read through whichever of its candidates
// matches the most rows - a text-based primary selector recorded on page 1 matches
// nothing on page 2, and rows are identified by values, not by how they were found.
async function readList(itemsLocator, fieldSteps) {
  const rows = await trimmed(itemsLocator);
  const columns = [];
  for (const step of fieldSteps) {
    const selectors = step.relativeSelectors?.length ? step.relativeSelectors : [''];
    let best = [];
    for (const selector of selectors) {
      let values = [];
      try {
        values = selector === '' ? rows : await trimmed(itemsLocator.locator(selector));
      } catch { /* invalid or detached candidate: try the next */ }
      if (values.length > best.length) best = values;
      if (best.length >= rows.length) break;
    }
    columns.push(best);
  }
  return { count: rows.length, rows, columns };
}

const EMPTY_LIST = Object.freeze({ count: 0, rows: [], columns: [] });

// Skeleton rows (all blank) or "Loading..." rows. A list with no text anywhere and no
// fields to read (an image grid with only clicks) is not treated as a placeholder.
function isPlaceholder({ count, rows, columns }) {
  if (!count) return false;
  if (!rows.every((text) => !text || LOADING_TEXT.test(text))) return false;
  return columns.length > 0 || rows.some(Boolean);
}

// `read` resolves the list afresh and returns { items, snapshot }. The first call is
// allowed to throw (the list is not there at all); later ones are transient.
//
// Steady = not a placeholder, and either count and field values unchanged for the quiet
// window, or the count alone unchanged for three times that (live data that never stops
// ticking). A list SHORTER than expected - than recorded, or than the previous page when
// nothing was recorded - is probably still filling in, so it must hold for three times
// quietMs; one longer than recorded for twice the window.
//
// `known` is the snapshot a page turn has just watched hold steady: reading the same
// thing again needs no second wait.
async function waitForSteadyList(read, { quietMs, timeoutMs, expectedCount, usualCount, window, known, observe }) {
  const signature = (s) => JSON.stringify([s.count, s.columns.length ? s.columns : s.rows]);
  const deadline = Date.now() + timeoutMs;
  let current = await read(true);
  const short = (s) => s.count < (expectedCount || usualCount || 0);
  if (known && !short(current.snapshot) && signature(known) === signature(current.snapshot)) {
    return { ...current, steady: true };
  }
  let countSince = Date.now();
  let contentSince = countSince;

  for (;;) {
    await sleep(pollInterval(window()));
    let next = null;
    try { next = await read(false); } catch { /* mid re-render */ }
    const now = Date.now();
    if (!next) {
      countSince = now;
      contentSince = now;
    } else {
      if (next.snapshot.count !== current.snapshot.count) countSince = now;
      if (signature(next.snapshot) !== signature(current.snapshot)) contentSince = now;
      observe?.(current.snapshot, next.snapshot);
      current = next;
      const { snapshot } = current;
      if (!isPlaceholder(snapshot)) {
        let need = window();
        if (expectedCount && snapshot.count > expectedCount) need *= 2;
        if (short(snapshot)) need = quietMs * 3;
        if (now - contentSince >= need || now - countSince >= need * 3) return { ...current, steady: true };
      }
    }
    if (now >= deadline) return { ...current, steady: false };
  }
}

// --- row identity -------------------------------------------------------------

// "3 days ago", "just now", "· 5m": written (or rewritten) as time passes without the row
// changing, so identity ignores it, separator and all.
const RELATIVE_AGE = /\s*[·•|(–-]?\s*(\b\d+\s*[a-z]+\s+ago\b|\bjust now\b|(?<=[·•|(]\s*)\d+\s?[smhdw]\b)\)?/gi;
const normalize = (value) => (value || '').replace(RELATIVE_AGE, '').trim();
// Prices, counts, percentages, bare ages: the values that tick.
const isNumberLike = (value) => !normalize(value) || /^[^\p{L}]*\d[^\p{L}]*(%|[kmb])?$/iu.test(normalize(value));

const aligned = (snapshot, i) => snapshot.columns[i]?.length === snapshot.count;
const isNumericColumn = (snapshot, i) => snapshot.columns[i].filter(Boolean).every(isNumberLike);
const mostlyDistinct = (keys) => new Set(keys.filter(Boolean)).size * 2 > keys.filter(Boolean).length;
// A row number that reads 1..N restarts on every page, so it identifies nothing.
const isCounter = (values) => values.length > 1 && values.every((v, n) => v.replace(/[.)]$/, '') === String(n + 1));

// The columns that changed although these are visibly the same rows: another column that
// tells rows apart reads exactly as before, row for row. A text column is only distrusted
// on the evidence of another text column. `appended` also compares a list that grew,
// over the rows it had before.
function changedColumns(before, after, { appended = false } = {}) {
  const sameShape = appended ? after.count > before.count : after.count === before.count;
  if (!before.count || !sameShape) return [];
  const usable = before.columns.map((_, i) => i).filter((i) => aligned(before, i) && aligned(after, i));
  const same = (i) => before.columns[i].every((value, row) => value === after.columns[i][row]);
  const anchors = usable.filter((i) => same(i) && mostlyDistinct(before.columns[i]) && !isCounter(before.columns[i]));
  if (!anchors.length) return [];
  const textAnchor = anchors.some((i) => !isNumericColumn(before, i));
  return usable.filter((i) => !same(i) && (textAnchor || isNumericColumn(before, i)));
}

// For two reads with no page turn between them: whatever changed is live data.
function observeVolatile(before, after, volatile, options) {
  for (const i of changedColumns(before, after, options)) volatile.add(i);
}

// The columns that identify a row when comparing two reads of a list: every field present
// exactly once per row in both and not volatile - text ones if they tell rows apart,
// else with the numeric ones added. Empty when no field does, which means "use the whole
// row text".
function identityColumns(before, after, volatile) {
  const usable = before.columns.map((_, i) => i).filter((i) => !volatile.has(i)
    && aligned(before, i) && (!after?.count || aligned(after, i))
    && before.columns[i].some(Boolean) && !isCounter(before.columns[i]));
  const text = usable.filter((i) => !isNumericColumn(before, i));
  for (const set of [text, usable]) {
    if (set.length && mostlyDistinct(rowKeys(before, set))) return set;
  }
  return [];
}

function rowKeys(snapshot, columns) {
  if (!columns.length) return snapshot.rows.map(normalize);
  return Array.from({ length: snapshot.count }, (_, row) => {
    const values = columns.map((i) => normalize(snapshot.columns[i][row]));
    return values.some(Boolean) ? values.join('\u0001') : '';
  });
}

// Is there a row in `after` that was not in `before`? Counted as a multiset, so a live
// table that merely re-sorts itself, or drops a row, has not turned the page.
function hasNewKeys(before, after) {
  const remaining = new Map();
  for (const key of before) remaining.set(key, (remaining.get(key) || 0) + 1);
  return after.some((key) => {
    if (!key) return false;
    const left = remaining.get(key) || 0;
    remaining.set(key, left - 1);
    return left <= 0;
  });
}

// Which rows of `current` still need reading, given the rows of `previous` already read.
//
//   resumed   at least half the old rows are recognised ("Load More", an infinite or
//             windowed list): read only the unrecognised ones. An old row that changed in
//             place - unrecognised, sitting where its neighbours say it should - counts
//             as read (`changed`).
//   restarted otherwise this is a new page: read everything. `suspicious` when it does
//             not look like one (some rows repeat, or the list only grew).
function resumeList(previous, current, volatile) {
  observeVolatile(previous, current, volatile, { appended: true });
  const columns = identityColumns(previous, current, volatile);
  const before = rowKeys(previous, columns);
  const after = rowKeys(current, columns);
  const waiting = new Map();
  before.forEach((key, j) => waiting.set(key, [...(waiting.get(key) || []), j]));
  const matchOf = after.map((key) => waiting.get(key)?.shift());
  const matched = matchOf.filter((j) => j !== undefined).length;
  const all = after.map((_, i) => i);

  if (!matched || matched * 2 < before.length) {
    const hadText = before.some(Boolean);
    return { unseen: all, resumed: false, changed: 0, suspicious: hadText && (matched > 0 || current.count > previous.count) };
  }

  const newIndexOf = new Map();
  matchOf.forEach((j, i) => { if (j !== undefined) newIndexOf.set(j, i); });
  const matchedOld = [...newIndexOf.keys()].sort((a, b) => a - b);
  const changed = new Set();
  for (let j = 0; j < before.length; j += 1) {
    if (newIndexOf.has(j)) continue;
    const anchor = [...matchedOld].reverse().find((k) => k < j) ?? matchedOld.find((k) => k > j);
    const i = newIndexOf.get(anchor) + (j - anchor);
    if (i >= 0 && i < after.length && matchOf[i] === undefined) changed.add(i);
  }
  return {
    unseen: all.filter((i) => matchOf[i] === undefined && !changed.has(i)),
    resumed: true,
    changed: changed.size,
    suspicious: false,
  };
}

// --- page turns ---------------------------------------------------------------

// `lists` is [{ read, previous: snapshot, volatile }]. A list has turned once it shows
// rows it did not have before AND those rows hold steady for the quiet window - values
// that never hold still are live data, not a new page. A list that empties and stays
// empty has also turned.
//
// Resolves { turned, snapshots } where snapshots[i] is the steady new read of list i.
async function waitForPageTurn(lists, { timeoutMs, window }) {
  const deadline = Date.now() + timeoutMs;
  const seen = lists.map(({ previous }) => ({
    value: null, since: 0, last: previous, snapshot: null, changes: new Map(),
  }));

  for (;;) {
    for (let i = 0; i < lists.length; i += 1) {
      const { read, previous, volatile } = lists[i];
      const state = seen[i];
      let snapshot = EMPTY_LIST;
      try { snapshot = await read(); } catch { /* mid navigation, or no rows at all */ }
      for (const column of changedColumns(state.last, snapshot)) {
        state.changes.set(column, (state.changes.get(column) || 0) + 1);
        if (state.changes.get(column) > 1) volatile.add(column);
      }
      state.last = snapshot;

      let value = null;
      if (snapshot.count === 0) {
        value = 'emptied';
      } else if (!isPlaceholder(snapshot)) {
        const columns = identityColumns(previous, snapshot, volatile);
        const keys = rowKeys(snapshot, columns);
        if (hasNewKeys(rowKeys(previous, columns), keys)) value = JSON.stringify(keys);
      }
      if (value !== state.value) {
        state.value = value;
        state.since = Date.now();
      }
      state.snapshot = snapshot;
    }

    const now = Date.now();
    const held = (state) => state.value !== null && now - state.since >= window();
    // An empty list may just be between two pages, so it only counts once time is up.
    const turned = seen.some((s) => held(s) && s.value !== 'emptied');
    if (turned || now >= deadline) {
      return { turned: turned || seen.some(held), snapshots: seen.map((s) => s.snapshot) };
    }
    await sleep(pollInterval(window()));
  }
}

// --- waitFor ------------------------------------------------------------------

async function elementText(page, selector) {
  try {
    const locator = page.locator(selector).first();
    if ((await locator.count()) === 0) return null;
    return await shownText(locator, { timeout: 1000 });
  } catch {
    return undefined; // could not be read this time; not evidence of anything
  }
}

// True once `selector` reaches `state`, false if timeoutMs passes first. `before` is the
// text captured ahead of the action, for "changed"; the new text must hold for two reads
// so a half-rendered flash does not count.
async function waitForState(page, { selector, state, before }, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let pending;
  for (;;) {
    if (state === 'changed') {
      const now = await elementText(page, selector);
      if (now !== undefined && now !== before) {
        if (now === pending) return true;
        pending = now;
      } else {
        pending = undefined;
      }
    } else {
      try {
        const visible = await page.locator(selector).locator('visible=true').count();
        if (state === 'visible' ? visible > 0 : visible === 0) return true;
      } catch { /* mid navigation */ }
    }
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
}

module.exports = {
  identityColumns,
  rowKeys,
  createActivityTracker,
  markActivity,
  waitForQuiet,
  readList,
  isPlaceholder,
  observeVolatile,
  resumeList,
  waitForSteadyList,
  waitForPageTurn,
  elementText,
  waitForState,
};
