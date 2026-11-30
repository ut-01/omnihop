// waits.js
//
// Everything replay waits on that Playwright's own auto-waiting cannot see: "has the
// page gone quiet after that action", "has this list finished rendering", "did the page
// actually turn". Nothing here logs or touches run stats - each function reports what
// happened and interpret.js decides whether that is a warning, an error or nothing.
const { sleep } = require('./log');
const { ACTIVITY_GRACE_MS } = require('./constants');

const TRACKED_REQUESTS = new Set(['xhr', 'fetch', 'document']);

// Deliberately narrow, and matched against a whole row: "Loading Dock Manager" is a job
// title, not a spinner.
const LOADING_TEXT = /^(loading( (data|results|items|rows|more))?|please wait|fetching( (data|results))?)\s*(\.+|…)?$/i;

const pollInterval = (quietMs) => Math.min(200, Math.max(50, Math.floor(quietMs / 3)));

// --- after an action ----------------------------------------------------------

// Counts in-flight requests per page. Listeners go on lazily, before the first action on
// a page, and come off again in dispose() - runFlow may be driving a caller-owned page.
function createActivityTracker() {
  const pages = new Map();

  function watch(page) {
    let state = pages.get(page);
    if (state) return state;
    state = { started: 0, inflight: new Map() };
    const onRequest = (request) => {
      if (!TRACKED_REQUESTS.has(request.resourceType())) return;
      state.started += 1;
      state.inflight.set(request, Date.now());
    };
    const onDone = (request) => state.inflight.delete(request);
    page.on('request', onRequest);
    page.on('requestfinished', onDone);
    page.on('requestfailed', onDone);
    state.detach = () => {
      page.off('request', onRequest);
      page.off('requestfinished', onDone);
      page.off('requestfailed', onDone);
    };
    pages.set(page, state);
    return state;
  }

  function dispose() {
    for (const state of pages.values()) state.detach();
    pages.clear();
  }

  return { watch, dispose };
}

// "List content steady" measured as the number of elements, not their text: a page with
// live-updating prices never has steady text, but rows arriving or leaving always move
// this number.
async function elementCount(page) {
  try {
    return await page.evaluate(() => document.getElementsByTagName('*').length);
  } catch {
    return null; // mid-navigation
  }
}

// Taken immediately before acting, so waitForQuiet can tell "this action did nothing
// observable" (return at once) from "something is happening" (wait it out).
async function markActivity(tracker, page) {
  const state = tracker.watch(page);
  return { state, started: state.started, count: await elementCount(page) };
}

async function waitForQuiet(page, mark, { quietMs, timeoutMs }) {
  const since = Date.now();
  // A request already older than the whole budget is a long-poll, not this action's work.
  const pending = () => [...mark.state.inflight.values()].filter((at) => at >= since - timeoutMs).length;

  await sleep(Math.min(ACTIVITY_GRACE_MS, quietMs));
  let count = await elementCount(page);
  if (mark.state.started === mark.started && !pending() && count !== null && count === mark.count) {
    return { quiet: true };
  }

  let last = count;
  let steadySince = Date.now();
  for (;;) {
    if (page.isClosed()) return { quiet: true };
    const busy = pending();
    const now = Date.now();
    if (busy || count === null || count !== last) {
      steadySince = now;
      last = count;
    } else if (now - steadySince >= quietMs) {
      return { quiet: true };
    }
    if (now - since >= timeoutMs) {
      return {
        quiet: false,
        waitedMs: now - since,
        reason: busy ? `${busy} request(s) still pending` : 'page content still changing',
      };
    }
    await sleep(50);
    count = await elementCount(page);
  }
}

// --- lists --------------------------------------------------------------------

const trimmed = async (locator) => (await locator.allInnerTexts()).map((t) => t.trim());

// One round trip per column. `rows` is each item's whole text; `columns[n]` is the n-th
// extract field's values across the list, read through whichever of its candidates
// matches the most rows - a text-based primary selector recorded on page 1 matches
// nothing on page 2, and the list is identified by values, not by how they were found.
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

