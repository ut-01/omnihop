// constants.js

// Every overlay control's aria-label starts with this. Playwright's own selector
// generator keys a role-based locator off an element's accessible name, and for a
// native <button> the aria-label IS that accessible name - verified in the Phase 1
// spike, where clicking `<button aria-label="playright:R:start">` was recorded as
// `internal:role=button[name="playright:R:start"i]`.
//
// That is what lets R/F presses ride IN-BAND: the press is itself a recorded action,
// so its position in the action stream is exact by construction - no cross-channel
// correlation, no timing assumption. The same prefix identifies those actions for
// removal from the replayable body.
const MARKER_PREFIX = 'playright:';

// Every launch (record's persistent profile, and the fresh ephemeral ones verify/play
// use) gets these. The persistent one is the case that actually matters: reusing a
// profile dir across runs means Chromium never sees a clean "exit_type" written by the
// previous run (closing the window, Ctrl-C, killing the process all skip it), so it
// offers to restore pages on every single launch - '--disable-session-crashed-bubble'
// silences exactly that, and '--no-default-browser-check' skips the other one-time
// nag dialog that would otherwise also need a click. Neither affects recording or
// replay behaviour.
const CHROMIUM_ARGS = ['--no-default-browser-check', '--disable-session-crashed-bubble'];

// `play`'s exit-code contract (Phase 6.3) - this is what a scheduled job branches on,
// so the codes themselves are as load-bearing as MARKER_PREFIX and must not be
// renumbered once something depends on them. `play` already exits non-zero (1) in each
// of these cases per CLAUDE.md; this just makes WHICH case distinguishable without
// parsing stdout. Checked in this priority order when more than one applies at once
// (matching the order CLAUDE.md's contract itself lists them in) - the first match
// wins, since a run that both drifted BROKEN and also happened to run zero actions is
// more usefully reported as "drifted" than as "empty".
const EXIT_CODE = {
  OK: 0,
  SECURITY_BLOCKED: 16, // the security policy refused something (any PolicyError): a URL,
  // a {{env:...}} secret, a key a flow or project file may not set, or an invalid policy
  // file. Highest priority: it ends the run, which publishes no rows.
  DRIFT_BROKEN: 10, // drift.classifyDrift() returned BROKEN
  SELECTOR_UNRESOLVED: 11, // >=1 step error was type SELECTOR_UNRESOLVED - the site changed
  ABORTED: 13, // a fatal error stopped the run before it reached the end of the flow, or
  // a step failed with an error that has no code of its own (the generic fallback)
  ZERO_ACTIONS: 12, // the run completed but performed zero actions - almost always a
  // sign the flow no longer matches the page, just without a specific SELECTOR_UNRESOLVED
  // to point at (e.g. every step's candidates.resolve() timed out silently).
  ASSERT_FAILED: 14, // >=1 'assert' step failed - the site rendered and its own selectors
  // resolved fine, but the page/data state didn't match what the flow expects. Distinct
  // from SELECTOR_UNRESOLVED (an action's own target vanished - the site's shape changed)
  // and DRIFT_BROKEN (the watched selectors themselves stopped matching): this is "the
  // site still looks the same, but the data looks wrong". Checked in priority just after
  // SELECTOR_UNRESOLVED and before ABORTED - see post-run.js's finishPlay.
  DATA_SUSPECT: 15, // a data quality gate failed (quality.js): a field read empty, or rows
  // dropped sharply. Priority: after HANDLER_FAILED and before ABORTED.
  HANDLER_FAILED: 17, // a `call` step's handler threw or timed out, or the per-run call
  // limit was reached. The run stops there and publishes nothing. Priority: after
  // ASSERT_FAILED and before DATA_SUSPECT.
};

// The longest one replay may take before it is stopped (timeouts.runMs).
const MAX_RUN_MS = 60 * 60 * 1000;

// How long to wait before loading a page again after a transient failure.
const LOAD_RETRY_DELAY_MS = 2000;

// How many times a list that loads more rows on scrolling is scrolled before giving up.
const MAX_SCROLLS = 200;
// Put on a row while its steps run, to find that same element again.
const ROW_MARK = 'data-omnihop-row';

