// condition.js - decides the condition of an `if` step against a live page.
//
// The rule: only an observation may answer. "false" (and a "not-exists" true) is given
// after the page has gone quiet and the answer held for the whole timeout. Anything that
// stops the page from being read - a bad selector, a closed or crashed page, a page that
// never stops loading - throws. It is never turned into false.
const { sleep } = require('./log');
const { scopedLocator } = require('./candidates');
const { CONDITION_TIMEOUT_MS } = require('./constants');

const POLL_MS = 50;
// A page that cannot answer one look in this long is hung.
const PROBE_LIMIT_MS = 15000;
// Past the deadline, how long to look for a moment between two requests of a page that polls.
const IDLE_GRACE_MS = 1000;
// Errors a navigation in progress causes: worth another look, still an error if they last.
const TRANSIENT = /execution context was destroyed|because of a navigation|frame was detached|is navigating/i;

function conditionError(message) {
  const err = new Error(message);
  err.code = 'CONDITION_FAILED';
  return err;
}

const selectorsOf = (condition) => condition.relativeSelectors ?? (condition.selector === undefined ? [] : [condition.selector]);

// One line for logs and reports: exists ".banner".
function describeCondition(condition) {
  const parts = [condition.type];
  const selectors = selectorsOf(condition);
  if (selectors.length) parts.push(JSON.stringify(selectors[0]));
  if (condition.value !== undefined) parts.push(JSON.stringify(condition.value));
  return parts.join(' ');
}

// Does the condition's subject hold right now? For "not-exists" this is "nothing matches".
// Every candidate is queried, so an invalid one is reported even when another matches.
async function holds(condition, page, scope) {
  if (condition.type === 'url-contains') return { holds: page.url().includes(condition.value) };
  const found = [];
  for (const [index, selector] of selectorsOf(condition).entries()) {
    const locator = scopedLocator(scope, selector);
    const count = await locator.count();
    if (!count) continue;
    if (condition.type === 'visible') {
      if (await locator.locator('visible=true').count()) found.push({ index, selector });
    } else if (condition.type === 'text-contains') {
      // evaluateAll does not wait for a match, unlike innerText().
      const text = await locator.evaluateAll((els) => (els[0] ? els[0].innerText ?? els[0].textContent ?? '' : null));
      if (text !== null) found.push({ index, selector, text });
    } else {
      found.push({ index, selector });
    }
  }
  if (condition.type === 'not-exists') return { holds: found.length === 0 };
  // The first candidate with a match is the one whose text counts, as for an assert.
  const [match] = found;
  const ok = !!match && (condition.type !== 'text-contains' || match.text.includes(condition.value));
  return { holds: ok, match };
}

function withLimit(promise, ms) {
  let timer;
  const limit = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`the page did not answer within ${ms}ms`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// -> { result, settled, match? }; `match` is the { index, selector } candidate that made a
// condition true. `page` is the page being judged, `scope` what selectors are
// relative to (the page, or the current foreach item), `loading(page, maxAgeMs)` says
// whether requests younger than that are still in flight (older ones are a long poll),
// and `crashed(page)` whether the page's process died.
async function evaluateCondition(condition, {
  page, scope, quietMs, settleTimeoutMs, loading, crashed,
}) {
  const label = describeCondition(condition);
  const timeoutMs = condition.timeoutMs ?? CONDITION_TIMEOUT_MS;
  const negative = condition.type === 'not-exists';
  const started = Date.now();
  const settleBy = started + settleTimeoutMs;
  const hardDeadline = settleBy + timeoutMs;

  let domSize = null;
  let stableSince = started;
  let clockFrom = null; // when the timeout began: the page was quiet, or never would be
  let everQuiet = false;
  let heldSince = null;
  let seenOtherwise = false;

  const fail = (reason) => conditionError(`could not evaluate condition ${label}: ${reason}`);

  for (;;) {
    if (page.isClosed()) throw fail('the page is closed');
    if (crashed(page)) throw fail('the page crashed');
    if (page.url().startsWith('chrome-error:')) throw fail('the page failed to load');

    let sample = null;
    let transient = null;
    try {
      sample = await withLimit((async () => {
        const dom = await page.evaluate(() => ({
          loading: document.readyState === 'loading',
          size: document.getElementsByTagName('*').length,
        }));
        // An item that has gone would read as "matches nothing".
        if (scope !== page && (await scope.count()) === 0) return { dom, gone: true };
        return { dom, ...await holds(condition, page, scope) };
      })(), PROBE_LIMIT_MS);
      if (sample.gone) {
        transient = 'the current item is no longer on the page';
        sample = null;
      }
    } catch (err) {
      const reason = String(err.message).split('\n')[0];
      if (page.isClosed() || crashed(page) || !TRANSIENT.test(reason)) {
        throw fail(page.isClosed() ? 'the page is closed' : crashed(page) ? 'the page crashed' : reason);
      }
      transient = reason;
    }

    const now = Date.now();
    const busy = !sample || sample.dom.loading || loading(page, settleTimeoutMs);
    if (busy || sample.dom.size !== domSize) stableSince = now;
    if (sample) domSize = sample.dom.size;
    const quiet = !busy && now - stableSince >= quietMs;
    everQuiet ||= quiet;

    // The answer a single observation can give: something is there.
    if (sample && !negative && sample.holds) return { result: true, settled: true, match: sample.match };

    if (!sample || busy || !sample.holds) heldSince = null;
    else heldSince ??= now;
    if (sample && !sample.holds) seenOtherwise = true;
    // not-exists: it was there, and has now been gone from an idle page for a while.
    if (negative && seenOtherwise && quiet && heldSince !== null && now - heldSince >= quietMs) {
      return { result: true, settled: true };
    }

    // New loading restarts the clock: the answer must not be read halfway through it.
    if (sample?.dom.loading || (sample && loading(page, settleTimeoutMs))) clockFrom = null;
    else if (quiet || now >= settleBy) clockFrom ??= now;

    const expired = (clockFrom !== null && now - clockFrom >= timeoutMs) || now >= hardDeadline;
    if (expired) {
      if (sample && !busy) {
        if (!negative) return { result: false, settled: everQuiet };
        if (!sample.holds) return { result: false, settled: everQuiet };
        if (heldSince !== null && now - heldSince >= Math.min(quietMs, timeoutMs)) {
          return { result: true, settled: everQuiet };
        }
      }
      if (now >= hardDeadline + IDLE_GRACE_MS || (now >= hardDeadline && sample && !busy)) {
        throw fail(transient ?? `the page was still loading after ${now - started}ms - `
          + "raise this condition's \"timeoutMs\" or timeouts.settleMs");
      }
    }
    await sleep(POLL_MS);
  }
}

module.exports = { evaluateCondition, describeCondition, selectorsOf };
