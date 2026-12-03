// interpret.js
//
// Executes a flow.json. This is the authoritative player - the emitted .js is a
// read-only debug artifact, never the thing that runs.
//
// Step kinds, nested arbitrarily:
//   { kind: 'action', scope, selectors|relativeSelectors, action }
//   { kind: 'repeat', times, untilGone?, settle?, body: [...] }
//   { kind: 'foreach', parentSelectors, itemSelectors, expectedCount?, body: [...] }
//   { kind: 'extract', key, relativeSelectors }
//   { kind: 'assert', scope, selectors|relativeSelectors, check, message? }
//   { kind: 'if', scope?, condition, then: [...], else?: [...], expect? }
//   { kind: 'call', scope?, handler, args?, timeoutMs? }
//
// Any step may also carry timeoutMs, pauseMs and waitFor: { selector, state, timeoutMs }.
//
// Nesting is the whole point: the real-world shape is a `repeat` over pages wrapping
// a `foreach` over the cards on each page. The previous implementation flattened
// blocks and silently dropped the inner one.
const fs = require('fs');
const path = require('path');
const candidates = require('./candidates');
const waits = require('./waits');
const { fieldProblem } = require('./checks');
const { stepKeyErrors } = require('./flow-validate');
const { openBrowser, SAVED_PROFILE_HINT } = require('./browser');
const {
  createSecretRegistry, fillWithSecrets, findSecretRefs, SHORT_SECRET_LENGTH,
} = require('./secrets');
const { PolicyError, assertNoFlowSecurity, classifyDetailHref } = require('./policy');
const { assertLanded, gotoAllowed } = require('./security');
const { watchPageEvents } = require('./browser-events');
const { shownText, shownTexts } = require('./shown-text');
const {
  listSource, readAll, readCell, snapshotNow, selectorsOf, rowIdentity, pinRow,
} = require('./list-reader');
const { createChunkedWriter } = require('./output');
const { walkSteps, inlineBranches } = require('./steps');
const { evaluateCondition, describeCondition } = require('./condition');
const {
  HandlerError, referencedHandlers, resolveHandlers, resolveMaxCalls, runHandler, createStrayTrap,
} = require('./handlers');
const { sleep, randomDelay, logInfo, logWarn, logError, EVENT } = require('./log');
const {
  REPEAT_DEFAULT_TIMES,
  HARD_LOOP_CEILING,
  MAX_CONSECUTIVE_ERRORS,
  MIN_DELAY_MS,
  MAX_DELAY_MS,
  SETTLE_TIMEOUT_MS,
  RESOLVE_WAIT_MS,
  CHUNK_BYTES_LIMIT,
  QUIET_MS,
  FIELD_WAIT_MS,
  LATER_FIELD_WAIT_MS,
  LATER_FIELD_BUDGET_MS,
  MAX_RUN_MS,
  LOAD_RETRY_DELAY_MS,
  ACTIVITY_GRACE_MS,
  DOM_QUIET_MS,
  ITEM_QUIET_MS,
} = require('./constants');

// How long an `"optional": true` action step waits for its target before it is skipped,
// unless the step states its own timeoutMs.
const OPTIONAL_WAIT_MS = 2000;

// Actions with no element to resolve: they describe the page or the recording session.
const PAGE_LEVEL_ACTIONS = new Set(['openPage', 'closePage', 'navigate', 'goBack']);

// Returned by a step runner that did nothing, so its waitFor/pauseMs do not apply.
const SKIPPED = Symbol('skipped');

// Playwright's own actionability timeout, in force when a step names no timeoutMs.
const PLAYWRIGHT_ACTION_TIMEOUT_MS = 30000;

function newStats() {
  return {
    actions: 0,
    repeatIterations: 0,
    foreachIterations: 0,
    fallbacks: [],
    warnings: [],
    errors: [],
    steps: [],
    // One flat object per foreach iteration that tagged at least one field (see
    // runExtract / runForeach below). Rows from every nested repeat/foreach share this
    // single list - output.js turns it into CSV/JSON.
    records: [],
    // Cells (and the rows holding them) where a secret value was replaced.
    redactedCells: 0,
    redactedRows: 0,
    // A row where every tagged field came back null (the header/spacer rows a raw
    // "tr" item selector tends to sweep up alongside real data - see the field
    // resolution comment in runForeach) carries no information, so it is dropped
    // rather than written as a blank line. A row with SOME fields populated and
    // others null is kept as-is - only a row that is null across the board is
    // considered "empty" here.
    emptyRecordsSkipped: 0,
    // One entry per `if` step in the flow, with how often each branch ran.
    branches: [],
    // One entry per `call` step run.
    calls: [],
    // Per field, how its rows were read when not simply by the primary selector - see
    // tallyReads and quality.js#buildProfile.
    fieldReads: Object.create(null),
    // The repeats whose advance step sits inside an if and never ran.
    advancesNeverRun: [],
    // Per list a repeat pages through: how many rows each page gave. See quality.js.
    // No prototype, as for conditionalFields below.
    pageRows: Object.create(null),
    // Items a failed check left out (onFail: "skip").
    skippedRows: 0,
    // Files the pages handed over, as { name, path, bytes }.
    downloads: [],
    // Per field extracted inside an if branch: see quality.js#buildProfile.
    // No prototype: a field may be called "constructor".
    conditionalFields: Object.create(null),
  };
}

// True when every value on a record is null/undefined/empty-string - i.e. nothing
// about this row resolved to anything, so it's noise (a header row, a spacer row)
// rather than a real but partially-missing item.
function isEmptyRecord(record) {
  return Object.values(record).every((v) => v === null || v === undefined || v === '');
}

// Every `extract` step's key anywhere in the flow, first-seen order, walked
// statically before any page loads. A streamed CSV/JSON file commits its column set
// with the very first chunk written to disk, so - unlike output.js's toCsv(), which
// can freely discover columns from the full in-memory record set - the chunked
// writer needs the complete key list up front, from the flow's own shape rather than
// from data it hasn't seen yet.
function collectExtractKeys(steps) {
  const keys = [];
  const seen = new Set();
  walkSteps(steps, (step) => {
    if (step.kind === 'extract' && !seen.has(step.key)) {
      seen.add(step.key);
      keys.push(step.key);
    }
  });
  return keys;
}

// Moves whatever is pending into the chunk writer. `force` is used at a natural
// boundary (the end of a repeat iteration/"page", or the run finishing) where
// whatever has accumulated should go out regardless of size; without `force`, a
// pending chunk is only flushed once it reaches the configured byte budget - the
// fallback for a flow with no repeat block (or one page whose own row count is
// large enough to matter on its own).
function maybeFlushChunk(stats, opts, { force = false } = {}) {
  if (!opts.chunkWriter || !stats._pending.length) return;
  if (!force && stats._pendingBytes < opts.chunkBytesLimit) return;
  opts.chunkWriter.writeChunk(stats._pending);
  stats._pending = [];
  stats._pendingBytes = 0;
}

// Applies one action to an already-resolved locator. Field names come straight from
// Playwright's api-mode action objects, confirmed by dumping them in the Phase 1
// spike: click{clickCount,button}, fill{text}, press{key}, select{options}.
// `secrets` is { env, security, registry }: what a fill with a {{env:NAME}} placeholder
// needs (see secrets.js). Without an approval in `security` it is refused.
async function applyAction(locator, action, secrets = {}, options = {}) {
  switch (action.name) {
    case 'click':
      if (action.clickCount === 2) return locator.dblclick(options);
      if (action.button === 'right') return locator.click({ ...options, button: 'right' });
      return locator.click(options);
    case 'check':
      return locator.check(options);
    case 'uncheck':
      return locator.uncheck(options);
    case 'fill':
      // Resolves any `{{env:NAME}}` placeholder a recorded password was hand-edited
      // into (see secrets.js), after checking it may be typed into this page and field.
      // A literal value with no placeholder in it passes through untouched.
      return fillWithSecrets(locator, action.text ?? '', { ...secrets, ...options });
    case 'press':
      return locator.press(action.key ?? '', options);
    case 'select':
      return locator.selectOption(action.options ?? [], options);
    case 'hover':
      return locator.hover(options);
    default:
      throw new Error(`unsupported action "${action.name}"`);
  }
}

async function safeText(page, selector) {
  try {
    const locator = page.locator(selector).first();
    if ((await locator.count()) === 0) return null;
    return await shownText(locator);
  } catch {
    return null;
  }
}

// Generic, site-agnostic settle condition, used by a repeat with no foreach of its own
// (one with a foreach is judged by row identity instead - see waitForNextPage): "the
// content under this selector must differ from what it was before the last iteration". Locator auto-waiting handles
// most timing, but an SPA that swaps its list in place after a "Next Page" click
// gives Playwright nothing to wait on - the old items are still attached and
// clickable, so the next iteration happily re-scrapes the previous page.
//
// A single differing read is not enough to trust, the same way a single foreach
// item-count read isn't (see resolveItemsUntilStable): a live-updating page can flash
// a transient state right after the click - or, observed on a real site, silently
// revert to the PREVIOUS page a moment later (its own background refresh apparently
// resets pagination) - and accepting that flicker as "navigation complete" sends the
// next iteration right back into content it already scraped. So require the changed
// value to hold for two consecutive reads before calling it settled.
async function waitForTextChange(page, selector, previousText, timeoutMs, ctx) {
  if (previousText === null) return;
  const deadline = Date.now() + timeoutMs;
  let pendingValue = null;
  while (Date.now() < deadline) {
    const now = await safeText(page, selector);
    if (now === previousText) {
      pendingValue = null;
    } else if (now === pendingValue) {
      return;
    } else {
      pendingValue = now;
    }
    await sleep(200);
  }
  note(ctx, 'warnings', {
    type: 'settle-timeout',
    selector,
    message: `content under ${JSON.stringify(selector)} did not change within ${timeoutMs}ms; continuing anyway (the next iteration may repeat the same items)`,
  });
}

// bucket -> the vocabulary tag it's reported under in json log mode. Kept as one small
// map rather than scattering event choices across call sites, so every warning/error/
// fallback pushed onto stats gets the same tag whether it came from an action, an
// extract, a foreach, or a repeat.
const BUCKET_EVENT = {
  fallbacks: EVENT.STEP_FALLBACK,
  errors: EVENT.STEP_FAILED,
  warnings: EVENT.STEP_WARNING,
};

// Removes every secret this run has typed from an error, in place. Call it before the
// message is read, cut or wrapped: a multi-line value cut first would no longer match.
// Its `code` is ours, not page content, and decides the exit code: it is kept as it was.
function redactError(ctx, err) {
  const code = err?.code;
  ctx.opts.secrets.redactError(err);
  if (code !== undefined) err.code = code;
  return err;
}

function note(ctx, bucket, rawEntry) {
  // A run that hit its time limit has already been reported.
  if (ctx.opts.cancelled) return;
  // `path` and `type` are likewise ours: a short secret must not rewrite them.
  const { path: stepPath = ctx.path, type, ...detail } = rawEntry;
  const entry = { path: stepPath, ...(type !== undefined && { type }), ...ctx.opts.secrets.redactDeep(detail) };
  ctx.stats[bucket].push(entry);
  const message = entry.message || entry.reason || entry.type;
  const meta = { event: BUCKET_EVENT[bucket] || EVENT.GENERIC, path: entry.path };
  if (bucket === 'errors') logError(`${entry.path}: ${message}`, meta);
  else logWarn(`${entry.path}: ${message}`, meta);
}

function onFallbackFor(ctx) {
  return (info) => {
    // Re-resolving happens once per foreach iteration, so the same fallback would
    // otherwise be logged N times for one underlying site change. Collapse the
    // iteration indexes out of the path so all iterations of one logical step share
    // a key ("0:foreach[3]/1:" and "0:foreach[4]/1:" are the same step).
    const stablePath = ctx.path.replace(/\[\d+\]/g, '[*]');
    const key = `${stablePath}|${info.what}|${info.selector}`;
    if (ctx.stats._fallbackKeys.has(key)) return;
    ctx.stats._fallbackKeys.add(key);
    note(ctx, 'fallbacks', {
      type: 'selector-fallback',
      what: info.what,
      selector: info.selector,
      candidateIndex: info.candidateIndex,
      message: `${info.what}: using fallback candidate [${info.candidateIndex}] ${JSON.stringify(info.selector)} - ${info.reason}`,
    });
  };
}

