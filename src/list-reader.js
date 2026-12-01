// list-reader.js - the one way a list is read: every row, or a reason why not.
//
//   look      all rows and their fields captured by one script, so a list that re-sorts or
//             re-renders meanwhile cannot put one row's value beside another's name
//   readList  looks until the list is provably done: not loading, nothing being fetched,
//             as many rows as the page says it shows, and late cells filled in
//   readAll   readList, then scrolls: rows that appear only on scrolling are loaded, and a
//             list that keeps only the visible rows in the page is collected window by window
//   pinRow    finds one particular row again, for lists that click inside each row
//
// How a field's candidates are chosen is the same rule as candidates.resolve()'s for reads.
const { isPositional } = require('./generalize');
const { inPage: shownInPage } = require('./shown-text');
const waits = require('./waits');
const { sleep } = require('./log');
const {
  DOM_QUIET_MS, FIELD_WAIT_MS, LATER_FIELD_WAIT_MS, MAX_SCROLLS, ROW_MARK,
} = require('./constants');

const POLL_MS = 100;
// How long a row that is not where it was is given before it is looked for by less.
const RELOOK_MS = 1000;
// How many requests to one address are waited for while the list does not change.
const SERIES_LIMIT = 5;

const selectorsOf = (step) => (step.relativeSelectors?.length ? step.relativeSelectors : ['']);

const incomplete = (message) => Object.assign(new Error(message), { code: 'LIST_INCOMPLETE' });

// --- one look -------------------------------------------------------------------

// querySelectorAll lets elements outside the row satisfy the start of a selector;
// Playwright's scoped query does not. ":scope " in front of each alternative gives
// Playwright's meaning.
function scoped(selector) {
  const parts = [];
  let depth = 0;
  let quote = '';
  let from = 0;
  for (let i = 0; i < selector.length; i += 1) {
    const char = selector[i];
    if (char === '\\') i += 1;
    else if (quote) { if (char === quote) quote = ''; }
    else if (char === '"' || char === "'") quote = char;
    else if (char === '(' || char === '[') depth += 1;
    else if (char === ')' || char === ']') depth -= 1;
    else if (char === ',' && !depth) { parts.push(selector.slice(from, i)); from = i + 1; }
  }
  parts.push(selector.slice(from));
  return parts.map((part) => part.trim())
    .map((part) => (part.startsWith(':scope') ? part : `:scope ${part}`)).join(', ');
}

// Runs in the page: which of these can querySelectorAll answer?
function queryable(selectors) {
  const nothing = document.createDocumentFragment();
  return selectors.map((selector) => {
    try { nothing.querySelector(selector); return true; } catch { return false; }
  });
}

// Runs in the page: what scrolls this list, and which way. `box` is null when it is the
// page itself. With `own`, only a box inside the enclosing row counts (a nested list).
function scrollerOf(items, mark, own) {
  const up = (node) => node.parentNode || node.host;
  const [a, b] = items.slice(0, 2).map((item) => item.getBoundingClientRect());
  const sideways = !!b && b.left > a.left + 1 && Math.abs(b.top - a.top) < 2;
  const scrolls = (value) => /auto|scroll|overlay/.test(value);
  for (let node = items[0] && up(items[0]); node; node = up(node)) {
    if (node.nodeType !== 1 || node === document.documentElement || node === document.body) continue;
    if (own && node.hasAttribute(mark)) return { box: null, axis: 'y', none: true };
    const style = getComputedStyle(node);
    if (sideways && node.scrollWidth > node.clientWidth + 1 && scrolls(style.overflowX)) return { box: node, axis: 'x' };
    if (node.scrollHeight > node.clientHeight + 1 && scrolls(style.overflowY)) return { box: node, axis: 'y' };
  }
  const page = document.scrollingElement || document.documentElement;
  const wide = sideways && page.scrollWidth > window.innerWidth + 1 && page.scrollHeight <= window.innerHeight + 1;
  return { box: null, axis: wide ? 'x' : 'y', none: !!own };
}

// A row's place in the whole scrolled content, however far it is scrolled right now.
function placeOf(item, { box, axis }) {
  const rect = item.getBoundingClientRect();
  const x = axis === 'x';
  const start = x ? 'left' : 'top';
  const scrolled = box ? box[x ? 'scrollLeft' : 'scrollTop'] - box.getBoundingClientRect()[start]
    : window[x ? 'scrollX' : 'scrollY'];
  return { pos: rect[start] + scrolled, cross: x ? rect.top : rect.left };
}

