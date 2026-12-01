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

// Runs in the page, all in one turn. `fields[f][c]` says how to find candidate c of field
// f: { self }, { css } or { elements } already found by Playwright.
function captureRows(items, { fields, mark }, shown) {
  const up = (node) => node.parentNode || node.host;
  if (fields.some((field) => field.some((spec) => spec.css))
    && items.some((item) => item.shadowRoot || Array.from(item.querySelectorAll('*')).some((el) => el.shadowRoot))) {
    return { shadow: true };
  }
  let scroller = null;
  for (let node = items[0] && up(items[0]); node; node = up(node)) {
    if (node.nodeType === 1 && node.scrollHeight > node.clientHeight + 1
      && /auto|scroll|overlay/.test(getComputedStyle(node).overflowY)
      && node !== document.documentElement && node !== document.body) {
      scroller = node;
      break;
    }
  }
  const base = scroller ? scroller.scrollTop - scroller.getBoundingClientRect().top : window.scrollY;
  const rows = items.map((item) => ({
    text: shown(item).trim(),
    top: item.getBoundingClientRect().top + base,
    mark: item.getAttribute(mark),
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
const captureInPage = new Function('items', 'args', `return (${captureRows})(items, args, ${shownInPage});`);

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
function patience(missing, steps, { resolveWaitMs, settleTimeoutMs, cellWaitMs }) {
  return Math.max(0, ...missing.map(([, f, why]) => cellWaitMs ?? steps[f].timeoutMs
    ?? (why === 'missing' ? resolveWaitMs : Math.min(FIELD_WAIT_MS, settleTimeoutMs))));
}

// "Showing 1-50 of 200", "Results 26 to 50 of 90", "1–25 of 80 items".
const RANGE = '(\\d[\\d,]*)\\s*(?:-|–|—|to)\\s*(\\d[\\d,]*)\\s+of\\s+(?:about\\s+|over\\s+)?(\\d[\\d,]*)';
const WORDS = '(?:showing|displaying|viewing|results?|entries|items|records|rows)';

// How many rows the page says it is showing; null unless it says exactly one such thing.
async function statedRows(page) {
  const text = await page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
  const found = new Map();
  for (const pattern of [`${WORDS}\\b[^\\d\\n]{0,15}${RANGE}`, `${RANGE}\\s+${WORDS}\\b`]) {
    for (const match of text.matchAll(new RegExp(pattern, 'gi'))) {
      const [from, to, total] = match.slice(1, 4).map((n) => Number(n.replace(/,/g, '')));
      if (from >= 1 && from <= to && to <= total) found.set(`${from}-${to}`, { rows: to - from + 1, said: match[0] });
    }
  }
  return found.size === 1 ? [...found.values()][0] : null;
}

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
//   fetching()                 is the page still waiting for data?
//   stated                     false to ignore "Showing 1-50 of 200"
async function readList(source, {
  quietMs, resolveWaitMs, settleTimeoutMs, timeoutMs = settleTimeoutMs, window = () => quietMs,
  expectedCount, usualCount, known, observe, fetching = () => false, stated = true, cellWaitMs,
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

  for (let first = true; ; first = false) {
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
      const waitingFor = () => {
        if (waits.isPlaceholder(snapshot)) return 'it still shows a loading placeholder';
        if (next.busy) return 'the page still marks it as busy';
        if (fetching()) return 'the page is still waiting for data';
        return null;
      };
      let blocker = waitingFor();
      let need = window();
      if (expectedCount && snapshot.count > expectedCount) need *= 2;
      if (short) need = quietMs * 3;
      const unchanged = known && !short && signature(known) === signature(snapshot);
      const steady = unchanged || (!first && (now - contentSince >= need || now - countSince >= need * 3));
      if (!blocker && steady && stated) {
        const says = await statedRows(source.page);
        if (says && snapshot.count < says.rows) {
          blocker = `the page says "${says.said}" but the list has ${snapshot.count} row(s) - if that line is `
            + 'about something else, add "statedCount": "ignore" to this foreach';
        }
      }
      const filled = missing.length
        ? now - filledSince >= patience(missing, source.steps, { resolveWaitMs, settleTimeoutMs, cellWaitMs })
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
      why = blocker ?? (now - countSince < need ? 'rows were still arriving' : null);
      if (now >= deadline && !why && filled) return next;
    }
    if (now >= deadline && why) {
      throw incomplete(`the list was not complete after ${timeoutMs}ms: ${why}. `
        + 'Raise this step\'s "timeoutMs" or timeouts.settleMs if it only needs longer');
    }
    await sleep(waits.pollInterval(window()));
  }
}

// --- scrolling ------------------------------------------------------------------

// Runs in the page, on the items: scrolls whatever scrolls this list. `to` is 'end',
// 'start', { by: share of the visible height } or a position to return to.
function scrollList(items, to) {
  const up = (node) => node.parentNode || node.host;
  let box = null;
  for (let node = items[0] && up(items[0]); node; node = up(node)) {
    if (node.nodeType === 1 && node.scrollHeight > node.clientHeight + 1
      && /auto|scroll|overlay/.test(getComputedStyle(node).overflowY)
      && node !== document.documentElement && node !== document.body) {
      box = node;
      break;
    }
  }
  const target = box || document.scrollingElement || document.documentElement;
  const was = target.scrollTop;
  const view = box ? box.clientHeight : window.innerHeight;
  const instantly = (top) => target.scrollTo({ top, behavior: 'instant' });
  if (to === 'end') {
    // On a whole page, bring the last row up rather than jumping to the footer.
    if (box) instantly(target.scrollHeight);
    else items[items.length - 1]?.scrollIntoView({ block: 'start', behavior: 'instant' });
  } else if (to === 'start') {
    if (box) instantly(0);
    else items[0]?.scrollIntoView({ block: 'start', behavior: 'instant' });
  } else if (typeof to === 'number') instantly(to);
  else instantly(was + view * to.by);
  return { was, moved: Math.abs(target.scrollTop - was) > 1, atEnd: target.scrollTop + view >= target.scrollHeight - 2 };
}

const SAME_PLACE = 2;
const placed = (rows, top) => rows.some((row) => Math.abs(row.top - top) <= SAME_PLACE);
// Rows the page let go of while others took their place: it keeps only what is in view.
const dropped = (before, after) => before.some((row) => !placed(after, row.top))
  && Math.max(...after.map((r) => r.top)) > Math.max(...before.map((r) => r.top)) + SAME_PLACE;

const byPosition = (rows) => [...rows].sort((a, b) => a.top - b.top);

// Adds one window of a windowed list to what has been collected. Every window must share a
// row with the one before - that is the proof nothing in between was skipped. null if not.
function mergeWindow(collected, view) {
  if (!collected.length) return view;
  const here = (a, b) => Math.abs(a.top - b.top) <= SAME_PLACE;
  const tests = [
    (a, b) => here(a, b) && a.text === b.text,
    (a, b, i, j) => a.text === b.text && (!i || !j || collected[i - 1].text === view[j - 1].text),
    here,
  ];
  for (const same of tests) {
    for (let i = collected.length - 1; i >= Math.max(0, collected.length - view.length * 2); i -= 1) {
      for (let j = view.length - 1; j >= 0; j -= 1) {
        if (same(collected[i], view[j], i, j)) return [...collected.slice(0, i), ...view.slice(j)];
      }
    }
  }
  return null;
}

// readList, then every row that only scrolling brings. Resolves what readList does, plus
// `windowed` when the page never holds all the rows at once.
async function readAll(source, options) {
  const first = await readList(source, options);
  if (options.scroll === false || !first.rows.length) return first;
  const scroll = async (to) => (await source.locate(false)).locator.evaluateAll(scrollList, to);
  // Fields were already waited for above: a field some rows just do not have must not cost
  // the full wait again at every scroll.
  const again = {
    ...options, known: undefined, expectedCount: undefined, usualCount: undefined, stated: false, cellWaitMs: LATER_FIELD_WAIT_MS,
  };
  // After asking for more rows they are given the full quiet window to start arriving;
  // moving through rows the page draws as it goes needs far less.
  const settled = (quick = false) => readList(source, quick
    ? { ...again, quietMs: DOM_QUIET_MS, window: () => DOM_QUIET_MS }
    : again);

  const start = await scroll('end');
  if (!start.moved) return first;
  try {
    let latest = await settled();
    let scrolls = 0;
    // Rows that are added on scrolling: keep going until a scroll brings nothing.
    let windowed = dropped(first.rows, latest.rows);
    while (!windowed && latest.rows.length > (scrolls ? latest.previous : first.rows.length)) {
      if ((scrolls += 1) > MAX_SCROLLS) {
        throw incomplete(`the list was still loading more rows after ${MAX_SCROLLS} scrolls. To read only what `
          + 'is there without scrolling, add "scroll": false to this foreach');
      }
      const before = latest.rows;
      await scroll('end');
      latest = await settled();
      latest.previous = before.length;
      windowed = dropped(before, latest.rows);
    }
    if (!windowed) return scrolls || latest.rows.length > first.rows.length ? { ...latest, grew: true } : first;

    await scroll('start');
    let view = await settled(true);
    let collected = byPosition(view.rows);
    let share = 0.6;
    for (let step = 0; ; step += 1) {
      if (step > MAX_SCROLLS * 4) throw incomplete('the list was too long to collect by scrolling');
      const { moved, atEnd } = await scroll({ by: share });
      view = await settled(true);
      const merged = mergeWindow(collected, byPosition(view.rows));
      if (!merged) {
        // Went too far: step back and take smaller steps.
        await scroll({ by: -share });
        share /= 2;
        if (share < 0.05) throw incomplete('the list shows only some rows at a time and rows were skipped while scrolling');
        continue;
      }
      const grew = merged.length > collected.length;
      collected = merged;
      if (!moved || (atEnd && !grew)) break;
    }
    return { ...view, rows: collected, snapshot: snapshotOf(collected, source.fields), windowed: true };
  } finally {
    await scroll(start.was).catch(() => {});
  }
}

// --- one row among many that move -------------------------------------------------

let marks = 0;

// What each row was called when the list was first read.
function rowIdentity(rows, fields, volatile) {
  const identity = { rows, fields, taken: new Set() };
  identity.keyOf = (row) => waits.rowKeys(snapshotOf([row], fields), identity.columns)[0];
  identifyBy(identity, waits.identityColumns(snapshotOf(rows, fields), null, volatile));
  return identity;
}

function identifyBy(identity, columns) {
  identity.columns = columns;
  identity.keys = identity.rows.map(identity.keyOf);
  identity.known = new Map();
  for (const key of identity.keys) identity.known.set(key, (identity.known.get(key) || 0) + 1);
}

const cellText = (identity, row, f) => choose(row.cells[f], identity.fields[f], true)?.texts[0];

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
  const steady = identity.columns
    .filter((f) => cellText(identity, identity.rows[i], f) === cellText(identity, row, f));
  if (steady.length && steady.length < identity.columns.length) identifyBy(identity, steady);
}

// Finds row `i` of the first read, wherever it is now, and marks that element. Returns
// ensure(), to call before each step on the row: it resolves { locator, changed }, finding
// the row again if the element was replaced or now shows another row. Throws LIST_CHANGED
// when the row is gone, so that a row is never read twice in another's place.
function pinRow(source, identity, i, { resolveWaitMs }) {
  marks += 1;
  const mark = String(marks);
  const locator = source.page.locator(`[${ROW_MARK}="${mark}"]`);
  identity.taken.add(mark);
  const free = (row) => row.mark === mark || !identity.taken.has(row.mark);

  const stamp = (element) => element.evaluate((el, [name, value]) => {
    for (const other of el.ownerDocument.querySelectorAll(`[${name}="${value}"]`)) other.removeAttribute(name);
    el.setAttribute(name, value);
  }, [ROW_MARK, mark], { timeout: 1000 }).catch(() => {});

  async function ensure() {
    const started = Date.now();
    let tryInPlace = true;
    for (;;) {
      const wanted = identity.keys[i];
      const waited = Date.now() - started;
      const held = await capture(source, locator).catch(() => null);
      const mine = held?.rows.length === 1 ? held.rows[0] : null;
      if (mine && identity.keyOf(mine) === wanted) return { locator, changed: false };

      // Most lists do not move: look where the row was before looking at all of them.
      if (tryInPlace && !mine) {
        tryInPlace = false;
        const there = await source.locate(false).then((items) => ({ element: items.locator.nth(i) })).catch(() => null);
        const row = there && (await capture(source, there.element).catch(() => null))?.rows[0];
        if (row && free(row) && identity.keyOf(row) === wanted) {
          await stamp(there.element);
          continue;
        }
      }

      const seen = await look(source).catch(() => null);
      if (seen) {
        const alike = identity.known.get(wanted) > 1;
        const near = seen.rows.map((_, at) => at)
          .filter((at) => (wanted ? identity.keyOf(seen.rows[at]) === wanted : at === i) && free(seen.rows[at]))
          .sort((a, b) => Math.abs(a - i) - Math.abs(b - i));
        if (near.length) {
          await stamp(seen.items.locator.nth(near[0]));
          // Checked again at the top: the list may have moved in between.
          if (waited < resolveWaitMs) continue;
        }
        // Same element, new text that no other row had: it changed where it is.
        if (mine && !alike && !identity.known.has(identity.keyOf(mine))) {
          forgetChanged(identity, i, mine);
          return { locator, changed: true };
        }
        // Given a moment to come back as it was, then recognised by what did not change.
        if (waited >= Math.min(RELOOK_MS, resolveWaitMs)) {
          const at = resembling(identity, i, seen.rows);
          if (at >= 0) {
            await stamp(seen.items.locator.nth(at));
            forgetChanged(identity, i, seen.rows[at]);
            return { locator, changed: true };
          }
        }
        if (waited >= resolveWaitMs) {
          const reset = seen.rows.length <= i;
          throw Object.assign(new Error(reset
            ? `the list shrank from ${identity.rows.length} to ${seen.rows.length} item(s) while being read - a step in `
              + 'the loop probably reset it'
            : 'this row disappeared or changed beyond recognition while the list was being read'), {
            code: reset ? 'LIST_RESET' : 'LIST_CHANGED',
          });
        }
      } else if (waited >= resolveWaitMs) {
        throw Object.assign(new Error('this row could not be found again: the list is gone or never stopped changing'), {
          code: 'LIST_CHANGED',
        });
      }
      await sleep(POLL_MS);
    }
  }
  ensure.locator = locator;
  return ensure;
}

module.exports = {
  listSource, readList, readAll, readCell, snapshotNow, snapshotOf, selectorsOf,
  rowIdentity, pinRow, scoped, mergeWindow, statedRows,
};