// Why a failure leaves no screenshot or HTML behind, or null when it may.
function artifactsWithheld(ctx) {
  if (!ctx.opts.artifactsDir || ctx.opts.secrets.canCaptureArtifacts()) return null;
  return 'failure screenshot/HTML not saved: this run typed a {{env:...}} secret, or replays a flow that '
    + 'uses one with a saved profile, so the page may show it';
}

async function saveFailureArtifacts(ctx, label) {
  const dir = ctx.opts.artifactsDir;
  if (!dir || !ctx.opts.secrets.canCaptureArtifacts()) return null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const base = path.join(dir, `${stamp}-${label.replace(/[^a-zA-Z0-9_-]+/g, '_')}`);
    await ctx.page.screenshot({ path: `${base}.png`, fullPage: false }).catch(() => {});
    fs.writeFileSync(`${base}.html`, await ctx.page.content());
    return base;
  } catch {
    return null;
  }
}

// --- waiting ------------------------------------------------------------------

// A target that never appeared: say which step, how long it was given and what to change,
// on the first line - that is the only line the run report keeps.
function explainUnresolved(err, ctx, waitedMs) {
  if (err.code !== 'SELECTOR_UNRESOLVED') return err;
  const [first, ...rest] = err.message.split('\n');
  const hint = `waited ${waitedMs}ms - raise this step's "timeoutMs" or timeouts.resolveWaitMs`;
  const target = JSON.stringify(err.attempts?.[0]?.selector ?? '');
  err.message = [`${first.replace(/:$/, '')} - ${target} (${hint}):`, ...rest].join('\n');
  return err;
}

async function resolveTarget(ctx, step, scope, selectors, options) {
  const waitMs = options.waitMs ?? step.timeoutMs ?? ctx.opts.resolveWaitMs;
  try {
    return await candidates.resolve(scope, selectors, { onFallback: onFallbackFor(ctx), ...options, waitMs });
  } catch (err) {
    const explained = explainUnresolved(err, ctx, waitMs);
    if (!options.forRead && err.code === 'SELECTOR_UNRESOLVED') await addSignInHint(explained, ctx);
    throw explained;
  }
}

// The usual reason a scheduled run that used to work finds nothing: the login ran out.
async function addSignInHint(err, ctx) {
  const asking = await ctx.page.locator('input[type="password"]').first().isVisible().catch(() => false);
  if (!asking) return;
  const [first, ...rest] = err.message.split('\n');
  err.message = [
    `${first.replace(/:$/, '')} - the page is showing a sign-in form, so a saved login may have expired `
    + '(sign in again by recording the flow again):',
    ...rest,
  ].join('\n');
}

// The automatic wait after every action. It only ever warns: a page that polls forever is
// not a failed step. Once a step has timed out, later iterations of it pause only for
// the grace period, so such a site costs the full bound once rather than once per item.
async function settleAfterAction(ctx, page, mark, what) {
  const { quietMs, settleTimeoutMs } = ctx.opts;
  const stablePath = ctx.path.replace(/\[\d+\]/g, '[*]');
  if (ctx.stats._noisySteps.has(stablePath)) {
    await sleep(Math.min(ACTIVITY_GRACE_MS, quietMs));
    return;
  }
  const result = await waits.waitForQuiet(page, mark, { quietMs, timeoutMs: settleTimeoutMs });
  if (result.quiet) return;
  ctx.stats._noisySteps.add(stablePath);
  note(ctx, 'warnings', {
    type: 'quiet-timeout',
    message: `${what}: page not quiet after ${result.waitedMs}ms (${result.reason}); continuing - `
      + 'tune timeouts.quietMs (how long it must hold still) or timeouts.settleMs (upper bound)',
  });
}

// After a real page load: the politeness delay and the quiet wait run side by side.
// `settle` is false when a page-turn wait is about to watch this same load.
async function politeThenQuiet(ctx, page, mark, what, { settle = true } = {}) {
  await Promise.all([
    sleep(randomDelay(ctx.opts.minDelayMs, ctx.opts.maxDelayMs)),
    settle ? settleAfterAction(ctx, page, mark, what) : null,
  ]);
}

// How long a list must hold still: quietMs while the page is fetching, much less for a
// change with no request behind it, least for a list inside another list's item.
function listWindow(ctx, { nested = false } = {}) {
  const { quietMs } = ctx.opts;
  if (ctx.activity.fetching(ctx.page)) return quietMs;
  return Math.min(quietMs, nested ? ITEM_QUIET_MS : DOM_QUIET_MS);
}

// A navigation that ran out of time: say which, how long, and what to change.
function explainNavigation(err, step, what, url) {
  if (err.name !== 'TimeoutError') return err;
  const waited = step.timeoutMs ?? PLAYWRIGHT_ACTION_TIMEOUT_MS;
  err.message = `${what} to ${url} timed out after ${waited}ms - raise this step's "timeoutMs"\n${err.message}`;
  return err;
}

// The page a step's waitFor looks at: the detail view when the step acts in or opens one.
function pageAfter(step, ctx) {
  const detail = ctx.detailRef?.page;
  return (step.scope === 'detail' || step.opensDetail) && detail && !detail.isClosed() ? detail : ctx.page;
}

async function applyWaitFor(step, ctx, before) {
  const { selector, state } = step.waitFor;
  const timeoutMs = step.waitFor.timeoutMs ?? ctx.opts.settleTimeoutMs;
  if (await waits.waitForState(pageAfter(step, ctx), { selector, state, before }, timeoutMs)) return;
  const what = step.action?.name || step.kind;
  const err = new Error(
    `${what}: waitFor ${JSON.stringify(selector)} to be ${state} timed out after ${timeoutMs}ms - `
    + "raise this step's waitFor.timeoutMs (or timeouts.settleMs)"
  );
  err.code = 'WAIT_TIMEOUT';
  throw err;
}

// --- step kinds ---------------------------------------------------------------

// A mistake in the flow itself rather than something that happened on the page: runFlow
// rejects instead of reporting it as a failed step.
function malformed(message) {
  const err = new Error(message);
  err.malformed = true;
  return err;
}

// A target that is on the page but hidden, as an item of a menu that opens on hover is:
// hover what encloses it, nearest first, until it shows. The recorder does not record
// hovering, so without this such a step could never replay.
async function revealByHover(scope, selectors) {
  for (const selector of selectors || []) {
    try {
      const hidden = scope.locator(selector);
      if ((await hidden.count()) !== 1 || await hidden.isVisible()) continue;
      const ancestors = hidden.locator('xpath=ancestor::*');
      let tries = 0;
      for (let i = (await ancestors.count()) - 1; i >= 0 && tries < 3; i -= 1) {
        const ancestor = ancestors.nth(i);
        if (!(await ancestor.isVisible())) continue;
        if (await ancestor.evaluate((el) => el === document.body || el === document.documentElement)) break;
        tries += 1;
        await ancestor.hover({ timeout: 1000 });
        await sleep(150);
        if (await hidden.isVisible()) return true;
      }
    } catch { /* try the next candidate; the normal resolve reports the failure */ }
  }
  return false;
}

// Failures that are about the moment rather than the flow: the network (a machine just
// woken for a scheduled run), or a server that is briefly overloaded.
// The first alternative is the browser still busy with the last attempt (its error page, or
// its own reload) when the next one starts.
const TRANSIENT_NETWORK = /interrupted by another navigation|net::ERR_(CONNECTION_\w+|TIMED_OUT|NETWORK_\w+|INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|EMPTY_RESPONSE|HTTP2_\w+|QUIC_\w+)/;
const TRANSIENT_STATUS = new Set([429, 502, 503, 504]);
const LOAD_ATTEMPTS = 3;

// Runs `load` (a goto), trying again after a transient failure. A page that still answers
// with an error status is handed on - some sites answer so with a page that works - but
// said, so that the missing elements that follow are not read as a changed site.
async function loadWithRetry(ctx, url, load) {
  for (let attempt = 1; ; attempt += 1) {
    let problem;
    try {
      const status = (await load())?.status();
      if (!TRANSIENT_STATUS.has(status)) return;
      problem = `answered HTTP ${status}`;
      if (attempt === LOAD_ATTEMPTS) {
        note(ctx, 'warnings', {
          type: 'page-error-status',
          message: `${url} still ${problem} after ${attempt} attempts; steps that fail from here are likely due to that`,
        });
        return;
      }
    } catch (err) {
      // A timeout is not one: it has waited already.
      if (!TRANSIENT_NETWORK.test(err.message) || attempt === LOAD_ATTEMPTS) throw err;
      problem = `failed (${err.message.split('\n')[0]})`;
    }
    note(ctx, 'warnings', { type: 'page-retry', message: `${url} ${problem}; trying again` });
    // Longer each time.
    await sleep(ctx.opts.retryDelayMs * (2 * attempt - 1));
  }
}

// A click that opened a new tab when recorded. The new tab's address is opened in the page
// the flow is already on, so every later step (and a recorded return) works on one page.
async function followNewTab(ctx, step, page, popupPromise) {
  const popup = await popupPromise;
  // The site now opens it in place, or opened nothing: the next step will tell.
  if (!popup) return;
  await popup.waitForURL((url) => url.href !== 'about:blank', {
    waitUntil: 'commit', timeout: step.timeoutMs ?? ctx.opts.resolveWaitMs,
  }).catch(() => {});
  const url = popup.url();
  await popup.close().catch(() => {});
  if (!/^(https?|file):/i.test(url)) {
    const err = new Error(`the click opened a tab with no address to follow (${url}); this cannot be replayed`);
    err.code = 'TAB_UNSUPPORTED';
    throw err;
  }
  try {
    const fromUrl = page.url();
    await loadWithRetry(ctx, url, () => gotoAllowed(page, url, {
      security: ctx.opts.security, fromUrl, waitUntil: 'domcontentloaded', timeout: step.timeoutMs,
    }));
  } catch (err) {
    throw explainNavigation(err, step, 'open-new-tab', url);
  }
}

// A box that suggests as you type may listen for key presses, which filling it in one go
// does not send: type the last value again, key by key.
async function retypeLastFill(ctx) {
  const fill = ctx.stats._lastFill;
  if (!fill) return false;
  ctx.stats._lastFill = null;
  try {
    await fill.locator.fill('', { timeout: 1000 });
    await fill.locator.pressSequentially(fill.text, { delay: 40, timeout: 5000 });
  } catch {
    return false;
  }
  note(ctx, 'warnings', {
    type: 'retyped',
    message: 'the click target did not appear until the text before it was typed key by key',
  });
  return true;
}

// Playwright says what is on top of a target only deep inside its message.
function coveringElement(message) {
  return /(<[^\n]{1,200}?>)[^\n]*? intercepts pointer events/.exec(message)?.[1] ?? null;
}

async function expectDownload(step, promise) {
  if (await promise) return;
  const err = new Error(
    `${step.action.name}: the recording downloaded a file here, but no download started within `
    + `${step.timeoutMs ?? PLAYWRIGHT_ACTION_TIMEOUT_MS}ms - raise this step's "timeoutMs", or remove "download"`
  );
  err.code = 'WAIT_TIMEOUT';
  throw err;
}