// Runs in the page, all in one turn. `fields[f][c]` says how to find candidate c of field
// f: { self }, { css } or { elements } already found by Playwright.
function captureRows(items, { fields, mark }, shown, scrollerOf, placeOf) {
  const up = (node) => node.parentNode || node.host;
  if (fields.some((field) => field.some((spec) => spec.css))
    && items.some((item) => item.shadowRoot || Array.from(item.querySelectorAll('*')).some((el) => el.shadowRoot))) {
    return { shadow: true };
  }
  const scroller = scrollerOf(items, mark);
  // Lists that draw only some rows usually number them.
  const INDEXES = ['data-index', 'data-item-index', 'data-row-index', 'row-index', 'aria-rowindex', 'aria-posinset'];
  const numbered = INDEXES.find((name) => items.every((item) => /^\d+$/.test(item.getAttribute(name) ?? '')));
  const rows = items.map((item) => ({
    text: shown(item).trim(),
    ...placeOf(item, scroller),
    ...(numbered && { index: Number(item.getAttribute(numbered)) }),
    mark: item.getAttribute(mark),
    original: item.hasAttribute(`${mark}-first`),
    cells: fields.map((field) => field.map(() => [])),
  }));
  const rowOf = new Map(items.map((item, r) => [item, r]));
  for (let f = 0; f < fields.length; f += 1) {
    for (let c = 0; c < fields[f].length; c += 1) {
      const spec = fields[f][c];
      if (spec.elements) {
        for (const el of spec.elements) {
          let node = up(el);
          while (node && !rowOf.has(node)) node = up(node);
          // Found a moment ago and gone now: this look is no good.
          if (!el.isConnected || !node) return { stale: true };
          rows[rowOf.get(node)].cells[f][c].push(shown(el).trim());
        }
      } else {
        items.forEach((item, r) => {
          const matches = spec.self ? [item] : Array.from(item.querySelectorAll(spec.css));
          rows[r].cells[f][c] = matches.map((el) => shown(el).trim());
        });
      }
    }
  }
  let busy = items.some((item) => item.getAttribute('aria-busy') === 'true');
  for (let node = items[0]; node && !busy; node = up(node)) {
    busy = node.nodeType === 1 && node.getAttribute('aria-busy') === 'true';
  }
  return { rows, busy };
}

// One self-contained function for the page.
// eslint-disable-next-line no-new-func
const captureInPage = new Function('items', 'args', `return (${captureRows})(items, args, ${shownInPage}, ${scrollerOf}, ${placeOf});`);

// What is needed to look at a list repeatedly. `locate()` resolves its items afresh.
function listSource(page, locate, fieldSteps) {
  return { page, locate, fields: fieldSteps.map(selectorsOf), steps: fieldSteps, kinds: null };
}

// Everything about the list at one instant; null if it changed too fast to be captured.
//
// A candidate only Playwright understands has to be looked up first and read second, which
// a list that re-renders in between defeats. So it is looked up only when some row is not
// already decided by an earlier candidate.
async function capture(source, itemsLocator, wanted = new Set()) {
  if (!source.kinds) {
    const flat = source.fields.flat();
    const answers = await source.page.evaluate(queryable, flat.map((s) => (s ? scoped(s) : '*')));
    source.kinds = new Map(flat.map((s, i) => [s, answers[i]]));
  }
  const handles = [];
  try {
    const fields = [];
    const skipped = [];
    for (const [f, selectors] of source.fields.entries()) {
      const field = [];
      for (const [c, selector] of selectors.entries()) {
        if (!selector) field.push({ self: true });
        else if (source.kinds.get(selector) && !source.shadow) field.push({ css: scoped(selector) });
        else if (!wanted.has(`${f},${c}`)) {
          skipped.push([f, c]);
          field.push({ elements: [] });
        } else {
          let elements = [];
          try {
            elements = await itemsLocator.locator(selector).elementHandles();
          } catch (err) {
            // A candidate Playwright cannot parse matches nothing, as in resolve().
            if (!/selector|Unexpected token|Unknown engine/i.test(err.message)) throw err;
          }
          handles.push(...elements);
          field.push({ elements });
        }
      }
      fields.push(field);
    }
    const result = await itemsLocator.evaluateAll(captureInPage, { fields, mark: ROW_MARK });
    if (result.shadow) {
      source.shadow = true;
      return await capture(source, itemsLocator);
    }
    if (result.stale) return null;
    const needed = skipped.filter(([f, c]) => result.rows.some((row) => {
      const cell = choose(row.cells[f], source.fields[f], false);
      return !cell || cell.index > c || cell.texts.length > 1;
    }));
    if (!needed.length) return result;
    return await capture(source, itemsLocator, new Set([...wanted, ...needed.map(String)]));
  } finally {
    await Promise.all(handles.map((h) => h.dispose().catch(() => {})));
  }
}

async function look(source, { first = false } = {}) {
  const items = await source.locate(first);
  const seen = await capture(source, items.locator);
  return seen && { ...seen, items, selector: items.selector };
}

// --- reading what was captured ----------------------------------------------------

// The candidate a field is read from: the first unique one that does not go by position,
// else the first ambiguous one, and a positional fallback only when `last` says the
// waiting is over. null when nothing is usable.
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

// The shape row identity and page turns compare: each column is read through whichever of
// its candidates matches the most rows.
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