// Which column identifies a row. Normally the first extracted field. It is passed over
// only when it cannot tell rows apart: mostly blank, a 1..N row counter that restarts on
// every page, or mostly repeated values while a later field is mostly distinct. null
// means "no usable field" - fall back to whole-row text.
function chooseIdentity({ count, columns }) {
  const filled = (i) => columns[i].filter(Boolean);
  const usable = columns.map((_, i) => i).filter((i) => filled(i).length >= Math.max(1, Math.ceil(count / 2)));
  const isCounter = (i) => count > 1 && filled(i).every((v, n) => v.replace(/[.)]$/, '') === String(n + 1));
  const isDistinct = (i) => new Set(filled(i)).size * 2 > filled(i).length;
  const candidates = usable.filter((i) => !isCounter(i));
  return candidates.find(isDistinct) ?? candidates[0] ?? usable[0] ?? null;
}

function identityKeys(snapshot, identity) {
  return identity === null ? snapshot.rows : (snapshot.columns[identity] || []);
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

// "Load More" appended to the list we already walked, as opposed to a new page that
// replaced it. With no identity field only the first row is compared, since later rows
// may legitimately change text (marked as read, expanded) once visited.
function isSameListExtended(previous, snapshot) {
  if (snapshot.count < previous.count) return false;
  const keys = identityKeys(snapshot, previous.identity);
  if (previous.identity === null) return keys.length > 0 && keys[0] === previous.keys[0];
  return previous.keys.length > 0 && previous.keys.every((key, i) => keys[i] === key);
}

// `read` resolves the list afresh and returns { items, snapshot }. The first call is
// allowed to throw (the list is not there at all); later ones are transient.
//
// Steady = not a placeholder, and either count and field values unchanged for quietMs, or
// the count alone unchanged for three times that (live data that never stops ticking).
// A count differing from the recorded one must hold twice as long: a short list still
// filling in, or a briefly duplicated one, both look "different from recording".
async function waitForSteadyList(read, { quietMs, timeoutMs, expectedCount }) {
  const signature = (s) => JSON.stringify([s.count, s.columns.length ? s.columns : s.rows]);
  const deadline = Date.now() + timeoutMs;
  let current = await read(true);
  let countSince = Date.now();
  let contentSince = countSince;

  for (;;) {
    await sleep(pollInterval(quietMs));
    let next = null;
    try { next = await read(false); } catch { /* mid re-render */ }
    const now = Date.now();
    if (!next) {
      countSince = now;
      contentSince = now;
    } else {
      if (next.snapshot.count !== current.snapshot.count) countSince = now;
      if (signature(next.snapshot) !== signature(current.snapshot)) contentSince = now;
      current = next;
      if (!isPlaceholder(current.snapshot)) {
        const odd = expectedCount && current.snapshot.count !== expectedCount;
        const need = odd ? quietMs * 2 : quietMs;
        if (now - contentSince >= need || now - countSince >= need * 3) return { ...current, steady: true };
      }
    }
    if (now >= deadline) return { ...current, steady: false };
  }
}

// `lists` is [{ read, previous: { identity, keys, count } }]. Resolves
//   'turned'    - some list shows rows it did not have before, steady for quietMs (or the
//                 budget ran out while it was still settling, or it emptied for good)
//   'unchanged' - no new rows ever showed up
async function waitForPageTurn(lists, { quietMs, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  const seen = lists.map(() => ({ value: null, since: 0, changed: false }));

  for (;;) {
    for (let i = 0; i < lists.length; i += 1) {
      const { read, previous } = lists[i];
      let snapshot = EMPTY_LIST;
      try { snapshot = await read(); } catch { /* mid navigation */ }
      const keys = identityKeys(snapshot, previous.identity);
      const fresh = !isPlaceholder(snapshot) && hasNewKeys(previous.keys, keys);
      seen[i].changed = fresh || (snapshot.count === 0 && previous.count > 0);
      const value = fresh ? JSON.stringify(keys) : null;
      if (value !== seen[i].value) {
        seen[i].value = value;
        seen[i].since = Date.now();
      } else if (value !== null && Date.now() - seen[i].since >= quietMs) {
        return 'turned';
      }
    }
    if (Date.now() >= deadline) return seen.some((s) => s.changed) ? 'turned' : 'unchanged';
    await sleep(pollInterval(quietMs));
  }
}

// --- waitFor ------------------------------------------------------------------

async function elementText(page, selector) {
  try {
    const locator = page.locator(selector).first();
    if ((await locator.count()) === 0) return null;
    return (await locator.innerText({ timeout: 1000 })).trim();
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
  createActivityTracker,
  markActivity,
  waitForQuiet,
  readList,
  isPlaceholder,
  chooseIdentity,
  identityKeys,
  isSameListExtended,
  waitForSteadyList,
  waitForPageTurn,
  elementText,
  waitForState,
};