async function runAction(step, ctx) {
  const action = step.action || {};

  // A `returnsToList` step exists to undo a same-tab navigation. When the detail was
  // opened in its own tab there is nothing to go back from - closing the tab IS the
  // return, and the list page was never disturbed.
  if (step.returnsToList && ctx.detailRef?.ownTab) {
    await ctx.detailRef.page.close().catch(() => {});
    ctx.detailRef.page = null;
    ctx.detailRef.ownTab = false;
    return;
  }

  if (PAGE_LEVEL_ACTIONS.has(action.name)) {
    if (action.name === 'navigate') {
      // Skip a navigate to where we already are - runFlow() honours flow.startUrl
      // up front, and the recorder also captures that first goto as an action.
      if (ctx.page.url() === action.url) return;
      const mark = await waits.markActivity(ctx.activity, ctx.page);
      try {
        const fromUrl = ctx.page.url();
        await loadWithRetry(ctx, action.url, () => gotoAllowed(ctx.page, action.url, {
          security: ctx.opts.security, fromUrl, waitUntil: 'domcontentloaded', timeout: step.timeoutMs,
        }));
      } catch (err) {
        throw explainNavigation(err, step, 'navigate', action.url);
      }
      ctx.stats.actions += 1;
      await politeThenQuiet(ctx, ctx.page, mark, 'navigate');
      return;
    }
    if (action.name === 'goBack') {
      const mark = await waits.markActivity(ctx.activity, ctx.page);
      try {
        await ctx.page.goBack({ waitUntil: 'domcontentloaded', timeout: step.timeoutMs });
      } catch (err) {
        throw explainNavigation(err, step, 'go-back', 'the previous page');
      }
      ctx.stats.actions += 1;
      await politeThenQuiet(ctx, ctx.page, mark, 'goBack');
      return;
    }
    // openPage/closePage describe the recording session's own tab management. Real
    // multi-tab flows (a job opening in a new tab) are not supported yet; say so
    // rather than silently doing nothing surprising.
    if (action.name === 'openPage' && ctx.stats.actions > 0) {
      note(ctx, 'warnings', { type: 'unsupported', message: 'flow opens an additional tab; multi-tab replay is not implemented, skipping' });
    }
    return;
  }

  const scopeName = step.scope || 'page';
  const isItemScoped = scopeName === 'item';
  if (isItemScoped && !ctx.item) {
    throw malformed('step is item-scoped but is not inside a foreach (malformed flow)');
  }

  const detailPage = ctx.detailRef?.page || ctx.page;
  const scope = isItemScoped ? ctx.item : (scopeName === 'detail' ? detailPage : ctx.page);
  const selectors = isItemScoped ? step.relativeSelectors : step.selectors;

  // The step that drives an enclosing repeat forward (the "Next Page" click) is the
  // one action that legitimately has nothing to do on the final iteration. Checking
  // it here rather than only between iterations matters: a site that DISABLES its
  // next-page button instead of removing it would otherwise make Playwright wait for
  // the button to become enabled until it times out - turning a clean exit into a
  // 30-second failure on every single run.
  if (!isItemScoped && ctx.repeatExit && selectors?.includes(ctx.repeatExit.selector)) {
    const { gone, reason } = await candidates.isGoneOrDisabled(ctx.page, ctx.repeatExit.selector);
    if (gone) {
      logInfo(`${ctx.path}skipping the loop-advance action - ${reason}`, { path: ctx.path });
      ctx.repeatExit.done = true;
      return SKIPPED;
    }
  }

  const actingPage = scopeName === 'detail' ? detailPage : ctx.page;
  const urlBefore = actingPage.url();

  // A step that opens or leaves a detail page cannot be skipped: the steps after it
  // would act on the wrong page.
  const optional = step.optional === true && !step.opensDetail && !step.returnsToList;
  let target;
  try {
    const targetOptions = {
      what: `${action.name} target`,
      ariaSnapshot: step.ariaSnapshot || action.ariaSnapshot,
      // Acting on an ambiguous locator would silently hit the wrong element.
      preferUnique: true,
      requireVisible: true,
      // An optional target gets a short wait unless the step states its own.
      waitMs: optional ? step.timeoutMs ?? Math.min(ctx.opts.resolveWaitMs, OPTIONAL_WAIT_MS) : undefined,
    };
    if (action.name === 'click' && !optional) {
      targetOptions.assistAfterMs = OPTIONAL_WAIT_MS;
      targetOptions.assist = async () => {
        if (await revealByHover(scope, selectors)) {
          note(ctx, 'warnings', { type: 'revealed-by-hover', message: 'the click target was hidden until its menu was hovered' });
          return true;
        }
        return retypeLastFill(ctx);
      };
    }
    target = await resolveTarget(ctx, step, scope, selectors, targetOptions);
  } catch (err) {
    if (!optional || actingPage.isClosed()) throw err;
    note(ctx, 'warnings', { type: 'optional-skipped', message: `optional step skipped: no visible ${action.name} target` });
    ctx.stats.steps.push({ path: ctx.path, kind: 'action', action: action.name, status: 'skipped' });
    return SKIPPED;
  }
  const { locator, selector, candidateIndex } = target;

  // The step that leads to a job's detail page. Preferred route: read the link's href and
  // open it in a NEW TAB, leaving the list page untouched so the loop can keep iterating.
  // Falls back to clicking in place when the target is not a real link (a JS-driven
  // expand or route push), which is the old same-tab behaviour.
  if (step.opensDetail && ctx.detailRef) {
    const href = await locator.evaluate((el) => el.href || null).catch(() => null);
    // Anything that is not a navigable href (none, javascript:) is clicked in place; any
    // other URL the policy refuses throws here, before a tab is opened.
    const { security } = ctx.opts;
    const link = classifyDetailHref(href, { security, fromUrl: actingPage.url() });
    if (link.action === 'open') {
      const tab = await ctx.page.context().newPage();
      const mark = await waits.markActivity(ctx.activity, tab);
      let loaded = false;
      try {
        await loadWithRetry(ctx, link.url, () => tab.goto(link.url, { waitUntil: 'domcontentloaded', timeout: step.timeoutMs }));
        loaded = true;
      } catch (err) {
        // Anything but a timeout (a download, an aborted redirect) is left to the steps
        // that read the tab.
        if (err.name === 'TimeoutError') {
          await tab.close().catch(() => {});
          throw explainNavigation(err, step, 'open-detail-tab', link.url);
        }
      }
      // Where a redirect ended. A failed load leaves nothing worth judging.
      if (loaded) {
        try {
          assertLanded(tab.url(), { security, fromUrl: link.url });
        } catch (err) {
          await tab.close().catch(() => {});
          throw err;
        }
      }
      ctx.detailRef.page = tab;
      ctx.detailRef.ownTab = true;
      ctx.stats.actions += 1;
      ctx.stats.steps.push({ path: ctx.path, kind: 'action', action: 'open-detail-tab', selector, candidateIndex, status: 'ok' });
      await politeThenQuiet(ctx, tab, { ...mark, local: !!ctx.item, count: null }, 'open-detail-tab');
      return;
    }
    ctx.detailRef.page = ctx.page;
    ctx.detailRef.ownTab = false;
  }

  const advancing = !isItemScoped && ctx.repeatExit && selectors?.includes(ctx.repeatExit.selector);
  // Snapshot the lists as they stand right before the page is asked to turn. When the
  // repeat will then watch them turn, that wait replaces the one after this action.
  const turnWatched = advancing && await ctx.repeatExit.beforeAdvance(step);

  const mark = await waits.markActivity(ctx.activity, actingPage, isItemScoped ? ctx.item : null);
  ctx.events.arm(step.dialogs, ctx.path);
  // Both listen from before the action, or a quick one is missed.
  const eventTimeout = Math.max(1, step.timeoutMs ?? PLAYWRIGHT_ACTION_TIMEOUT_MS);
  const popup = step.opensTab
    ? actingPage.waitForEvent('popup', { timeout: Math.max(1, step.timeoutMs ?? ctx.opts.resolveWaitMs) }).catch(() => null)
    : null;
  const download = step.download ? ctx.events.nextDownload(eventTimeout) : null;
  try {
    // Playwright reads timeout 0 as "no timeout", the opposite of what a step means by it.
    const actionOptions = step.timeoutMs === undefined ? {} : { timeout: Math.max(1, step.timeoutMs) };
    const { env, security, secrets: registry } = ctx.opts;
    await applyAction(locator, action, { env, security, registry }, actionOptions);
  } catch (err) {
    if (/Input of type "file" cannot be filled/.test(err.message)) {
      err.message = 'this step chose a file to upload, which cannot be replayed - remove the step from flow.json';
    }
    if (err.name === 'TimeoutError') {
      const waited = step.timeoutMs ?? PLAYWRIGHT_ACTION_TIMEOUT_MS;
      const cover = coveringElement(err.message);
      const advice = cover
        ? `${cover} is covering it (a banner or pop-up?) - record the click that closes it, and mark that step `
          + '"optional": true if it does not always appear'
        : 'waiting for it to be actionable - raise this step\'s "timeoutMs"';
      err.message = `${action.name} on ${JSON.stringify(selector)} timed out after ${waited}ms: ${advice}\n${err.message}`;
    }
    throw err;
  }
  // Secrets are left out: they are typed once, into the field they were approved for.
  ctx.stats._lastFill = action.name === 'fill' && !action.password && !/\{\{env:/.test(action.text ?? '') && action.text
    ? { locator, text: action.text }
    : null;
  if (popup) await followNewTab(ctx, step, actingPage, popup);
  if (download) await expectDownload(step, download);
  if (advancing) ctx.repeatExit.clicked = true;
  if (ctx.acted) ctx.acted.value = true;
  ctx.stats.actions += 1;
  ctx.stats.steps.push({ path: ctx.path, kind: 'action', action: action.name, selector, candidateIndex, status: 'ok' });

  // Throttle only when a real page load actually happened. An in-place DOM update
  // has no load to be polite about, and paying a blanket delay per click makes a
  // 15-item flow needlessly slow.
  if (actingPage.url() !== urlBefore) {
    await actingPage.waitForLoadState('domcontentloaded').catch(() => {});
    // A new document: no longer a change inside one item.
    const loaded = { ...mark, local: false, scope: null, count: null };
    await politeThenQuiet(ctx, actingPage, loaded, action.name, { settle: !turnWatched });
  } else if (!turnWatched) {
    await settleAfterAction(ctx, actingPage, mark, action.name);
  }
}

// Waits for a blank field to fill in and then hold still. Returns whatever it reads last;
// blank is a legitimate answer.
async function waitForFieldText(locator, ctx, waitMs) {
  const deadline = Date.now() + waitMs;
  const hold = Math.min(ctx.opts.quietMs, DOM_QUIET_MS);
  let text = '';
  let since = Date.now();
  while (Date.now() < deadline) {
    await sleep(50);
    const now = await shownText(locator);
    if (now !== text) {
      text = now;
      since = Date.now();
    } else if (text !== '' && Date.now() - since >= hold) {
      break;
    }
  }
  return text;
}

// How long to wait for a field that is blank or absent. The first time in a list: `full`.
// After that a short wait - on every row an action ran on (it may still be rendering),
// otherwise only while the list's budget for this field lasts, so a legitimately empty
// column stays cheap.
function fieldWait(record, ctx, full) {
  if (!record) return full;
  const short = ctx.acted?.value ? LATER_FIELD_WAIT_MS : Math.min(LATER_FIELD_WAIT_MS, record.budget);
  return Math.min(short, full);
}

// Records how a wait ended: a field that turned up restores the budget, one that did not
// spends it.
function fieldWaited(waited, key, ctx, { found, spentMs }) {
  const record = waited.get(key) || { budget: LATER_FIELD_BUDGET_MS };
  if (found) record.budget = LATER_FIELD_BUDGET_MS;
  else if (waited.has(key) && !ctx.acted?.value) record.budget = Math.max(0, record.budget - spentMs);
  waited.set(key, record);
}



// True when it mattered which of several matching elements was read: they read
// differently, or a fallback was preferred to an ambiguous primary and reads none of what
// the primary matches.
async function changesResult({ locator, count, passedOver }) {
  if (count > 1) return new Set(await shownTexts(locator)).size > 1;
  if (!passedOver) return false;
  return !(await shownTexts(passedOver.locator)).includes(await shownText(locator));
}

// Adds one row to the per-field account of how fields were read.
function tallyReads(fieldReads, reads) {
  const add = (list, selector) => {
    if (typeof selector === 'string' && !list.includes(selector)) list.push(selector);
  };
  for (const [key, read] of Object.entries(reads)) {
    const tally = fieldReads[key] ||= { fallback: [], positional: [], ambiguous: [], unresolved: 0 };
    if (read.unresolved) tally.unresolved += 1;
    add(tally.fallback, read.fallback);
    if (read.positional) add(tally.positional, read.fallback);
    add(tally.ambiguous, read.ambiguous);
  }
}

// A value of a page, not of the item being repeated.
const isOfPage = (step) => step.kind === 'extract' && (step.scope === 'page' || step.scope === 'detail');

// A field pick has nothing sensible to fail INTO - "the page changed and this field
// is gone" is routine on a listing (a card without a location, a job with no posted
// date), not a reason to abort a run that is otherwise working. So this never throws:
// an unresolved candidate list writes null onto the row and is reported as a warning,
// never as an error that counts against the consecutive-failure budget.
async function runExtract(step, ctx) {
  // A value of a page (the item's own page, a single page) is read from the page, not from
  // the item: inside a foreach it joins every row, outside one it joins the page's own row.
  const ofPage = step.scope === 'page' || step.scope === 'detail';
  if (!ofPage && !ctx.item) {
    // Malformed flow (extract outside any foreach) - ir.js never produces this, but a
    // hand-edited flow.json could. Still don't throw; there's simply nothing to read.
    if (ctx.record) ctx.record[step.key] = null;
    note(ctx, 'warnings', { type: 'extract-outside-foreach', message: `field "${step.key}" is not inside a foreach; writing null` });
    return;
  }
  // The item's own page is only the one to read when it was opened: reading the list page
  // instead would put another page's value on the row without a sign.
  const detailMissing = step.scope === 'detail' && !(ctx.detailRef?.page && !ctx.detailRef.page.isClosed());
  if (detailMissing) {
    if (ctx.record) ctx.record[step.key] = null;
    if (ctx.reads) ctx.reads[step.key] = { unresolved: true };
    note(ctx, 'warnings', { type: 'extract-unresolved', message: `field "${step.key}" is on the item's own page, which was not opened; writing null` });
    ctx.stats.steps.push({ path: ctx.path, kind: 'extract', key: step.key, status: 'null' });
    return;
  }
  const root = ofPage ? pageAfter(step, ctx) : ctx.item;
  const selectors = ofPage
    ? step.selectors || []
    : step.relativeSelectors && step.relativeSelectors.length ? step.relativeSelectors : [''];

  // Per list (see runForeach): which fields have already been waited for, per kind.
  ctx.applied?.add(step.key);
  const { missing, blank } = ctx.fieldState ?? (ctx.fieldState = { missing: new Map(), blank: new Map() });
  const fullResolve = step.timeoutMs ?? ctx.opts.resolveWaitMs;
  const fullBlank = step.timeoutMs ?? Math.min(FIELD_WAIT_MS, ctx.opts.settleTimeoutMs);

  try {
    const waitMs = fieldWait(missing.get(step), ctx, fullResolve);
    const started = Date.now();
    const found = await resolveTarget(ctx, step, root, selectors, {
      what: `field "${step.key}"`,
      // locator.count() does not auto-wait (see candidates.js); poll against the same
      // shared deadline every other resolution in this file uses.
      waitMs,
      forRead: true,
    });
    const { locator, selector, candidateIndex } = found;
    // A positional fallback is taken only once the real target did not show: later rows
    // are not worth the full wait for it either.
    if (found.positional) {
      fieldWaited(missing, step, ctx, { found: false, spentMs: Date.now() - started });
    } else if (missing.has(step) && Date.now() - started > 100) {
      // It was waited for and did turn up: later rows are worth waiting on again.
      fieldWaited(missing, step, ctx, { found: true });
    }
    // The first match is read. Several matches are fine when they all say the same (a
    // wrapping label and its child span); changesResult reports it when they do not.
    let text = await shownText(locator.first());
    if (text === '') {
      const blankStarted = Date.now();
      const blankWait = fieldWait(blank.get(step), ctx, fullBlank);
      if (blankWait > 0) {
        text = await waitForFieldText(locator.first(), ctx, blankWait);
        fieldWaited(blank, step, ctx, { found: text !== '', spentMs: Date.now() - blankStarted });
      }
    }
    if (ctx.record) ctx.record[step.key] = text;
    if (ctx.reads) {
      ctx.reads[step.key] = {
        fallback: candidateIndex > 0 ? selector : null,
        positional: !!found.positional,
        ambiguous: await changesResult(found) ? selector : null,
      };
    }
    // Counted as a "step executed" the same as an action - a flow that ONLY extracts
    // fields (no click/fill) is a legitimate shape, and `actions === 0` is what both
    // verify.js and cli.js's `play` treat as "nothing happened, fail the run"; without
    // this a field-only flow would never be able to pass verification no matter how
    // many rows it correctly scraped.
    ctx.stats.actions += 1;
    ctx.stats.steps.push({ path: ctx.path, kind: 'extract', key: step.key, selector, candidateIndex, status: 'ok' });
  } catch (err) {
    redactError(ctx, err);
    if (err.code === 'SELECTOR_UNRESOLVED') {
      const record = missing.get(step);
      fieldWaited(missing, step, ctx, { found: false, spentMs: record ? Math.min(LATER_FIELD_WAIT_MS, record.budget) : 0 });
    }
    if (ctx.record) ctx.record[step.key] = null;
    if (ctx.reads) ctx.reads[step.key] = { unresolved: true };
    note(ctx, 'warnings', {
      type: 'extract-unresolved',
      message: `field "${step.key}" could not be resolved; writing null (${err.message.split('\n')[0]})`,
    });
    ctx.stats.steps.push({ path: ctx.path, kind: 'extract', key: step.key, status: 'null' });
  }
}

// Unlike runExtract, a failed assertion always fails the run - the whole point of this
// step kind is to say "the page rendered but the state/data looks wrong", distinctly
// from a vanished selector (SELECTOR_UNRESOLVED) or a watched selector drifting
// (DRIFT_BROKEN). Thrown as AssertionError (code ASSERT_FAILED) so cli.js can report it
// under its own exit code (src/constants.js#EXIT_CODE.ASSERT_FAILED) rather than lumping
// it in with either of those.
class AssertionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AssertionError';
    this.code = 'ASSERT_FAILED';
  }
}