// The list as it stands, for page-turn checks. Throws if it cannot be captured.
async function snapshotNow(source) {
  const seen = await look(source);
  if (!seen) throw new Error('the list changed while being looked at');
  return snapshotOf(seen.rows, source.fields);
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

// How long gaps are worth waiting on after the last one of them was filled.
function patience(missing, steps, {
  resolveWaitMs, settleTimeoutMs, cellWaitMs, absent,
}) {
  return Math.max(0, ...missing.filter(([, f]) => !absent?.has(f)).map(([, f, why]) => cellWaitMs ?? steps[f].timeoutMs
    ?? (why === 'missing' ? resolveWaitMs : Math.min(FIELD_WAIT_MS, settleTimeoutMs))));
}

// "Showing 1-50 of 200", "Results 26 to 50 of 90", "1–25 of 80 items".
const NUMBER = '(\\d[\\d,]{0,15})';
const RANGE = `${NUMBER}\\s{0,4}(?:-|–|—|to)\\s{0,4}${NUMBER}\\s{1,4}of\\s{1,4}(?:about\\s{1,4}|over\\s{1,4})?${NUMBER}`;
const WORDS = '(?:showing|displaying|viewing|results?|entries|items|records|rows)';
// How far above the list such a line is looked for.
const STATED_LEVELS = 4;

function parseStated(text) {
  const found = new Map();
  for (const pattern of [`${WORDS}\\b[^\\d\\n]{0,15}${RANGE}`, `${RANGE}\\s{1,4}${WORDS}\\b`]) {
    for (const match of text.matchAll(new RegExp(pattern, 'gi'))) {
      const [from, to, total] = match.slice(1, 4).map((n) => Number(n.replace(/,/g, '')));
      if (from >= 1 && from <= to && to <= total) found.set(`${from}-${to}`, { rows: to - from + 1, said: match[0] });
    }
  }
  return [...found.values()];
}

// Runs in the page: the text around the list, nearest first, each with the sizes of the
// other lists found there.
function textAround(items, levels) {
  const own = items[0]?.parentElement;
  const around = [];
  for (let node = own; node && around.length < levels; node = node.parentElement) {
    const others = Array.from(node.querySelectorAll('*'))
      .filter((el) => el.childElementCount > 1 && !el.contains(own) && !own.contains(el))
      .map((el) => el.childElementCount);
    around.push({ text: node.innerText ?? '', others });
  }
  return around;
}

// How many rows the page says this list is showing; null unless the nearest text around the
// list that says anything says exactly one such thing.
async function statedRows(items) {
  const around = await items.evaluateAll(textAround, STATED_LEVELS).catch(() => []);
  for (const { text, others } of around) {
    const found = parseStated(text);
    if (!found.length) continue;
    // A line that counts exactly what another list there holds is about that list.
    return found.length === 1 && !others.includes(found[0].rows) ? found[0] : null;
  }
  return null;
}

const statedShortfall = (says, count) => `the page says "${says.said}" but the list has ${count} row(s) - if that line `
  + 'is about something else, add "statedCount": "ignore" to this foreach';

// --- reading a list until it is done ------------------------------------------------

// Looks at the list until it is done, and resolves { rows, snapshot, items, selector }.
// Throws LIST_INCOMPLETE when time runs out while something says it is not.
//
// Done means: not a placeholder, not marked busy, no data request pending, at least as many
// rows as the page says it shows, the count (or the count and values) unchanged for the
// quiet window, and missing or blank cells either filled or given up on. Waiting for cells
// is measured from the last one that filled, so a table filling slowly is waited out.
//
//   expectedCount, usualCount  a list shorter than these holds for three quiet windows
//   known                      a snapshot a page turn has just watched hold steady
//   fetching()                 the data requests still on their way, as { at, address }
//   stated                     false to ignore "Showing 1-50 of 200"
async function readList(source, {
  quietMs, resolveWaitMs, settleTimeoutMs, timeoutMs = settleTimeoutMs, window = () => quietMs,
  expectedCount, usualCount, known, observe, fetching = () => [], stated = true, cellWaitMs, absent,
}) {
  const signature = (s) => JSON.stringify([s.count, s.columns.length ? s.columns : s.rows]);
  const hold = Math.min(quietMs, DOM_QUIET_MS);
  const deadline = Date.now() + timeoutMs;
  const lagging = new Set();
  let current = null;
  let countSince = Date.now();
  let contentSince = countSince;
  let filledSince = countSince;
  let fewest = Infinity;
  // The count when the list first looked finished: fewer rows afterwards is a loss.
  let settledCount = 0;
  // The requests waited for since the count last changed, by address, and when one was
  // last seen: what it brings, or the next request, needs a moment to show.
  let awaited = new Map();
  let answeredAt = 0;

  for (let first = true; ; first = false) {
    let pending = false;
    let next = null;
    try {
      next = await look(source, { first });
    } catch (err) {
      // The first look may fail outright: the list is not there at all.
      if (first || Date.now() >= deadline + resolveWaitMs) throw err;
    }
    const now = Date.now();
    let why = 'it kept changing too fast to be read';
    if (!next) {
      countSince = now;
      contentSince = now;
    } else {
      next.snapshot = snapshotOf(next.rows, source.fields);
      const { snapshot } = next;
      if (current) {
        if (snapshot.count !== current.snapshot.count) {
          countSince = now;
          fewest = Infinity;
          awaited = new Map();
        }
        if (signature(snapshot) !== signature(current.snapshot)) contentSince = now;
        observe?.(current.snapshot, snapshot);
      }
      current = next;
      const missing = gaps(next.rows, source.fields);
      if (missing.length < fewest) {
        fewest = missing.length;
        filledSince = now;
      }
      const short = snapshot.count < (expectedCount || usualCount || 0);
      let need = window();
      if (expectedCount && snapshot.count > expectedCount) need *= 2;
      if (short) need = quietMs * 3;
      // What the page first asks for after the list has held still (analytics, polls) is
      // not what the list is waiting for - unless it is the next of a series it was
      // waiting for, such as page 3 after page 2. A series that never changes the list is
      // polling.
      pending = false;
      for (const request of fetching()) {
        const series = awaited.get(request.address);
        if (request.at > countSince + need && !(series && (series.has(request) || series.size < SERIES_LIMIT))) continue;
        awaited.set(request.address, (series ?? new Set()).add(request));
        pending = true;
      }
      if (pending) answeredAt = now;
      let blocker = null;
      if (waits.isPlaceholder(snapshot)) blocker = 'it still shows a loading placeholder';
      else if (next.busy) blocker = 'the page still marks it as busy';
      else if (pending) blocker = 'the page is still waiting for data';
      const unchanged = known && !short && signature(known) === signature(snapshot);
      const steady = now - answeredAt >= need
        && (unchanged || (!first && (now - contentSince >= need || now - countSince >= need * 3)));
      if (!blocker && steady && stated) {
        const says = await statedRows(next.items.locator);
        if (says && snapshot.count < says.rows) blocker = statedShortfall(says, snapshot.count);
      }
      const filled = missing.length
        ? now - filledSince >= patience(missing, source.steps, {
          resolveWaitMs, settleTimeoutMs, cellWaitMs, absent,
        })
        : !lagging.size || now - filledSince >= hold;
      if (!blocker && steady) {
        settledCount ||= snapshot.count;
        if (filled) {
          if (snapshot.count < settledCount) {
            throw incomplete(`the list went from ${settledCount} to ${snapshot.count} row(s) while being read`);
          }
          return next;
        }
      }
      for (const [r, f] of missing) lagging.add(`${r},${f}`);
      // Cells still arriving are worth waiting for past the deadline: there are only so
      // many of them.
      why = blocker ?? (now - countSince < need || now - answeredAt < need ? 'rows were still arriving' : null);
      if (now >= deadline && !why && filled) return next;
    }
    // A request still young at the deadline is waited out: it ends, or it grows old enough
    // to count as a long poll.
    if (now >= deadline && why && !(pending && why === 'the page is still waiting for data')) {
      throw incomplete(`the list was not complete after ${timeoutMs}ms: ${why}. `
        + 'Raise this step\'s "timeoutMs" or timeouts.settleMs if it only needs longer');
    }
    await sleep(waits.pollInterval(window()));
  }
}

// --- scrolling ------------------------------------------------------------------

// Runs in the page, on the items. `to` is 'here' (do not move), 'start', 'last' (bring the
// last row up), 'bottom', a position, or { by: share of the visible size }.
function scrollList(items, { to, mark, own }, scrollerOf) {
  const { box, axis, none } = scrollerOf(items, mark, own);
  const x = axis === 'x';
  const target = box || document.scrollingElement || document.documentElement;
  const at = () => (x ? target.scrollLeft : target.scrollTop);
  const was = at();
  let view = x ? window.innerWidth : window.innerHeight;
  if (box) view = x ? box.clientWidth : box.clientHeight;
  const size = x ? target.scrollWidth : target.scrollHeight;
  const go = (value) => target.scrollTo({ [x ? 'left' : 'top']: value, behavior: 'instant' });
  if (!none) {
    if (to === 'start') go(0);
    else if (to === 'bottom') go(size);
    else if (to === 'last') {
      // On a whole page the last row is brought up, so that a footer is not jumped to.
      if (box) go(size);
      else items[items.length - 1]?.scrollIntoView({ block: 'start', inline: 'start', behavior: 'instant' });
    } else if (typeof to === 'number') go(to);
    else if (to.by) go(was + view * to.by);
  }
  return { was, view, moved: Math.abs(at() - was) > 1, atEnd: at() + view >= size - 2 };
}

// eslint-disable-next-line no-new-func
const scrollInPage = new Function('items', 'args', `return (${scrollList})(items, args, ${scrollerOf});`);

// Runs in the page: remembers the row elements, to tell later whether the page let go of
// any of them or put another row into one.
function rememberRows(items, args, shown, scrollerOf, placeOf) {
  const scroller = scrollerOf(items, args.mark);
  window.__omnihopSeen = items.map((el) => ({ el, text: shown(el).trim(), pos: placeOf(el, scroller).pos }));
}

function recheckRows(items, args, shown, scrollerOf, placeOf) {
  const scroller = scrollerOf(items, args.mark);
  const seen = window.__omnihopSeen || [];
  const now = items.map((el) => placeOf(el, scroller).pos);
  return {
    // Gone, or the same element showing something else somewhere else.
    replaced: seen.some(({ el, text, pos }) => !el.isConnected
      || (shown(el).trim() !== text && Math.abs(placeOf(el, scroller).pos - pos) > 2)),
    vacated: seen.some(({ pos }) => !now.some((value) => Math.abs(value - pos) <= 2)),
    more: items.length > seen.length,
  };
}

/* eslint-disable no-new-func */
const rememberInPage = new Function('items', 'args', `return (${rememberRows})(items, args, ${shownInPage}, ${scrollerOf}, ${placeOf});`);
const recheckInPage = new Function('items', 'args', `return (${recheckRows})(items, args, ${shownInPage}, ${scrollerOf}, ${placeOf});`);
/* eslint-enable no-new-func */

const SAME_PLACE = 2;
const samePlace = (a, b) => Math.abs(a.pos - b.pos) <= SAME_PLACE && Math.abs(a.cross - b.cross) <= SAME_PLACE;
const numbered = (rows) => rows.every((row) => row.index !== undefined);
const inOrder = (rows) => [...rows].sort(numbered(rows)
  ? (a, b) => a.index - b.index
  : (a, b) => a.pos - b.pos || a.cross - b.cross);

// Adds one window of a windowed list to what has been collected, or null when there is no
// certain place for it: rows were skipped, or look-alikes allow more than one.
//
// Numbered rows are joined by number. Others must overlap the rows before them in exactly
// one way: by text and place, else by text alone, else (values that tick) by place alone.
function mergeWindow(collected, view) {
  if (!collected.length) return view;
  const merged = joinWindow(collected, view);
  if (merged || view.length < 2) return merged;
  // A row that stays pinned to the top of every window (a header among the rows) is one
  // already collected: leaving it out loses nothing.
  const [head, ...rest] = view;
  const known = (rows) => rows.filter((row) => row.text === head.text).length === 1;
  return known(collected) && known(view) ? mergeWindow(collected, rest) : null;
}

function joinWindow(collected, view) {
  if (numbered(collected) && numbered(view)) {
    const last = collected[collected.length - 1].index;
    if (view.length && view[0].index > last + 1) return null;
    const rows = new Map([...collected, ...view].map((row) => [row.index, row]));
    return inOrder([...rows.values()]);
  }
  const byText = [];
  const byPlace = [];
  for (let from = Math.max(0, collected.length - view.length * 2); from < collected.length; from += 1) {
    const shared = Math.min(view.length, collected.length - from);
    const pairs = Array.from({ length: shared }, (_, j) => [collected[from + j], view[j]]);
    if (pairs.every(([a, b]) => a.text === b.text)) byText.push({ from, shared });
    if (pairs.every(([a, b]) => samePlace(a, b))) byPlace.push({ from, shared });
  }
  const both = byText.filter((a) => byPlace.some((b) => b.from === a.from));
  const unique = (row) => [collected, view].every((rows) => rows.filter((r) => r.text === row.text).length === 1);
  let found = null;
  if (both.length === 1) [found] = both;
  else if (!both.length && byText.length === 1
    && (byText[0].shared > 1 || unique(view[0]))) [found] = byText;
  else if (!byText.length && byPlace.length === 1 && byPlace[0].shared > 1) [found] = byPlace;
  if (!found) return null;
  // A window inside what is already collected adds nothing and must not cut it short.
  const rest = collected.slice(found.from + view.length);
  return [...collected.slice(0, found.from), ...view, ...rest];
}

const sameRows = (a, b) => {
  const plain = (row) => row.text.replace(/\d+/g, '#');
  return a.length === b.length && a.every((row, i) => plain(row) === plain(b[i]));
};

// A live feed gains rows between two passes. That is proven only when no two rows look
// alike and everything the first pass saw is in the second, in the same order.
function onlyGrew(one, two) {
  if (new Set(two.map((row) => row.text)).size !== two.length) return false;
  let at = 0;
  for (const row of two) if (row.text === one[at]?.text) at += 1;
  return at === one.length;
}

// readList, then every row that only scrolling brings. Resolves what readList does, plus
// `windowed` when the page never holds all the rows at once.
//
//   scroll  false: read what is there; 'own': only a scroll box inside the enclosing row
async function readAll(source, options) {
  if (options.scroll === false) return readList(source, options);
  const own = options.scroll === 'own';
  const loose = { ...options, stated: false };
  let first = await readList(source, loose);
  if (!first.rows.length) return first;

  const run = async (script, to) => (await source.locate(false)).locator
    .evaluateAll(script, { to, mark: ROW_MARK, own });
  const scroll = async (to) => {
    const result = await run(scrollInPage, to);
    // The page hears of a scroll a frame later, and may redraw its rows then.
    if (result.moved) await sleep(DOM_QUIET_MS);
    return result;
  };
  // Fields were already waited for above: a field some rows just do not have must not cost
  // the full wait again at every scroll.
  const again = {
    ...loose, known: undefined, expectedCount: undefined, usualCount: undefined, cellWaitMs: LATER_FIELD_WAIT_MS,
    absent: new Set(gaps(first.rows, source.fields).map(([, f]) => f)),
  };
  // After asking for more rows they are given the full quiet window to start arriving;
  // moving through rows the page draws as it goes needs far less.
  const settled = (quick = false) => readList(source, quick
    ? { ...again, quietMs: DOM_QUIET_MS, window: () => DOM_QUIET_MS }
    : again);

  const present = () => source.locate(false).then(() => true, () => false);
  // For when the page has no rows just now, so its scrolling cannot be found through them.
  const scrollPage = async (top) => {
    await source.page.evaluate((value) => window.scrollTo(0, value), top);
    await sleep(DOM_QUIET_MS);
  };
  const home = (await scroll('here')).was;
  try {
    let latest = first;
    let windowed = false;
    let grew = false;
    if (home > SAME_PLACE) {
      await scroll('start');
      first = await settled();
      latest = first;
    }
    await run(rememberInPage);
    let scrolls = 0;
    // Both ends, for as long as either brings more rows. The top matters only for a list
    // that was found scrolled down, such as a chat that loads older entries there.
    for (const ends of [['last', 'bottom'], home > SAME_PLACE ? ['start'] : []]) {
      for (let i = 0; i < ends.length && !windowed; i += 1) {
        const { moved, was } = await scroll(ends[i]);
        if (!moved) continue;
        // Scrolled past the list, and it let all its rows go.
        if (!(await present())) {
          windowed = true;
          await scrollPage(was);
          continue;
        }
        const before = latest.rows.length;
        latest = await settled();
        const changed = await run(recheckInPage);
        windowed = changed.replaced || (changed.vacated && !changed.more);
        if (windowed || latest.rows.length <= before) continue;
        if ((scrolls += 1) > MAX_SCROLLS) {
          throw incomplete(`the list was still loading more rows after ${MAX_SCROLLS} scrolls. To read only what `
            + 'is there without scrolling, add "scroll": false to this foreach');
        }
        grew = true;
        await run(rememberInPage);
        i = -1;
      }
    }

    if (!windowed) {
      const result = grew ? await readList(source, { ...again, stated: options.stated }) : first;
      if (!grew && options.stated !== false) {
        const says = await statedRows(result.items.locator);
        // Wait for it as for any other unfinished list.
        if (says && result.rows.length < says.rows) return await readList(source, { ...again, stated: true });
      }
      return grew ? { ...result, grew } : result;
    }

    const collect = async (share) => {
      if (await present()) await scroll('start');
      else await scrollPage(0);
      // A list further down a long page is not drawn while the page is at its top.
      if (!(await present())) await scrollPage(Math.max(0, first.rows[0].pos - 200));
      let view = await settled(true);
      let collected = inOrder(view.rows);
      let step = share;
      let added = true;
      let position = (await scroll('here')).was;
      for (let steps = 0; ; steps += 1) {
        if (steps > MAX_SCROLLS * 4) throw incomplete('the list was too long to collect by scrolling');
        const { moved, atEnd } = await scroll({ by: step });
        // No rows at all here: the list has been scrolled past.
        const next = (await present()) ? await settled(true) : null;
        const merged = next && mergeWindow(collected, inOrder(next.rows));
        if (!merged) {
          if (!next && !added) return { view, collected };
          // Went too far to be sure: back, and in smaller steps.
          await scrollBack(position);
          step /= 2;
          if (step < 0.04) {
            throw incomplete('the list shows only some rows at a time, and which rows follow which could not be '
              + 'established while scrolling (rows that look alike, or rows skipped)');
          }
          continue;
        }
        added = merged.length > collected.length;
        collected = merged;
        view = next;
        position = (await scroll('here')).was;
        step = share;
        if (!moved || (atEnd && !added)) return { view, collected };
      }
    };
    async function scrollBack(position) {
      if (await present()) await scroll(position);
      else await scrollPage(position);
    }

    // Two passes in different step sizes must agree on what the list holds.
    const one = await collect(0.6);
    const two = await collect(0.45);
    if (!sameRows(one.collected, two.collected) && !onlyGrew(one.collected, two.collected)) {
      throw incomplete(`the list shows only some rows at a time, and two passes through it disagreed `
        + `(${one.collected.length} and ${two.collected.length} rows)`);
    }
    if (options.stated !== false) {
      const says = await statedRows(two.view.items.locator);
      if (says && two.collected.length < says.rows) throw incomplete(statedShortfall(says, two.collected.length));
    }
    return {
      ...two.view, rows: two.collected, snapshot: snapshotOf(two.collected, source.fields), windowed: true,
    };
  } finally {
    await scroll(home).catch(() => scrollPage(home).catch(() => {}));
  }
}

// --- one row among many that move -------------------------------------------------

let marks = 0;

// What each row was called when the list was first read. Every column that is there on all
// rows and has not been seen to change by itself counts: a price tells two "Flat"s apart.
function rowIdentity(rows, fields, volatile, { windowed = false } = {}) {
  const identity = {
    rows, fields, windowed, taken: new Set(),
  };
  identity.keyOf = (row) => {
    const values = identity.columns.map((f) => cellText(identity, row, f) ?? '');
    return values.some(Boolean) ? values.join('\u0001') : row.text;
  };
  const everywhere = fields.map((_, f) => f)
    .filter((f) => !volatile.has(f) && rows.every((row) => cellText(identity, row, f) !== undefined));
  identifyBy(identity, everywhere);
  return identity;
}

function identifyBy(identity, columns) {
  identity.columns = columns;
  identity.keys = identity.rows.map(identity.keyOf);
  identity.known = new Map();
  for (const key of identity.keys) identity.known.set(key, (identity.known.get(key) || 0) + 1);
}

function cellText(identity, row, f) {
  return choose(row.cells[f], identity.fields[f], true)?.texts[0];
}

const unchangedColumns = (identity, i, row) => identity.columns
  .filter((f) => cellText(identity, identity.rows[i], f) === cellText(identity, row, f));

// A row whose text changed is still itself if one of its identifying values is unchanged,
// no other row had that value, and exactly one unread row has it now.
function resembling(identity, i, rows) {
  for (const f of identity.columns) {
    const value = cellText(identity, identity.rows[i], f);
    if (!value || /^[^\p{L}]*\d[^\p{L}]*$/u.test(value)) continue;
    if (identity.rows.filter((row) => cellText(identity, row, f) === value).length !== 1) continue;
    const found = rows.map((row, at) => at).filter((at) => !identity.taken.has(rows[at].mark)
      && !identity.known.has(identity.keyOf(rows[at])) && cellText(identity, rows[at], f) === value);
    if (found.length === 1) return found[0];
  }
  return -1;
}

// A value that changes while the list is read stops counting towards who a row is.
function forgetChanged(identity, i, row) {
  const steady = unchangedColumns(identity, i, row);
  if (steady.length && steady.length < identity.columns.length) identifyBy(identity, steady);
}

// Where among the rows on the page row `i` is; -1 when it is not certainly any of them.
function placeRow(identity, i, rows, mark) {
  const wanted = identity.keys[i];
  const matching = rows.map((_, at) => at).filter((at) => identity.keyOf(rows[at]) === wanted);
  const first = identity.rows[i];
  const alike = identity.known.get(wanted) > 1;
  if (identity.windowed) {
    // Elements are reused as the list scrolls, so only what a row says and where counts.
    const there = matching.find((at) => (first.index !== undefined
      ? rows[at].index === first.index : samePlace(rows[at], first)));
    if (there !== undefined) return there;
    return !alike && matching.length === 1 ? matching[0] : -1;
  }
  const free = matching.filter((at) => rows[at].mark === mark || !identity.taken.has(rows[at].mark));
  if (!alike) return free.length ? free[0] : -1;
  // Rows that look alike. Elements there since the first read still carry who was read.
  const originals = free.filter((at) => rows[at].original);
  if (originals.length) return originals.sort((a, b) => Math.abs(a - i) - Math.abs(b - i))[0];
  // Rebuilt: their position says which is which only if nothing has moved.
  const unmoved = rows.length === identity.rows.length
    && rows.every((row, at) => identity.keyOf(row) === identity.keys[at]);
  return unmoved && free.includes(i) ? i : -1;
}

// Runs in the page: marks the elements the list was first read from.
function markOriginals(items, mark) {
  for (const item of items) item.setAttribute(`${mark}-first`, '');
}

// Finds row `i` of the first read, wherever it is now, and marks that element. Returns
// ensure(), to call before each step on the row: it resolves { locator, changed }, finding
// the row again - scrolling to it if the list draws only some rows - when the element was
// replaced or now shows another row. Throws LIST_CHANGED when the row is not certainly
// found, so that a row is never read in another's place.
function pinRow(source, identity, i, { resolveWaitMs }) {
  marks += 1;
  const mark = String(marks);
  const locator = source.page.locator(`[${ROW_MARK}="${mark}"]`);
  identity.taken.add(mark);

  // A list that redraws as it scrolls would replace the element when the click scrolls to
  // it, so such a row is brought to the middle first.
  const stamp = (element) => element.evaluate((el, [name, value, centre]) => {
    if (centre) el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    for (const other of el.ownerDocument.querySelectorAll(`[${name}="${value}"]`)) other.removeAttribute(name);
    el.setAttribute(name, value);
  }, [ROW_MARK, mark, identity.windowed], { timeout: 1000 }).catch(() => {});

  // Scrolls towards a row a windowed list is not drawing.
  async function approach(seen, attempt) {
    const run = async (to) => (await source.locate(false)).locator.evaluateAll(scrollInPage, { to, mark: ROW_MARK });
    if (!seen) {
      await source.page.evaluate((top) => window.scrollTo(0, top), Math.max(0, identity.rows[i].pos - 200));
      return;
    }
    const { view } = await run('here');
    if (!attempt) {
      await run(Math.max(0, identity.rows[i].pos - view / 3));
      return;
    }
    // Not where it was: which way is it, judging by the rows that are here?
    const where = seen.rows.map((row) => identity.keys.indexOf(identity.keyOf(row))).filter((at) => at >= 0);
    await run({ by: where.length && Math.min(...where) > i ? -0.4 : 0.4 });
  }

  let marked = false;
  async function ensure() {
    if (!marked && !identity.windowed && !identity.marked) {
      identity.marked = true;
      // A list that is gone is reported below, in the words that fit.
      await source.locate(false)
        .then((items) => items.locator.evaluateAll(markOriginals, ROW_MARK)).catch(() => {});
    }
    marked = true;
    const started = Date.now();
    let attempts = 0;
    let changedSince = 0;
    for (;;) {
      const wanted = identity.keys[i];
      const waited = Date.now() - started;
      const held = await capture(source, locator).catch(() => null);
      const mine = held?.rows.length === 1 ? held.rows[0] : null;
      const spot = mine && (!identity.windowed || identity.known.get(wanted) === 1
        || (identity.rows[i].index !== undefined ? mine.index === identity.rows[i].index : samePlace(mine, identity.rows[i])));
      if (spot && identity.keyOf(mine) === wanted) return { locator, changed: false };

      const seen = await look(source).catch(() => null);
      if (seen) {
        const at = placeRow(identity, i, seen.rows, mark);
        if (at >= 0) {
          await stamp(seen.items.locator.nth(at));
          // A moment for the list to redraw if bringing the row to the middle moved it.
          if (identity.windowed) await sleep(DOM_QUIET_MS);
          // Checked again at the top: the list may have moved in between.
          if (waited < resolveWaitMs) continue;
        }
        // The same element with new text, part of which still says who it is, and held for a
        // while: it changed where it is.
        const kept = mine && !identity.windowed && identity.known.get(wanted) === 1
          && !identity.known.has(identity.keyOf(mine)) && !waits.isPlaceholder(snapshotOf([mine], source.fields))
          && (!identity.columns.length || unchangedColumns(identity, i, mine).length > 0);
        if (!kept) changedSince = 0;
        else changedSince ||= Date.now();
        if (changedSince && Date.now() - changedSince >= Math.min(RELOOK_MS, resolveWaitMs)) {
          forgetChanged(identity, i, mine);
          return { locator, changed: true };
        }
        // Given a moment to come back as it was, then recognised by what did not change.
        if (!identity.windowed && waited >= Math.min(RELOOK_MS, resolveWaitMs)) {
          const other = resembling(identity, i, seen.rows);
          if (other >= 0) {
            await stamp(seen.items.locator.nth(other));
            forgetChanged(identity, i, seen.rows[other]);
            return { locator, changed: true };
          }
        }
        if (waited >= resolveWaitMs) {
          const reset = !identity.windowed && seen.rows.length <= i;
          let why = 'this row disappeared or changed beyond recognition while the list was being read';
          if (identity.known.get(wanted) > 1) why = 'this row looks like others and the list was rebuilt or moved, so which one it is cannot be told';
          if (reset) {
            why = `the list shrank from ${identity.rows.length} to ${seen.rows.length} item(s) while being read - a step in `
              + 'the loop probably reset it';
          }
          throw Object.assign(new Error(why), { code: reset ? 'LIST_RESET' : 'LIST_CHANGED' });
        }
      } else if (waited >= resolveWaitMs) {
        throw Object.assign(new Error('this row could not be found again: the list is gone or never stopped changing'), {
          code: 'LIST_CHANGED',
        });
      }
      if (identity.windowed) await approach(seen, attempts++).catch(() => {});
      await sleep(POLL_MS);
    }
  }
  ensure.locator = locator;
  return ensure;
}

module.exports = {
  listSource, readList, readAll, readCell, snapshotNow, snapshotOf, selectorsOf,
  rowIdentity, pinRow, scoped, mergeWindow, parseStated,
};