module.exports = {
  MAX_SCROLLS,
  ROW_MARK,
  LOAD_RETRY_DELAY_MS,
  MAX_RUN_MS,
  MARKER_PREFIX,
  CHROMIUM_ARGS,
  EXIT_CODE,

  // Default iteration count for an "R" (repeat) block, and its hard cap. A repeat
  // block's real early exit is `untilGone` (stop once the control its body clicks
  // has disappeared or gone disabled); this number only bounds the worst case. The
  // genuinely correct rule - "stop once a page yields zero NEW items" - needs dedup,
  // which is out of scope.
  REPEAT_DEFAULT_TIMES: 5,

  // Backstop against a runaway loop (e.g. a "load more" that always appends one
  // differently-keyed junk item). Not a normal stop condition.
  HARD_LOOP_CEILING: 10000,

  // Consecutive step failures tolerated before a run gives up entirely.
  MAX_CONSECUTIVE_ERRORS: 3,

  // Politeness delay range, applied only around real page loads - never around
  // in-page clicks, which have no load to wait on.
  MIN_DELAY_MS: 500,
  MAX_DELAY_MS: 1500,

  // How long a step will wait for its selector to appear before giving up. locator.count()
  // does not auto-wait like an action does, so without this the resolver races the page's
  // own rendering - a list whose rows appear before their contents failed ~100ms after the
  // rows showed up.
  RESOLVE_WAIT_MS: 8000,

  // How long to wait for a `settle` condition (e.g. "the content under this selector
  // must change before the next repeat iteration") before warning and carrying on.
  SETTLE_TIMEOUT_MS: 10000,

  // How long a page (after an action) or a list (before it is read) must hold still to
  // count as finished.
  QUIET_MS: 500,

  // How soon after a page-level action a request or DOM change must show up for replay to
  // wait for it. An action that does nothing observable costs only this much.
  ACTIVITY_GRACE_MS: 100,

  // The quiet window for changes with no xhr/fetch behind them (never longer than
  // quietMs): such a render is nearly always complete the moment it is visible.
  DOM_QUIET_MS: 150,

  // The same inside a single list item (and the grace period of an item-scoped action),
  // which is paid once per row.
  ITEM_QUIET_MS: 20,

  // How long an extract waits for a blank field to fill in - paid once per field per list,
  // so a column that is legitimately empty does not cost this on every row.
  FIELD_WAIT_MS: 2000,

  // Rows after the first one found blank or missing still wait this long - always when an
  // action ran on that row, otherwise until the list's budget below is used up.
  LATER_FIELD_WAIT_MS: 400,
  LATER_FIELD_BUDGET_MS: 2000,

  // How long an `if` condition waits, once the page is quiet, before it answers.
  CONDITION_TIMEOUT_MS: 3000,
  CONDITION_TYPES: ['exists', 'not-exists', 'visible', 'text-contains', 'url-contains'],
  // How many `if` steps may sit inside one another.
  MAX_IF_DEPTH: 10,

  // A `call` step's default timeout, and how many calls one run may make.
  HANDLER_TIMEOUT_MS: 30000,
  MAX_HANDLER_CALLS: 1000,

  // The values a step's waitFor.state may take.
  WAIT_FOR_STATES: ['visible', 'hidden', 'changed'],

  // How long the "curl equivalent" plain-HTTP probe (src/headless-probe.js) waits for a
  // response before treating the site as bot-protected. Kept well under a typical CI/cron
  // job's own timeout, since this runs once per record/verify, not per item.
  HEADLESS_PROBE_TIMEOUT_MS: 10000,

  // Output rows are flushed to disk a "page" (one repeat iteration) at a time - the
  // natural chunk boundary for a paginated flow. A flow with no repeat block (or a
  // single page whose own row count is huge) has no such boundary to wait for, so this
  // is the fallback: flush whenever the buffered-but-not-yet-written rows reach ~1MB,
  // rather than holding an unbounded amount of scraped data in memory until the run
  // ends.
  CHUNK_BYTES_LIMIT: 1_000_000,
};