function compareCount(actual, op, expected) {
  switch (op || 'eq') {
    case 'eq': return actual === expected;
    case 'gte': return actual >= expected;
    case 'lte': return actual <= expected;
    case 'gt': return actual > expected;
    case 'lt': return actual < expected;
    default: throw new Error(`unsupported count check op ${JSON.stringify(op)}`);
  }
}

// What a failed check asked for: call a function, then fail (the default), only warn, or
// leave the item out of the output.
async function checkFailed(step, ctx, err) {
  if (step.call) {
    await runCall({
      kind: 'call', handler: step.call, scope: step.scope, args: { check: step.check, failure: err.message },
    }, ctx);
  }
  const message = err.message.split('\n')[0];
  if (step.onFail === 'warn') {
    ctx.stats.actions += 1;
    note(ctx, 'warnings', { type: 'check-failed', message });
    return;
  }
  if (step.onFail === 'skip') {
    note(ctx, 'warnings', { type: 'row-skipped', message: `item left out: ${message}` });
    throw Object.assign(err, { skipRow: true });
  }
  throw err;
}

async function runAssert(step, ctx) {
  const check = step.check || {};
  const label = step.message || `assert ${check.type}`;
  const scopeName = step.scope || 'page';
  const isItemScoped = scopeName === 'item';
  // A check on a saved value looks at the row being built, not at the page.
  if (isItemScoped && !ctx.item && check.type !== 'field') {
    throw malformed('step is item-scoped but is not inside a foreach (malformed flow)');
  }

  const detailPage = ctx.detailRef?.page || ctx.page;
  const scope = isItemScoped ? ctx.item : (scopeName === 'detail' ? detailPage : ctx.page);
  const actingPage = scopeName === 'detail' ? detailPage : ctx.page;
  const selectors = isItemScoped ? step.relativeSelectors : step.selectors;

  const report = (passed, message) => ctx.opts.onAssert?.({
    path: ctx.path, passed, checkType: check.type, scope: scopeName, message: ctx.opts.secrets.redactDeep(message),
  });

  // Wrapped so every failure - from any check.type branch below - reaches exactly one
  // place that reports the outcome (ctx.opts.onAssert, the in-process hook a library
  // caller passes into runFlow()/play()/verify(), and a dedicated ASSERT_PASSED/
  // ASSERT_FAILED json-log line, the out-of-process channel any other consumer - a
  // shell script, a CI step, an n8n Execute Command node tailing `--log=json` - reacts
  // to instead of needing to embed JS). Both fire on a pass too, not just a failure per
  // the "run every assert" note above - a pass is exactly as reportable as a fail (e.g.
  // to extract-on-success), it just isn't fatal. `err instanceof Error &&
  // err.code === 'ASSERT_FAILED'` (not `instanceof AssertionError`) because this file's
  // AssertionError class and the one required by the checker script are different
  // objects if this module is ever loaded twice (npm dedup edge case) - the discriminant
  // that matters for reporting is the same `code` cli.js's exit-code check already keys
  // off, not identity.
  try {
    if (check.type === 'field') {
      const problem = fieldProblem(check, ctx.record);
      if (problem) throw new AssertionError(`${label}: ${problem}`);
    } else if (check.type === 'url') {
      const url = actingPage.url();
      const ok = check.op === 'equals' ? url === check.value : url.includes(check.value);
      if (!ok) {
        throw new AssertionError(`${label}: expected URL ${check.op === 'equals' ? 'to equal' : 'to contain'} ${JSON.stringify(check.value)}, got ${JSON.stringify(url)}`);
      }
    } else if (check.type === 'count') {
      // Deliberately NOT candidates.resolve() - a count check's whole point can be "expect
      // 0 matches" (e.g. a banner is gone), and resolve() treats a zero-match candidate as
      // a failure to fall back past rather than a valid answer. A count check therefore
      // always reads a single selector, not a ranked/fallback list.
      //
      // `locator.count()` itself is still an IMMEDIATE, non-waiting query (same invariant
      // as resolve()'s own comment above it), so a bare single read here fires the instant
      // the previous step's click returns - before an async render triggered by that click
      // has had a chance to land - and an `exists`/`multiple` check would then fail against
      // a page that simply hasn't caught up yet. Poll the same selector against one shared
      // deadline instead, same shape as resolve()'s loop, stopping the moment the check
      // passes; a genuine `not-exists` (count already 0) is still answered on the first,
      // fast pass with no added latency.
      const selector = (selectors && selectors[0]) ?? '';
      const locator = candidates.scopedLocator(scope, selector);
      const waitMs = step.timeoutMs ?? ctx.opts.resolveWaitMs;
      const deadline = Date.now() + Math.max(0, waitMs);
      let actual = await locator.count();
      while (!compareCount(actual, check.op, check.count) && Date.now() < deadline) {
        await sleep(150);
        actual = await locator.count();
      }
      if (!compareCount(actual, check.op, check.count)) {
        throw new AssertionError(`${label}: expected count ${check.op || 'eq'} ${check.count} for ${JSON.stringify(selector)}, got ${actual} `
          + `(waited ${waitMs}ms - raise this step's "timeoutMs" or timeouts.resolveWaitMs)`);
      }
    } else if (check.type === 'text-equals' || check.type === 'text-contains' || check.type === 'attribute') {
      let locator;
      try {
        ({ locator } = await resolveTarget(ctx, step, scope, selectors, { what: label }));
      } catch (err) {
        redactError(ctx, err);
        // Folded into ASSERT_FAILED rather than left as SELECTOR_UNRESOLVED - an assert's
        // own target not resolving IS the assertion failing ("expect this to be there"),
        // not a separate "an action's target vanished" signal.
        throw new AssertionError(`${label}: target could not be resolved (${err.message.split('\n')[0]})`);
      }
      if (check.type === 'attribute') {
        const actual = await locator.first().getAttribute(check.attribute);
        if (actual !== check.value) {
          throw new AssertionError(`${label}: expected attribute ${JSON.stringify(check.attribute)} to be ${JSON.stringify(check.value)}, got ${JSON.stringify(actual)}`);
        }
      } else {
        const text = await shownText(locator.first());
        const ok = check.type === 'text-equals' ? text === check.value : text.includes(check.value);
        if (!ok) {
          throw new AssertionError(`${label}: expected text ${check.type === 'text-equals' ? 'to equal' : 'to contain'} ${JSON.stringify(check.value)}, got ${JSON.stringify(text)}`);
        }
      }
    } else {
      throw new Error(`unsupported assert check type ${JSON.stringify(check.type)}`);
    }
  } catch (err) {
    redactError(ctx, err);
    if (err.code === 'ASSERT_FAILED') {
      logWarn(`${ctx.path}: ${err.message}`, { event: EVENT.ASSERT_FAILED, path: ctx.path, checkType: check.type });
      report(false, err.message);
      await checkFailed(step, ctx, err);
      return;
    }
    throw err;
  }

  // Counted as a "step executed", same reasoning as runExtract: an assert-only flow is a
  // legitimate shape and actions === 0 is what play/verify treat as "nothing happened".
  ctx.stats.actions += 1;
  ctx.stats.steps.push({ path: ctx.path, kind: 'assert', status: 'ok' });
  logInfo(`${ctx.path}: ${label} passed`, { event: EVENT.ASSERT_PASSED, path: ctx.path, checkType: check.type });
  report(true, label);
}

// A pause of a set length, for what a page does on a timer with nothing to watch for.
async function runWait(step, ctx) {
  await sleep(step.ms);
  ctx.stats.steps.push({ path: ctx.path, kind: 'wait', status: 'ok' });
}

// Scrolls the page, or an element into view, then waits for what that brings.
async function runScroll(step, ctx) {
  // On the item's own page when the step was recorded there.
  const page = pageAfter(step, ctx);
  const mark = await waits.markActivity(ctx.activity, page);
  if (step.to === 'element') {
    const { locator } = await resolveTarget(ctx, step, page, step.selectors, { what: 'scroll target', requireVisible: true, preferUnique: true });
    await locator.first().evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  } else {
    await page.evaluate((top) => window.scrollTo({
      top: top ? 0 : document.documentElement.scrollHeight, behavior: 'instant',
    }), step.to === 'top');
  }
  await settleAfterAction(ctx, page, mark, 'scroll');
  ctx.stats.steps.push({ path: ctx.path, kind: 'scroll', status: 'ok' });
}

// A false condition is an answer, not a failure; evaluateCondition throws when there is
// no answer to give, and that is an ordinary step error.
async function runIf(step, ctx) {
  const { condition } = step;
  const scopeName = condition.relativeSelectors ? 'item' : step.scope || 'page';
  if (scopeName === 'item' && !ctx.item) {
    throw malformed('step is item-scoped but is not inside a foreach (malformed flow)');
  }
  const page = scopeName === 'detail' ? ctx.detailRef?.page || ctx.page : ctx.page;
  // So its requests are counted from here on, if nothing watched it yet.
  ctx.activity.watch(page);

  const { result, settled, match } = await evaluateCondition(condition, {
    page,
    scope: scopeName === 'item' ? ctx.item : page,
    quietMs: ctx.opts.quietMs,
    settleTimeoutMs: ctx.opts.settleTimeoutMs,
    loading: ctx.activity.loading,
    crashed: ctx.activity.crashed,
  });

  const branch = result ? 'then' : 'else';
  const label = describeCondition(condition);
  if (match?.index > 0) {
    onFallbackFor(ctx)({
      what: 'if condition',
      selector: match.selector,
      candidateIndex: match.index,
      reason: 'the primary candidate no longer matches',
    });
  }
  const counts = ctx.stats._branches.get(step) || { then: 0, else: 0 };
  counts[branch] += 1;
  ctx.stats._branches.set(step, counts);
  ctx.stats.steps.push({ path: ctx.path, kind: 'if', branch, status: 'ok' });
  logInfo(`${ctx.path}if ${label}: ${result} -> ${branch}`, { event: EVENT.BRANCH_TAKEN, path: ctx.path, branch });

  if (!settled) {
    noteOnce(ctx, 'condition-unsettled', `condition ${label} was answered (${result}) although the page never went quiet`);
  }
  if (!result && step.expect === 'usually-true') {
    noteOnce(ctx, 'expect-false', `condition ${label} was false although the flow expects it "usually-true" `
      + '(reported once; see the branch counts for how often)');
  }
  await runSteps(step[branch], { ...ctx, path: `${ctx.path}if.${branch}/` });
}

// One warning per logical step, however many items or pages it runs on.
function noteOnce(ctx, type, message) {
  const key = `${ctx.path.replace(/\[\d+\]/g, '[*]')}|${type}`;
  if (ctx.stats._noted.has(key)) return;
  ctx.stats._noted.add(key);
  note(ctx, 'warnings', { type, message });
}

async function runCall(step, ctx) {
  const scopeName = step.scope || 'page';
  if (scopeName === 'item' && !ctx.item) {
    throw malformed('step is item-scoped but is not inside a foreach (malformed flow)');
  }
  const page = scopeName === 'detail' ? ctx.detailRef?.page || ctx.page : ctx.page;
  const { handlers, handlersAllowPage, maxHandlerCalls, secrets } = ctx.opts;
  if (ctx.stats._handlerCalls >= maxHandlerCalls) {
    throw new HandlerError(`handler ${JSON.stringify(step.handler)} not called: this run reached its limit of ${maxHandlerCalls} `
      + 'handler calls (raise --max-handler-calls / maxHandlerCalls if that is intended)');
  }
  ctx.stats._handlerCalls += 1;
  const entry = { path: ctx.path, handler: step.handler, status: 'failed' };
  ctx.stats.calls.push(entry);

  // With the raw page a handler can act on it, so wait afterwards as after an action.
  const mark = handlersAllowPage ? await waits.markActivity(ctx.activity, page) : null;
  const { durationMs, output } = await runHandler({
    name: step.handler,
    fn: handlers.get(step.handler),
    timeoutMs: step.timeoutMs,
    stepPath: ctx.path,
    args: structuredClone(step.args ?? {}),
    fields: ctx.record ?? {},
    page,
    scope: scopeName === 'item' ? ctx.item : page,
    secrets,
    allowPage: handlersAllowPage,
    trap: ctx.opts.strayTrap,
  });
  Object.assign(entry, { status: 'ok', durationMs, ...(output !== undefined && { output }) });
  ctx.stats.actions += 1;
  ctx.stats.steps.push({ path: ctx.path, kind: 'call', handler: step.handler, status: 'ok' });
  if (mark && !page.isClosed()) {
    if (ctx.acted) ctx.acted.value = true;
    await settleAfterAction(ctx, page, mark, 'call');
  }
}

async function runRepeat(step, ctx) {
  // `ctx.opts.repeatMaxTimes` is config's "you probably did not mean that many pages"
  // guard (default 50, see config.js) - distinct from HARD_LOOP_CEILING, the runaway
  // backstop (10000) that applies regardless of any config. Both cap the same number;
  // HARD_LOOP_CEILING is never configurable, so it is always the outermost Math.min.
  const times = Math.min(step.times ?? ctx.opts.repeatDefaultTimes, ctx.opts.repeatMaxTimes, HARD_LOOP_CEILING);
  const settleSelector = step.settle?.selector;
  const settleTimeout = step.settle?.timeoutMs ?? ctx.opts.settleTimeoutMs;

  // Shared with runAction so the loop-advance step can report "there was nothing
  // left to click", which is the normal way a paginated flow ends.
  const repeatExit = step.untilGone ? { selector: step.untilGone, done: false } : null;
  // The lists this repeat pages through: the foreach blocks directly in its body, when
  // something after them advances. A list read AFTER the advance has already turned.
  const body = step.body || [];
  const flat = inlineBranches(body);
  const lastList = flat.map((s) => s.kind).lastIndexOf('foreach');
  const pagedSteps = flat.slice(lastList + 1).some((s) => s.kind === 'action')
    ? flat.filter((s) => s.kind === 'foreach')
    : [];
  // False for a hand-edited untilGone that no body action names: whether the advance
  // ran cannot then be observed, so it is assumed to have.
  const advances = (s) => s.kind === 'action' && s.selectors?.includes(step.untilGone);
  const linked = flat.some(advances);
  // Every advance click sits inside an if, which may skip it without runAction ever
  // seeing that the control is gone.
  const guarded = linked && !body.some(advances);
  // Columns seen changing on their own (live prices), per foreach, for this whole loop.
  const volatile = new Map(pagedSteps.map((s) => [s, new Set()]));
  // The new rows a page-turn wait just watched hold steady, per foreach.
  let known = new Map();

  // Shared by reference across every iteration of THIS repeat (created once, here,
  // not per-iteration) so a nested foreach can tell "the advance control appended to
  // the same list" (a "Load More" button) from "the advance control replaced it with
  // a new page" (real pagination) - see runForeach. Keyed by the foreach step object
  // itself, so a repeat with more than one foreach in its body tracks each separately.
  const foreachProgress = new Map();

  for (let i = 0; i < times; i += 1) {
    // Reset every iteration - each page-turn is judged on its own, not cumulatively.
    // `runForeach` sets `checked` only when it's actually inside this repeat's body
    // (nothing to check for a repeat with no foreach at all), and sets `sawNew` using
    // the same same-list-vs-new-page comparison it already makes for `foreachProgress`.
    const noNewItems = { checked: false, sawNew: false };
    // What each foreach saw this iteration, refreshed right before the advance click.
    const lists = new Map();
    if (repeatExit) {
      repeatExit.clicked = false;
      repeatExit.beforeAdvance = async (advanceStep) => {
        let watched = false;
        for (const [foreachStep, list] of lists) {
          const snapshot = await list.read().catch(() => null);
          if (!snapshot?.count || waits.isPlaceholder(snapshot)) continue;
          waits.observeVolatile(list.previous, snapshot, list.volatile);
          list.previous = snapshot;
          // What the body left on the rows it walked is what "already read" looks like.
          if (list.record.snapshot.count === snapshot.count) list.record.snapshot = snapshot;
          watched ||= pagedSteps.includes(foreachStep) && snapshot.rows.some(Boolean);
        }
        // Only the last step's own load can be left to the page-turn wait, and only when
        // the loop will go on to one.
        const lastActing = body.findLast((s) => s.kind !== 'wait' && s.kind !== 'scroll');
        return watched && advanceStep === lastActing && noNewItems.sawNew;
      };
    }
    const iterCtx = { ...ctx, path: `${ctx.path}repeat[${i}]/`, repeatExit, foreachProgress, noNewItems, lists, volatile, known };
    const before = settleSelector ? await safeText(ctx.page, settleSelector) : null;

    let failed = false;
    let listFailed = false;
    try {
      await withPageRow(step.body, iterCtx, (rowCtx) => runSteps(step.body, rowCtx));
    } catch (err) {
      if (isFatal(err)) throw err;
      failed = true;
      listFailed = err.code === 'LIST_INCOMPLETE';
      recordStepError(iterCtx, err);
      await handleError(iterCtx, err, `repeat-${i}`);
    }
    ctx.stats.repeatIterations += 1;
    // A repeat iteration is a page - the chunk boundary a paginated flow's output
    // should preferably flush on (see CHUNK_BYTES_LIMIT's comment for the fallback
    // when there's no repeat block at all). Forced regardless of how small the page's
    // own byte count is, since "flush every page" is the point, not "flush once
    // pages add up to ~1MB".
    maybeFlushChunk(ctx.stats, ctx.opts, { force: true });

    // A list that could not be read in full: the run has failed, and trying the same page
    // again only spends the same wait.
    if (listFailed) break;

    if (repeatExit?.clicked) ctx.stats._advances.set(step, true);
    else if (guarded && !ctx.stats._advances.has(step)) ctx.stats._advances.set(step, false);

    // An if decided not to advance. That ends the loop normally only when the control is
    // finished; with it still enabled the condition is wrong, or pages are being missed.
    if (guarded && !failed && !repeatExit.done && !repeatExit.clicked) {
      if (!(await candidates.isGoneOrDisabled(ctx.page, step.untilGone)).gone) {
        await handleSkippedAdvance(step, iterCtx, `repeat-${i}`);
        break;
      }
      repeatExit.done = true;
    }

    if (repeatExit?.done) {
      logInfo(`${ctx.path}repeat: stopping after ${i + 1} iteration(s) - nothing left to advance to`, { path: ctx.path });
      break;
    }

    if (noNewItems.checked && !noNewItems.sawNew) {
      logInfo(`${ctx.path}repeat: stopping after ${i + 1} iteration(s) - the last page yielded no new items`, { path: ctx.path });
      break;
    }

    // A list with no text at all has no identities to compare; it falls through to the
    // plain settle check below.
    const pagedLists = pagedSteps.filter((s) => lists.get(s)?.previous.rows.some(Boolean));
    const paged = pagedLists.map((s) => lists.get(s));
    const advanced = !linked || !!repeatExit?.clicked;
    const turnWait = { timeoutMs: settleTimeout, window: () => listWindow(ctx) };
    const stall = { timeoutMs: settleTimeout, label: `repeat-${i}` };

    if (i === times - 1) {
      if (!repeatExit || !advanced) break;
      const turn = paged.length ? await waits.waitForPageTurn(paged, turnWait) : null;
      if (turn && !turn.turned) await handleStalledPage(step, iterCtx, stall);
      else await warnIfTruncated(step, iterCtx, times, !!turn);
      break;
    }

    // Deliberately NOT re-checking `untilGone` here. The body is what advances the
    // loop, so by this point we are already looking at the next page - and "there is
    // no page after this one" is not a reason to skip the page we just loaded. Doing
    // the check here dropped the entire last page of every site. The one correct exit
    // is `repeatExit.done` above: the advance action itself found nothing to click.
    if (paged.length && (repeatExit || settleSelector)) {
      // An advance action that never ran (the body failed first) has nothing to wait for.
      if (repeatExit && !advanced) continue;
      const turn = await waits.waitForPageTurn(paged, turnWait);
      if (turn.turned) {
        known = new Map(pagedLists.map((s, n) => [s, turn.snapshots[n]]));
        continue;
      }
      if (!(await handleStalledPage(step, iterCtx, stall))) break;
    } else if (settleSelector) {
      await waitForTextChange(ctx.page, settleSelector, before, settleTimeout, iterCtx);
    }
  }
}

// No new rows appeared after the advance action. Returns false when the loop must stop.
//
//   no untilGone              -> nothing to judge the control by: warn and carry on.
//   control gone/disabled     -> the normal end of a paginated list.
//   enabled, allowNoopAdvance -> a site whose last "Next" stays enabled and does nothing,
//                                as the flow says: warn and stop.
//   enabled otherwise         -> pagination is not working: a step error. The two look
//                                identical from here, so only the flow's author can say.
async function handleStalledPage(step, ctx, { timeoutMs, label }) {
  const waited = `the list showed no new rows within ${timeoutMs}ms`;
  const setting = "raise this repeat's settle.timeoutMs (or timeouts.settleMs) if the site is just slow";
  if (!step.untilGone) {
    note(ctx, 'warnings', { type: 'settle-timeout', message: `${waited}; continuing anyway - ${setting}` });
    return true;
  }
  const { gone, reason } = await candidates.isGoneOrDisabled(ctx.page, step.untilGone);
  if (gone) {
    logInfo(`${ctx.path}repeat: stopping - ${waited} and the advance control is finished (${reason})`, { path: ctx.path });
    return false;
  }
  const control = `${JSON.stringify(step.untilGone)} is still enabled`;
  if (step.allowNoopAdvance) {
    note(ctx, 'warnings', {
      type: 'advance-no-op',
      message: `${waited} although ${control}; stopping here as allowNoopAdvance is set - ${setting}`,
    });
    return false;
  }
  await failPageTurn(ctx, `page did not turn: ${waited} although ${control} - ${setting}, `
    + 'or set "allowNoopAdvance": true on this repeat if the last page\'s control does nothing', label);
  return false;
}

async function failPageTurn(ctx, message, label) {
  const err = new Error(message);
  err.code = 'page-turn-failed';
  recordStepError(ctx, err);
  await handleError(ctx, err, label);
}

async function handleSkippedAdvance(step, ctx, label) {
  const skipped = `the advance step's if did not run it although ${JSON.stringify(step.untilGone)} is still enabled`;
  if (step.allowNoopAdvance) {
    note(ctx, 'warnings', { type: 'advance-no-op', message: `${skipped}; stopping here as allowNoopAdvance is set` });
    return;
  }
  await failPageTurn(ctx, `page did not turn: ${skipped} - fix the if's condition, or set `
    + '"allowNoopAdvance": true on this repeat if the last page keeps the control', label);
}

// The `times` limit ended the loop. If the final advance led to new rows, or (with no
// list to compare) the control is still offering to, there is data this run did not read.
async function warnIfTruncated(step, ctx, times, turned) {
  if (!turned && (await candidates.isGoneOrDisabled(ctx.page, step.untilGone)).gone) return;
  note(ctx, 'warnings', {
    type: 'truncated',
    message: `repeat stopped at its limit of ${times} iteration(s) while ${JSON.stringify(step.untilGone)} `
      + "could still advance; raise this repeat's \"times\" (and repeat.maxTimes) to collect the rest",
  });
}

// One row per iteration, pre-seeded with every field this foreach tags so the column set
// stays identical across rows even when the body errors out partway through. `null` when
// the body extracts nothing - no row is pushed.
function prepareRow(iterCtx, fieldKeys) {
  iterCtx.record = fieldKeys.length ? Object.fromEntries(fieldKeys.map((k) => [k, null])) : null;
  iterCtx.reads = fieldKeys.length ? {} : null;
}

// Pushed whether or not the iteration succeeded - a row with some fields still null
// (because the body errored before reaching them) is more useful to a caller than a
// silently missing row. A row that is null across every field, though, carries nothing at
// all (see isEmptyRecord) and is only counted, so a run's report can still say how many
// were swept aside.
function emitRow(ctx, iterCtx, branchKeys) {
  if (!iterCtx.record) return;
  const empty = isEmptyRecord(iterCtx.record);
  // Dropped rows too: a field found nowhere on a row is part of how it was read.
  tallyReads(ctx.stats.fieldReads, iterCtx.reads);
  for (const key of branchKeys) {
    const tally = ctx.stats.conditionalFields[key] ||= { ran: 0, skipped: 0, skippedRows: 0 };
    const ran = iterCtx.applied.has(key);
    tally[ran ? 'ran' : 'skipped'] += 1;
    if (!ran && !empty) tally.skippedRows += 1;
  }
  if (empty) {
    ctx.stats.emptyRecordsSkipped += 1;
    return;
  }
  // Redacted here, before the row can reach the caller or the disk.
  const row = ctx.opts.secrets.redactDeep(iterCtx.record);
  const hidden = Object.values(row).filter((cell) => JSON.stringify(cell)?.includes('[redacted:')).length;
  ctx.stats.redactedCells += hidden;
  ctx.stats.redactedRows += hidden ? 1 : 0;
  ctx.stats.records.push(row);
  ctx.stats._pending.push(row);
  ctx.stats._pendingBytes += JSON.stringify(row).length;
  maybeFlushChunk(ctx.stats, ctx.opts);
}

// A row of a copied list (list-reader.js): what runExtract records, from the copy.
async function readCopiedRow(steps, row, iterCtx) {
  // The capture holds the fields in the order of the extract steps.
  let field = 0;
  for (const [j, step] of steps.entries()) {
    const ctx = { ...iterCtx, path: `${iterCtx.path}${j}:` };
    if (step.kind === 'assert') {
      await runAssert(step, ctx);
      continue;
    }
    if (isOfPage(step)) {
      await runExtract(step, ctx);
      continue;
    }
    const selectors = selectorsOf(step);
    const cell = readCell(row.cells[field++], selectors);
    ctx.record[step.key] = cell ? cell.text : null;
    if (!cell) {
      ctx.reads[step.key] = { unresolved: true };
      note(ctx, 'warnings', {
        type: 'extract-unresolved',
        message: `field "${step.key}" could not be resolved; writing null (none of `
          + `${selectors.map((s) => JSON.stringify(s)).join(', ')} matched)`,
      });
      ctx.stats.steps.push({ path: ctx.path, kind: 'extract', key: step.key, status: 'null' });
      continue;
    }
    const { selector, candidateIndex } = cell;
    if (candidateIndex > 0) {
      onFallbackFor(ctx)({
        what: `field "${step.key}"`, selector, candidateIndex,
        reason: `primary candidate ${JSON.stringify(selectors[0])} does not match exactly one element`,
      });
    }
    ctx.reads[step.key] = {
      fallback: candidateIndex > 0 ? selector : null,
      positional: cell.positional,
      ambiguous: cell.ambiguous,
    };
    ctx.stats.actions += 1;
    ctx.stats.steps.push({ path: ctx.path, kind: 'extract', key: step.key, selector, candidateIndex, status: 'ok' });
  }
}

// Only steps that read can be answered from one capture: a click needs the live row. A
// check on a saved value reads nothing from the page.
const isValueCheck = (step) => step.kind === 'assert' && step.check?.type === 'field' && !step.call;
const readsOnly = (steps) => !!steps?.some((step) => step.kind === 'extract')
  && steps.every((step) => (step.kind === 'extract' || isValueCheck(step)) && !step.waitFor && !step.pauseMs);

// Does this step look at the current row?
const needsRow = (step) => (step.kind === 'extract' && !isOfPage(step)) || step.kind === 'foreach'
  || (step.scope === 'item' && step.check?.type !== 'field')
  || !!step.condition?.relativeSelectors;

// How many rows each page of a paged list gave. A list that adds to itself ("Load More")
// has no pages to compare, and one marked "shortPages": "allow" is not compared.
function tallyPage(step, ctx, { nested, rows, appended = false }) {
  if (nested || !ctx.foreachProgress) return;
  // One entry per run of the repeat that turns these pages: only its own index goes.
  const key = ctx.path.replace(/\[\d+\](?=[^[]*$)/, '[*]');
  if (appended || step.shortPages === 'allow' || ctx.stats.pageRows[key] === null) {
    ctx.stats.pageRows[key] = null;
  } else (ctx.stats.pageRows[key] ||= []).push(rows);
}

async function runForeach(step, ctx) {
  // Resolved fresh every iteration, never cached: any navigation inside the body
  // detaches every handle from the previous document. Playwright locators are lazy,
  // but the *candidate that won* can also change once the DOM is replaced.
  // `polling` marks a repeated look at a list that may be mid-change: one pass over the
  // candidates, and no fallback report for whatever happens to match in that instant.
  const resolveItems = async (subCtx, { polling = false } = {}) => {
    const shared = polling ? { waitMs: 0, onFallback: undefined } : {};
    // A list inside a list belongs to the enclosing item and is looked for only there, with
    // the usual wait: falling back to the whole page would give an item whose list is late
    // (or missing) another item's entries. Its parent selectors are relative to the item.
    const root = ctx.item || ctx.page;
    const parent = await resolveTarget(subCtx, step, root, step.parentSelectors, {
      what: 'foreach parent',
      requireUnique: true,
      ...shared,
    });
    return resolveTarget(subCtx, step, parent.locator, step.itemSelectors, { what: 'foreach items', ...shared });
  };

  const bodySteps = inlineBranches(step.body).filter((s) => s.kind === 'extract');
  // Only a value inside the item comes out of the copy of the list.
  const fieldSteps = bodySteps.filter((s) => !isOfPage(s));

  // candidates.resolve() returns as soon as a candidate matches ANYTHING non-zero - the
  // right behavior for "has this list shell appeared yet", but wrong for a list that is
  // still moving. So a single look is never trusted: see list-reader.js.
  // A list inside another list's item is not one the enclosing repeat pages through.
  const nested = !!ctx.item;
  const volatile = (!nested && ctx.volatile?.get(step)) || new Set();
  const source = listSource(ctx.page, (isFirst) => resolveItems(ctx, { polling: !isFirst }), fieldSteps);
  const readOptions = {
    quietMs: ctx.opts.quietMs,
    resolveWaitMs: ctx.opts.resolveWaitMs,
    settleTimeoutMs: ctx.opts.settleTimeoutMs,
    timeoutMs: step.timeoutMs ?? ctx.opts.settleTimeoutMs,
    expectedCount: step.expectedCount,
    usualCount: nested ? undefined : ctx.foreachProgress?.get(step)?.snapshot.count,
    window: () => listWindow(ctx, { nested }),
    known: nested ? undefined : ctx.known?.get(step),
    observe: (before, after) => waits.observeVolatile(before, after, volatile),
    fetching: () => ctx.activity.pendingData(ctx.page, ctx.opts.settleTimeoutMs),
    stated: !nested && step.statedCount !== 'ignore',
    // A nested list is scrolled only within a scroll box of its own.
    scroll: step.scroll === false ? false : nested ? 'own' : true,
  };
  let first = await readAll(source, readOptions);
  // "At least N items" (the first page of a paged list): wait for them, then fail.
  if (step.minCount && !ctx.foreachProgress?.get(step)) {
    const deadline = Date.now() + (step.timeoutMs ?? ctx.opts.settleTimeoutMs);
    while (first.rows.length < step.minCount) {
      if (Date.now() >= deadline) {
        throw Object.assign(new Error(`the list shows ${first.rows.length} item(s), fewer than the ${step.minCount} `
          + 'this step requires ("minCount")'), { code: 'LIST_INCOMPLETE' });
      }
      await sleep(ctx.opts.quietMs);
      first = await readAll(source, readOptions);
    }
  }
  const total = first.snapshot.count;

  if (step.expectedCount && total !== step.expectedCount) {
    note(ctx, 'warnings', {
      type: 'item-count-drift',
      message: `foreach matched ${total} item(s), expected ${step.expectedCount} at record time`,
    });
  }
  if (total === 0) {
    tallyPage(step, ctx, { nested, rows: 0 });
    note(ctx, 'warnings', { type: 'empty-foreach', message: 'foreach matched 0 items; body will not run' });
    return;
  }

  const itemSelector = first.selector;
  logInfo(`${ctx.path}foreach: ${total} item(s) via ${JSON.stringify(itemSelector)}`, { path: ctx.path });

  // Pre-seed every iteration's row with the flow's own field keys, in the order they
  // were tagged. This is what keeps CSV columns consistent even when a step earlier in
  // the body fails and aborts the rest of the iteration before every extract step runs -
  // the fields that never got reached simply stay null instead of the row missing keys
  // other rows have. `null` when there are no extract steps at all in this body: nothing
  // to accumulate, so no row is pushed per iteration below.
  const fieldKeys = [...new Set(bodySteps.map((s) => s.key))];
  const hasFields = fieldKeys.length > 0;
  // Fields only an if branch of this body extracts: a row may legitimately never try them.
  const always = new Set((step.body || []).filter((s) => s.kind === 'extract').map((s) => s.key));
  const branchKeys = fieldKeys.filter((key) => !always.has(key));

  // A "Load More" advance control appends to the SAME list rather than replacing it
  // with a new page - without this, every repeat iteration would re-walk the items
  // already visited on top of whatever just got appended. waits.resumeList compares row
  // identities with the previous iteration's to tell the two apart. Only possible when
  // nested inside a repeat at all - `ctx.foreachProgress` is threaded in by runRepeat and
  // absent for a bare, top-level foreach.
  const progress = nested ? undefined : ctx.foreachProgress;
  const prev = progress?.get(step);
  const resume = prev ? waits.resumeList(prev.snapshot, first.snapshot, volatile) : null;
  const todo = resume ? resume.unseen : Array.from({ length: total }, (_, i) => i);
  const record = { snapshot: first.snapshot };
  if (!nested) {
    ctx.lists?.set(step, {
      previous: first.snapshot,
      record,
      volatile,
      read: () => snapshotNow(source),
    });
  }

  if (resume?.changed) {
    note(ctx, 'warnings', {
      type: 'list-changed',
      message: `${resume.changed} row(s) already read have changed since; not reading them again`,
    });
  }
  if (resume?.suspicious) {
    note(ctx, 'warnings', {
      type: 'list-restart',
      message: `the list does not continue the previous one although it grew or shares rows with it; `
        + `reading all ${total} rows - check the output for duplicates`,
    });
  }
  if (!todo.length) {
    logInfo(`${ctx.path}foreach: no new items since last time (still ${total}) - nothing to do this round`, { path: ctx.path });
  }

  // Tell the enclosing repeat (if any) whether this page-turn actually produced
  // anything new, reusing the exact comparison above rather than a second one - a
  // first sighting (no `prev` yet) always counts as "new" so a normal loop still
  // gets to run at least once before this can end it.
  if (ctx.noNewItems && !nested) {
    ctx.noNewItems.checked = true;
    if (!prev || todo.length > 0) ctx.noNewItems.sawNew = true;
  }

  tallyPage(step, ctx, { nested, rows: todo.length, appended: resume?.resumed && total > prev.snapshot.count });

  const fieldState = { missing: new Map(), blank: new Map() };
  const copied = readsOnly(step.body);
  const identity = copied ? null : rowIdentity(first.rows, source.fields, volatile, { windowed: first.windowed });

  for (const i of todo) {
    const iterCtx = {
      ...ctx, path: `${ctx.path}foreach[${i}]/`, fieldState, acted: { value: false }, applied: new Set(), pin: null,
    };

    if (copied) {
      prepareRow(iterCtx, fieldKeys);
      let skip = false;
      try {
        await readCopiedRow(step.body, first.rows[i], iterCtx);
        ctx.stats.foreachIterations += 1;
      } catch (err) {
        if (isFatal(err)) throw err;
        skip = !!err.skipRow;
        if (skip) ctx.stats.foreachIterations += 1;
        else {
          recordStepError(iterCtx, err);
          await handleError(iterCtx, err, `foreach-${i}`);
        }
      }
      if (skip) ctx.stats.skippedRows += 1;
      else emitRow(ctx, iterCtx, branchKeys);
      continue;
    }

    // The row is found by what it says, not where it was: see list-reader.js#pinRow.
    iterCtx.pin = pinRow(source, identity, i, ctx.opts);
    iterCtx.item = iterCtx.pin.locator;
    // Shared by reference so a step can hand the detail tab to the steps after it.
    // Per-iteration, so one item's tab can never leak into the next.
    iterCtx.detailRef = { page: null, ownTab: false };
    prepareRow(iterCtx, fieldKeys);

    let reset = false;
    let skip = false;
    try {
      await runSteps(step.body, iterCtx);
      ctx.stats.foreachIterations += 1;
    } catch (err) {
      if (isFatal(err)) throw err;
      // A step in the body navigated and came back to a list that started over.
      reset = err.code === 'LIST_RESET';
      skip = !!err.skipRow;
      if (skip) ctx.stats.foreachIterations += 1;
      else {
        recordStepError(iterCtx, err);
        await handleError(iterCtx, err, `foreach-${i}`);
      }
    } finally {
      // Even on failure: never leave a detail tab open, or a 20-item run ends with 20
      // orphaned tabs and the memory to match.
      if (iterCtx.detailRef.ownTab) {
        await iterCtx.detailRef.page.close().catch(() => {});
      }
      if (skip) ctx.stats.skippedRows += 1;
      else emitRow(ctx, iterCtx, branchKeys);
    }
    if (reset) break;
  }

  progress?.set(step, record);
}

// Values of a page taken outside any "For each item": one row of their own for a page, or
// for each round of the repeat that turns pages.
async function withPageRow(steps, ctx, run) {
  const extracts = inlineBranches(steps).filter((s) => s.kind === 'extract');
  if (!extracts.length) return run(ctx);
  const keys = [...new Set(extracts.map((s) => s.key))];
  const always = new Set((steps || []).filter((s) => s.kind === 'extract').map((s) => s.key));
  const rowCtx = {
    ...ctx, fieldState: { missing: new Map(), blank: new Map() }, acted: { value: false }, applied: new Set(),
  };
  prepareRow(rowCtx, keys);
  try {
    return await run(rowCtx);
  } finally {
    emitRow(ctx, rowCtx, keys.filter((key) => !always.has(key)));
  }
}

function warnAboutRedaction(stats, secrets) {
  for (const name of secrets.shortNames()) {
    logWarn(`secret ${name} is shorter than ${SHORT_SECRET_LENGTH} characters: every match of it, in any letter case, `
      + 'is redacted, so ordinary text in rows and logs may be replaced too');
  }
  if (stats.redactedCells) {
    logWarn(`${stats.redactedCells} cell(s) in ${stats.redactedRows} row(s) held a secret value and were `
      + 'replaced with [redacted:NAME]');
  }
}

// Ends the whole run, from however deep in the loops: too many failures in a row, a
// failed handler call, or something the security policy refuses - which no later step may
// be allowed to ignore.
const isFatal = (err) => err.fatal || err instanceof PolicyError || err.code === 'HANDLER_FAILED';

function recordStepError(ctx, err) {
  redactError(ctx, err);
  ctx.stats.steps.push({ path: err.stepPath ?? ctx.path, kind: 'error', status: 'failed', message: err.message.split('\n')[0] });
}

async function handleError(ctx, err, label) {
  redactError(ctx, err);
  ctx.stats.consecutiveErrors += 1;
  const withheld = artifactsWithheld(ctx);
  const artifacts = await saveFailureArtifacts(ctx, label);
  const saved = artifacts ? ` (artifacts: ${artifacts}.png/.html)` : '';
  note({ ...ctx, path: err.stepPath ?? ctx.path }, 'errors', {
    type: err.code || 'step-failed',
    message: `${err.message.split('\n')[0]}${withheld ? ` (${withheld})` : saved}`,
  });
  if (ctx.stats.consecutiveErrors >= ctx.opts.maxConsecutiveErrors) {
    const fatal = new Error(`${ctx.stats.consecutiveErrors} consecutive step failures - aborting the run`);
    fatal.fatal = true;
    throw fatal;
  }
}

async function runStep(step, ctx) {
  switch (step.kind) {
    case 'action': return runAction(step, ctx);
    case 'extract': return runExtract(step, ctx);
    case 'assert': return runAssert(step, ctx);
    case 'repeat': return runRepeat(step, ctx);
    case 'foreach': return runForeach(step, ctx);
    case 'if': return runIf(step, ctx);
    case 'call': return runCall(step, ctx);
    case 'wait': return runWait(step, ctx);
    case 'scroll': return runScroll(step, ctx);
    default:
      note(ctx, 'warnings', { type: 'unknown-step', message: `unknown step kind ${JSON.stringify(step.kind)}, skipped` });
      return SKIPPED;
  }
}

async function runSteps(steps, ctx) {
  for (let i = 0; i < (steps || []).length; i += 1) {
    if (ctx.opts.cancelled) throw Object.assign(new Error('the run was stopped'), { fatal: true });
    const step = steps[i];
    const stepCtx = { ...ctx, path: `${ctx.path}${i}:` };
    const { waitFor } = step;
    try {
      if (ctx.pin && needsRow(step) && (await ctx.pin()).changed) {
        note(stepCtx, 'warnings', { type: 'row-changed', message: 'this row changed after the list was first read' });
      }
      // "changed" needs the before-value, so it is read ahead of the step.
      const before = waitFor?.state === 'changed'
        ? await waits.elementText(pageAfter(step, stepCtx), waitFor.selector)
        : undefined;

      const result = await runStep(step, stepCtx);
      if (result !== SKIPPED) {
        if (waitFor) await applyWaitFor(step, stepCtx, before);
        if (step.pauseMs) await sleep(step.pauseMs);
      }
    } catch (err) {
      redactError(ctx, err);
      // The innermost step that raised it names the error.
      if (!err.fatal) err.stepPath ??= stepCtx.path;
      throw err;
    }
    if (['action', 'assert', 'call'].includes(step.kind)) ctx.stats.consecutiveErrors = 0;
  }
}

// --- entry point --------------------------------------------------------------

const CLOSE_GRACE_MS = 10000;

// A scheduled run that hangs (a page whose script never yields, a download that never ends)
// would hold its locks for good and block every run after it.
async function withinRunLimit(ctx, work) {
  const { maxRunMs } = ctx.opts;
  if (!maxRunMs) return work;
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`the run took longer than ${maxRunMs}ms and was stopped - raise timeouts.runMs (0 for no limit)`);
      err.fatal = true;
      logError(err.message, { event: EVENT.STEP_FAILED, path: '' });
      // From here the steps still running may not report anything or start anything.
      ctx.opts.cancelled = true;
      ctx.stats.timedOut = true;
      reject(err);
    }, Math.min(maxRunMs, 2 ** 31 - 1));
  });
  // What the abandoned steps throw once the page is gone is of no interest.
  work.catch(() => {});
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
    if (ctx.opts.cancelled) await Promise.race([ctx.page.close().catch(() => {}), sleep(CLOSE_GRACE_MS)]);
  }
}

// Waits for the downloads of the run and reports them. One that failed fails the run.
async function collectDownloads(ctx, events) {
  try {
    if (!ctx.opts.cancelled) {
      // A download that never ends is bounded by what is left of the run.
      const { maxRunMs, startedAt } = ctx.opts;
      const left = maxRunMs ? Math.max(CLOSE_GRACE_MS, startedAt + maxRunMs - Date.now()) : null;
      let timer;
      const outcome = await Promise.race([
        events.finish(),
        ...(left ? [new Promise((resolve) => { timer = setTimeout(resolve, Math.min(left, 2 ** 31 - 1), null); })] : []),
      ]);
      clearTimeout(timer);
      const { downloads, failures } = outcome
        ?? { downloads: [], failures: [{ name: 'unfinished', message: 'still downloading when the run time limit (timeouts.runMs) was reached' }] };
      ctx.stats.downloads.push(...downloads);
      for (const { name, message } of failures) {
        ctx.stats.errors.push({
          path: '', type: 'download-failed', message: ctx.opts.secrets.redactString(`download "${name}" failed: ${message}`),
        });
      }
    }
  } finally {
    events.dispose();
  }
}

// `options.page` lets a caller (tests, and record.js's self-verify pass) drive an
// existing page instead of having a browser launched and torn down here.
async function runFlow(flow, options = {}) {
  assertNoFlowSecurity(flow);
  const keyErrors = stepKeyErrors(flow.steps);
  if (keyErrors.length) throw malformed(`flow.json has invalid step keys:\n  ${keyErrors.join('\n  ')}`);
  // Before any browser: every handler the flow names must have been passed in.
  const handlers = resolveHandlers(flow.steps, options.handlers);

  const opts = {
    headless: options.headless ?? true,
    minDelayMs: options.minDelayMs ?? MIN_DELAY_MS,
    maxDelayMs: options.maxDelayMs ?? MAX_DELAY_MS,
    maxConsecutiveErrors: options.maxConsecutiveErrors ?? MAX_CONSECUTIVE_ERRORS,
    artifactsDir: options.artifactsDir ?? null,
    resolveWaitMs: options.resolveWaitMs ?? RESOLVE_WAIT_MS,
    settleTimeoutMs: options.settleTimeoutMs ?? SETTLE_TIMEOUT_MS,
    quietMs: options.quietMs ?? QUIET_MS,
    repeatDefaultTimes: options.repeatDefaultTimes ?? REPEAT_DEFAULT_TIMES,
    // Not provided by a caller that doesn't know about config.js (every existing test,
    // and any direct runFlow() call) -> HARD_LOOP_CEILING alone, exactly today's
    // behaviour. cli.js passes config.repeat.maxTimes (default 50) here once loaded.
    repeatMaxTimes: options.repeatMaxTimes ?? HARD_LOOP_CEILING,
    // Overridable in tests without mutating process.env; every real caller leaves
    // this unset and gets the real environment, which is what a fill step's
    // {{env:NAME}} placeholder (see secrets.js) resolves against.
    env: options.env ?? process.env,
    // The approvals (policy.js). Absent means deny: no file: pages, no secrets. This
    // function reads no policy file - the caller loads it (security.js).
    security: options.security,
    // Every secret this run types, so it can be removed from whatever the run writes.
    secrets: createSecretRegistry(),
    // Only set up when the caller (cli.js, for the default non-append output mode -
    // see writeConfiguredOutput) hands over where to stream rows as they're produced.
    // Left null for every other caller (tests, record.js's self-verify, append-mode
    // runs), which still get the complete row set back via stats.records exactly as
    // before - this is additive, not a replacement for that.
    chunkWriter: options.outputPath
      ? createChunkedWriter(options.outputPath, options.outputFormat || 'csv', collectExtractKeys(flow.steps))
      : null,
    chunkBytesLimit: options.chunkBytesLimit ?? CHUNK_BYTES_LIMIT,
    // Fired synchronously by runAssert for every 'assert' step, pass and fail, before
    // a failure's AssertionError is thrown - so a library caller sees each result as it
    // happens, not only in the final stats. Absent
    // for every caller that doesn't pass one (every existing test, the CLI), which is
    // exactly today's behaviour - out-of-process consumers get the same result via the
    // ASSERT_PASSED/ASSERT_FAILED json-log lines instead, not through this callback.
    onAssert: options.onAssert ?? null,
    // For `call` steps (handlers.js). Only ever from the caller, never from the flow.
    handlers,
    handlersAllowPage: options.handlersAllowPage === true,
    // Where files the pages hand over are saved; absent means they are not kept.
    downloadsDir: options.downloadsDir ?? null,
    // The longest the whole run may take; 0 for no limit.
    maxRunMs: options.maxRunMs ?? MAX_RUN_MS,
    startedAt: Date.now(),
    retryDelayMs: options.retryDelayMs ?? LOAD_RETRY_DELAY_MS,
    maxHandlerCalls: resolveMaxCalls(options.maxHandlerCalls),
  };
  // Errors a handler leaves behind, which would otherwise end the process.
  opts.strayTrap = createStrayTrap(opts.secrets);

  const stats = newStats();
  stats.consecutiveErrors = 0;
  stats._fallbackKeys = new Set();
  stats._noisySteps = new Set();
  stats._lastFill = null;
  stats._noted = new Set();
  stats._branches = new Map();
  stats._advances = new Map();
  stats._handlerCalls = 0;
  const activity = waits.createActivityTracker();
  stats._pending = [];
  stats._pendingBytes = 0;

  let session = null;
  let page = options.page ?? null;

  if (!page) {
    // A saved profile is used only when the caller names one (siteId, userDataDir or
    // profile.dir) - see browser.js.
    session = await openBrowser({
      flow,
      sitesDir: options.sitesDir,
      siteId: options.siteId,
      userDataDir: options.userDataDir,
      browser: options.browser,
      profile: options.profile,
      headless: opts.headless,
      extraArgs: options.chromiumArgs,
    });
    page = session.page;
  }

  // Whether a failure may come from state the saved profile already holds. A caller that
  // brought its own page says so itself.
  const savedProfile = options.savedProfile ?? !!session?.profileDir;
  let threw = false;
  let events = null;

  // A saved profile may bring back a page that still shows a secret typed by an earlier
  // run, so such a run treats the flow's secrets as used from the start.
  // The same for a flow with handlers, which may read the environment and report a value
  // before the run has typed it.
  if (savedProfile || referencedHandlers(flow.steps).length) {
    for (const name of findSecretRefs(flow.steps)) {
      if (Object.prototype.hasOwnProperty.call(opts.env, name)) opts.secrets.add(name, opts.env[name]);
    }
  }

  try {
    activity.watch(page);
    events = watchPageEvents(page, {
      downloadsDir: opts.downloadsDir,
      onWarning: (warning) => note({ stats, opts, path: warning.path ?? '' }, 'warnings', warning),
    });
    if (flow.startUrl) {
      await loadWithRetry({ stats, opts, path: '' }, flow.startUrl, () => gotoAllowed(page, flow.startUrl, {
        security: opts.security, startUrl: true, waitUntil: 'domcontentloaded',
      }));
    }
    const ctx = { page, item: null, stats, opts, activity, events, path: '' };
    try {
      await withinRunLimit(ctx, withPageRow(flow.steps, ctx, (rowCtx) => runSteps(flow.steps, rowCtx)));
      // One that arrived after its handler had returned.
      await opts.strayTrap.check();
    } catch (err) {
      // A step outside any loop failed. Nothing after it can be trusted, so the run
      // stops, but it is reported like any other step failure. Two things still reject:
      // a malformed flow, and a list that matched nothing (post-run.js reports that as
      // its own data failure).
      const emptyList = err.code === 'SELECTOR_UNRESOLVED' && err.what === 'foreach items';
      if (err instanceof PolicyError) throw err;
      const handlerFailed = err.code === 'HANDLER_FAILED';
      if (!err.fatal && !handlerFailed && (!err.stepPath || err.malformed || emptyList)) throw err;
      if (handlerFailed) {
        stats.aborted = `step ${err.stepPath} ${err.message}`;
        recordStepError(ctx, err);
        // The run is over either way: the consecutive-failure limit adds nothing.
        await handleError(ctx, err, 'handler').catch((limit) => { if (!limit.fatal) throw limit; });
      } else if (!err.fatal) {
        stats.aborted = `step ${err.stepPath} failed [${err.code || 'step-failed'}] outside any loop`;
        recordStepError(ctx, err);
        await handleError(ctx, err, 'step');
      } else {
        stats.aborted = err.message;
      }
    }
    // A window closed by hand, or a browser that was killed, may have cut short a step
    // that reports nothing: such a run must not pass.
    if (page.isClosed()) stats.aborted ??= 'the browser was closed before the run finished';
  } catch (err) {
    redactError({ opts }, err);
    const refused = err instanceof PolicyError;
    if (refused && err.stepPath) err.message = `step ${err.stepPath} ${err.message}`;
    // handleError() above can itself reach the consecutive-failure limit.
    threw = !err.fatal && !refused;
    if (refused || !err.fatal) throw err;
    stats.aborted ??= err.message;
  } finally {
    if (events) await collectDownloads({ stats, opts, path: '' }, events);
    if (savedProfile && (threw || stats.aborted || stats.errors.length)) logWarn(SAVED_PROFILE_HINT);
    warnAboutRedaction(stats, opts.secrets);
    // Whatever never crossed a page boundary or hit the byte threshold still needs to
    // reach disk - including on an aborted run, so a kill mid-way through loses only
    // the current in-flight chunk rather than every row scraped so far.
    maybeFlushChunk(stats, opts, { force: true });
    opts.chunkWriter?.close();
    delete stats._pending;
    delete stats._pendingBytes;
    delete stats._fallbackKeys;
    delete stats._noisySteps;
    delete stats._lastFill;
    // Every if in the flow, in document order, reached or not.
    walkSteps(flow.steps, (step, { where }) => {
      if (step.kind !== 'if') return;
      const counts = stats._branches.get(step) || { then: 0, else: 0 };
      const holdsList = (side) => inlineBranches(step[side]).some((s) => s.kind === 'foreach' || s.kind === 'repeat');
      stats.branches.push({
        path: where,
        condition: opts.secrets.redactString(describeCondition(step.condition)),
        ...counts,
        steps: { then: step.then?.length ?? 0, else: step.else?.length ?? 0 },
        holdsList: { then: holdsList('then'), else: holdsList('else') },
        ...(step.expect && { expect: step.expect }),
      });
    });
    walkSteps(flow.steps, (step, { where }) => {
      if (stats._advances.get(step) === false) stats.advancesNeverRun.push({ path: where, selector: step.untilGone });
    });
    delete stats._advances;
    delete stats._branches;
    delete stats._noted;
    delete stats._handlerCalls;
    opts.strayTrap.close();
    activity.dispose();
    // A frozen page can hang its own browser's shutdown.
    if (session) await (opts.cancelled ? Promise.race([session.close(), sleep(CLOSE_GRACE_MS)]) : session.close());
  }

  return stats;
}

module.exports = { runFlow, applyAction, runSteps, collectExtractKeys, isEmptyRecord };
