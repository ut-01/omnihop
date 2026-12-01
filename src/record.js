// record.js
//
// Records a flow. Three channels, each carrying only what it is structurally good at -
// which is what removes the correlation races the previous implementation had:
//
//  1. The ACTION STREAM, from Playwright's recorder running in `recorderMode: 'api'`.
//     It yields, per action, a structured object AND the generated code line, with the
//     selector produced by Playwright's own generator. So we never parse JavaScript and
//     never write a CSS path generator.
//
//  2. R/F PRESSES, in-band. The press is itself a recorded action (the buttons live in
//     the page), so its position in the stream is exact by construction. Its meaning is
//     encoded in the button's aria-label at click time, which Playwright turns into the
//     accessible name inside the recorded selector.
//
//  3. PICK PAYLOADS, out-of-band over exposeBinding. Ordering is not load-bearing here:
//     the overlay allows at most one F in flight, and per-step pairings are
//     cross-checked against the action's own accessible name (see ir.js).
const fs = require('fs');
const path = require('path');

const { buildOverlayScript } = require('./ui-bundle');
const { buildFlow } = require('./ir');
const { isOverlayAction, parseMarker } = require('./generalize');
const { MARKER_PREFIX } = require('./constants');
const { logInfo, logWarn, logError, EVENT } = require('./log');
const { openBrowser, PROFILE_VERSION } = require('./browser');
const { assertNavigationAllowed } = require('./policy');
const { gotoAllowed } = require('./security');
const { childLists, walkSteps } = require('./steps');
const { hasLiteralPassword } = require('./password');
const { ensureDisplay } = require('./display');
const { writeAtomic } = require('./files');

const REPO_ROOT = path.resolve(__dirname, '..');

function sitePaths(siteId, sitesDir = path.join(REPO_ROOT, 'sites')) {
  const dir = path.join(sitesDir, siteId);
  return {
    dir,
    flow: path.join(dir, 'flow.json'),
    actions: path.join(dir, 'last-recording.actions.json'),
    failures: path.join(dir, 'failures'),
  };
}

// Best-effort extra selector candidates for one action, computed from the live element
// right after it was acted on. Purely opportunistic: if the click navigated and the
// element is already gone, we record no fallback. A short timeout keeps this from ever
// slowing the person doing the recording.
async function enrichCandidates(page, action) {
  if (!action?.selector) return [];
  try {
    return await page.locator(action.selector).first().evaluate((node) => {
      const esc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/[^\w-]/g, '\\$&'));
      const HASH_LIKE = /(^sc-[a-z0-9]+$)|(__[a-z0-9]{4,}$)|(^[a-z]{0,2}\d[a-z0-9]*$)/i;
      const out = [];
      const push = (sel) => {
        if (!sel || out.includes(sel)) return;
        try { if (document.querySelectorAll(sel).length === 1) out.push(sel); } catch { /* invalid selector */ }
      };

      const tag = node.tagName.toLowerCase();
      if (node.id) push(tag + '#' + esc(node.id));
      for (const attr of ['data-testid', 'data-test-id', 'data-test', 'name']) {
        const value = node.getAttribute?.(attr);
        if (value) push(`${tag}[${attr}="${value}"]`);
      }
      const classes = Array.from(node.classList || []).filter((c) => !HASH_LIKE.test(c));
      if (classes.length) push(tag + classes.map((c) => '.' + esc(c)).join(''));

      // Positional path last: the most brittle option, but as a third candidate behind
      // two robust ones it is strictly better than having nothing to fall back to.
      const parts = [];
      let cur = node;
      let depth = 0;
      while (cur && cur.nodeType === 1 && depth < 8) {
        if (cur.id) { parts.unshift(cur.tagName.toLowerCase() + '#' + esc(cur.id)); break; }
        let part = cur.tagName.toLowerCase();
        const parent = cur.parentElement;
        if (parent) {
          const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
          if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
        }
        parts.unshift(part);
        cur = parent;
        depth += 1;
      }
      push(parts.join(' > '));
      return out;
    }, undefined, { timeout: 700 });
  } catch {
    return [];
  }
}

// Whether a `fill` went into a password field, asked of the live element.
async function isPasswordField(page, action) {
  try {
    return await page.locator(action.selector).first()
      .evaluate((node) => node.type === 'password', undefined, { timeout: 700 });
  } catch {
    return false; // gone already; password.js still judges by the selector
  }
}

function countSteps(steps) {
  let total = 0;
  for (const step of steps || []) {
    total += 1;
    for (const child of childLists(step)) total += countSteps(child.steps);
  }
  return total;
}

// `drive` is a test seam: when provided it is called with the live page instead of
// waiting for a person to close the browser, so the whole record -> flow.json -> verify
// loop can be exercised headlessly against a local fixture. Recording a browser session
// is otherwise the one part of this system that cannot be tested.
// The browser and its profile come from browser.js, which replay shares, so what is logged
// into here is still logged in on `verify` and `play`. `browser` is config.js's browser.*;
// `persist` and `dir` are profile.persist and profile.dir. `userDataDir` is a
// higher-priority override: the test seam, whose caller owns that directory.
//
// `clearTracking` is OFF by default: the saved profile is what lets cookie banners and
// login state persist, and a flow that depends on being logged in would break if that state
// were wiped. Turn it on only for a site where you deliberately want every recording to
// start and end logged-out (see profile.js).
async function recordSite({
  siteId, url, drive = null, headless = false, userDataDir, viewport, clearTracking = false,
  persist = true, dir = null,
  display = 'auto', screen,
  browser = {},
  // EXTRA Chromium args, on top of browser.args.
  chromiumArgs = [],
  // A directory that receives the profile as it was before this recording, for the replay
  // that checks it.
  snapshotTo,
  // config.js's resolved sitesDir (Phase 5.4's --sites-dir). Defaults to the repo's own
  // sites/, matching every pre-5.4 caller's behavior unchanged.
  sitesDir = path.join(REPO_ROOT, 'sites'),
  // The approvals (policy.js), already loaded; only a file: start URL needs one here.
  security,
  // Names of the functions given with --handlers, offered by the toolbar.
  handlerNames,
}) {
  // Refused before anything is created or opened. Where the person goes afterwards is
  // theirs to choose.
  assertNavigationAllowed(url, { security, startUrl: true });

  // `npx playwright codegen` has no flag to inject our own overlay, and the eventSink we
  // need is only wired up when the recorder runs in api mode - which the CLI never does.
  // So we drive the recorder ourselves.
  //
  // context._enableRecorder(params, eventSink) is marked `internal: true` in Playwright's
  // protocol metadata and is absent from playwright-core/types/types.d.ts, so it can
  // change without notice. Verified against playwright-core 1.62.1:
  //   coreBundle.js:62205  _enableRecorder(params, eventSink)
  //   coreBundle.js:50851  recorderMode === 'api' -> ProgrammaticRecorderApp
  //   coreBundle.js:51009  ActionAdded -> emits the recorderEvent we consume
  // Omitting recorderMode:'api' is exactly the bug that left the previous version's
  // action log permanently empty: the default path builds the Inspector UI, which never
  // emits those events.
  delete process.env.PW_CODEGEN_NO_INSPECTOR; // would make RecorderApp.show() a no-op

  const paths = sitePaths(siteId, sitesDir);
  fs.mkdirSync(paths.dir, { recursive: true });

  // Recording is a real headed Chromium window by design (CLAUDE.md: "record a browser
  // flow once in a real Chromium window") - a person clicks the R/F buttons in it. On a
  // normal desktop DISPLAY is already set and this is a no-op; on a headless Linux/cloud
  // box it stands up a scoped Xvfb so the launch below can succeed at all. Skipped
  // outright when `headless` was passed true (the `drive` test seam uses this).
  const displayHandle = headless ? { dispose: () => {} } : await ensureDisplay({ mode: display, screen });

  try {
    const session = await openBrowser({
      siteId,
      userDataDir,
      browser: viewport ? { ...browser, viewport } : browser,
      profile: { persist, dir },
      headless,
      // The real window size, unless a viewport was asked for.
      viewport: null,
      extraArgs: chromiumArgs,
      clearTracking,
      sitesDir,
      snapshotTo,
    });
    try {
      return await recordSession({
        siteId, url, drive, security, context: session.context, paths, profileDir: session.profileDir, handlerNames,
      });
    } finally {
      // Also wipes the profile again when clearTracking asked for it.
      await session.close();
    }
  } finally {
    // Same tier as the browser close, not a separate afterthought: an orphaned Xvfb
    // process per recording session is a real leak on a long-lived box.
    displayHandle.dispose();
  }
}

// Runs in the page. confirm() and prompt() block until the person answers, so the answer
// is what they return.
function reportDialogAnswers() {
  for (const kind of ['confirm', 'prompt']) {
    const native = window[kind];
    window[kind] = function answered(...args) {
      const result = native.apply(this, args);
      const accept = kind === 'confirm' ? result === true : result !== null;
      window.__pwEvent?.({
        type: 'dialog',
        answer: { accept, ...(kind === 'prompt' && accept && { text: String(result) }) },
      });
      return result;
    };
  }
}

// What somebody set up around a flow, which recording it again must not undo.
const KEPT_KEYS = ['tags', 'config'];

// Writes a new recording over any earlier one. A recording with no steps (a window closed
// too soon) leaves the earlier flow alone; otherwise the earlier file is kept beside it.
// Returns false when nothing was written.
function saveRecording(flow, flowPath) {
  let previous = null;
  if (fs.existsSync(flowPath)) {
    const raw = fs.readFileSync(flowPath, 'utf8');
    try { previous = JSON.parse(raw); } catch { /* kept as a file all the same */ }
    if (!flow.steps.length) return false;
    const backup = path.join(path.dirname(flowPath), 'flow.previous.json');
    writeAtomic(backup, raw);
    logWarn(`the earlier recording is saved as ${path.basename(backup)}; edits made to its steps by hand are `
      + 'not carried over');
  }
  for (const key of KEPT_KEYS) {
    if (previous?.[key] !== undefined) flow[key] = previous[key];
  }
  if (previous?.requiresHeadedSetByUser) {
    flow.requiresHeaded = previous.requiresHeaded;
    flow.requiresHeadedSetByUser = true;
  }
  writeAtomic(flowPath, JSON.stringify(flow, null, 2));
  return true;
}

async function recordSession({
  siteId, url, drive, security, context, paths, profileDir, handlerNames,
}) {
  const savedProfile = !!profileDir;
  const actionLog = [];
  const overlayEvents = [];
  const pending = [];
  const markerState = {
    rOpen: false, fOpen: false, position: null, orientation: null, handlers: handlerNames?.length ? handlerNames : null,
  };
  let viewport = null;

  await context.exposeBinding('__pwEvent', (_source, payload) => {
    if (!payload || typeof payload !== 'object') return;
    // Free-drag placement isn't a recorded click (no marker action for onAction
    // below to parse), so overlay.js forwards it out-of-band on this same
    // channel F's scope/field picks already use - intercepted here rather than
    // pushed into overlayEvents, since it isn't a flow step, just UI state to
    // remember across navigations (see the domcontentloaded restore() call below).
    // The toolbar asks before a "Wait" pick whether there is a step it can follow.
    // Answered by folding what has been recorded so far with the real rules.
    if (payload.type === 'wait' && payload.query) {
      const { waitTarget } = buildFlow({ siteId, actionLog, overlayEvents });
      if (waitTarget.step) return null;
      return waitTarget.afterBlock ? 'after-block' : 'no-step';
    }
    if (payload.type === 'ui' && payload.kind === 'orientation') {
      markerState.orientation = payload.orientation;
      return;
    }
    // How the person answered a confirm() or prompt(): replay answers the same way.
    if (payload.type === 'dialog') {
      const action = lastSiteAction();
      if (action) (action.__dialogs ||= []).push(payload.answer);
      return;
    }
    // A "For each item" block is open only once an item has actually been picked.
    if (payload.type === 'F' && payload.phase === 'scope') markerState.fOpen = true;
    if (payload.type === 'ui' && payload.kind === 'position') {
      markerState.position = payload.mode === 'free'
        ? { mode: 'free', leftFrac: payload.leftFrac, topFrac: payload.topFrac }
        : { mode: 'corner', corner: payload.corner };
      return;
    }
    overlayEvents.push(payload);
  });

  await context.addInitScript({ content: buildOverlayScript({ markerPrefix: MARKER_PREFIX }) });
  await context.addInitScript(reportDialogAnswers);

  // The step a dialog or download belongs to: the last thing done on the site itself.
  const lastSiteAction = () => {
    for (let i = actionLog.length - 1; i >= 0; i -= 1) {
      const { action } = actionLog[i];
      if (!isOverlayAction(action, MARKER_PREFIX) && !['openPage', 'closePage', 'navigate'].includes(action.name)) return action;
    }
    return null;
  };
  // Told to the person while they can still do something about it, and again at the end.
  const caveats = [];
  const tell = (page, type, message) => {
    caveats.push({ type, message });
    logWarn(`${type}: ${message}`);
    page.evaluate((text) => window.__playright?.notify(text), message).catch(() => {});
  };
  const tabs = new Map();
  const tabOf = (page) => {
    if (!tabs.has(page)) tabs.set(page, tabs.size);
    return tabs.get(page);
  };

  // The context already has a page, opened before we could listen for the 'page' event,
  // so that first page's close would otherwise go unnoticed and the context would never
  // emit Close.
  const trackPage = (page) => {
    // Without a listener Playwright cancels every dialog before it can be read, let alone
    // answered. This one does nothing, which leaves the dialog to the person.
    page.on('dialog', () => {});
    page.on('download', () => {
      const action = lastSiteAction();
      if (action) action.__download = true;
    });
    page.on('close', () => {
      if (context.pages().length === 0) context.close().catch(() => {});
    });
    // The init script re-runs on every navigation, but the overlay cannot know that a
    // block is still logically open - only Node knows that. Re-announce it.
    page.on('domcontentloaded', () => {
      // Position/orientation now persist across navigation too (see the `ui`
      // marker handling and the __pwEvent interception above), so the old gate -
      // skip restore() entirely unless R or F is open - would silently drop a
      // dragged/repositioned toolbar back to its CSS defaults on every nav. Only
      // truly skip when there is nothing at all to restore.
      if (!markerState.rOpen && !markerState.fOpen && !markerState.position && !markerState.orientation
        && !markerState.handlers) return;
      page.evaluate((state) => window.__playright?.restore(state), { ...markerState }).catch(() => {});
    });
  };
  context.on('page', trackPage);
  context.pages().forEach(trackPage);
  const initialPage = context.pages()[0];

  const onAction = (page, data, code, isUpdate) => {
    const action = data?.action;
    if (!action) return;

    if (isUpdate && actionLog.length) {
      const last = actionLog[actionLog.length - 1];
      // What this recorder added to the action survives Playwright's rewrite of it.
      const added = Object.entries(last.action).filter(([key]) => key.startsWith('__'));
      last.action = { ...action, ...Object.fromEntries(added) };
      last.code = code;
      return;
    }

    // The URL the action was recorded ON. This is what lets ir.js tell "still on the
    // list" from "now on a job's detail page" without any extra channel: the click that
    // opens a detail page is still recorded at the list URL, and everything after it is
    // recorded at the detail URL.
    let url = null;
    try { url = page.url(); } catch { /* page already gone */ }

    const entry = { seq: actionLog.length, action, code, url, tab: tabOf(page) };
    actionLog.push(entry);

    if (isOverlayAction(action, MARKER_PREFIX)) {
      // Only a click presses a button (see ir.js). Toolbar position and orientation
      // arrive over __pwEvent instead: a settings choice made by mouse is recorded as
      // `check`, and one made through its text label is not recorded at all.
      const marker = action.name === 'click' ? parseMarker(action, MARKER_PREFIX) : null;
      if (marker?.kind === 'R') markerState.rOpen = marker.phase === 'start';
      if (marker?.kind === 'F' && marker.phase === 'close') markerState.fOpen = false;
      return; // no point enriching our own buttons
    }

    // A file chooser reaches the recorder as text typed into the file input.
    if (action.name === 'setInputFiles' || (action.name === 'fill' && /^C:\\fakepath\\/.test(action.text ?? ''))) {
      tell(page, 'upload-unsupported', 'Choosing a file to upload cannot be replayed. This flow will fail at that step.');
    }

    // The window the steps were done in: replay uses the same size, or a page that lays
    // itself out by width may hide what was clicked.
    if (!viewport && action.name !== 'openPage' && action.name !== 'closePage') {
      viewport = page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })).catch(() => null);
      pending.push(viewport);
    }

    if (action.name === 'fill') {
      pending.push(isPasswordField(page, action).then((isPassword) => {
        if (isPassword) entry.action.__password = true;
      }));
    }

    pending.push(
      enrichCandidates(page, action).then((fallbacks) => {
        if (fallbacks.length) entry.action.__fallbacks = fallbacks;
      })
    );
  };

  await context._enableRecorder(
    { language: 'javascript', mode: 'recording', recorderMode: 'api' },
    {
      actionAdded: (page, data, code) => onAction(page, data, code, false),
      actionUpdated: (page, data, code) => onAction(page, data, code, true),
      signalAdded: () => {},
    }
  );

  const closed = new Promise((resolve) => context.on('close', resolve));
  const onSigint = () => { context.close().catch(() => {}); };
  process.once('SIGINT', onSigint);

  // The recorder never observed the initial page's creation (it predates
  // _enableRecorder), so it emits no page-open action for it even though every generated
  // line references `page`. Opening a fresh page now, with the recorder already active,
  // makes it capture that properly; the original is closed only AFTER, so pages().length
  // never hits zero in between and does not trip the close handler above.
  const page = await context.newPage();
  if (initialPage && initialPage !== page) await initialPage.close();
  await gotoAllowed(page, url, { security, startUrl: true });

  if (drive) {
    try {
      await drive(page, context);
    } finally {
      await context.close().catch(() => {});
    }
  } else {
    logInfo('Recording. Use the toolbar inside the browser window.', { event: EVENT.RECORDING_STARTED });
    logInfo('  Repeat pages   press before the steps for one page, and again after the next-page click.');
    logInfo('  For each item  press, click the whole list, then one item. Do the steps for one item, then press again.');
    logInfo('  Check          make a replay fail if the page does not look as expected.');
    logInfo('  Wait           after a step, wait for something to appear or disappear.');
    logInfo('Close the browser window when the flow is complete.');
  }

  await closed;
  process.removeListener('SIGINT', onSigint);
  await Promise.allSettled(pending);

  const { flow, warnings } = buildFlow({ siteId, startUrl: url, actionLog, overlayEvents });
  warnings.push(...caveats);
  // Lets replay use the saved profile (see browser.js).
  if (savedProfile) flow.profileVersion = PROFILE_VERSION;

  walkSteps(flow.steps, (step, { where }) => {
    if (!hasLiteralPassword(step)) return;
    warnings.push({
      type: 'password-in-recording',
      message: `${where} types a password, which is now stored as plain text in flow.json and in `
        + `${path.basename(paths.actions)} (flow.js masks it). In flow.json replace that step's "text" with `
        + '"{{env:NAME}}", set that variable, approve it in ~/.omnihop/security.json, and delete '
        + `${path.basename(paths.actions)} or keep it private.`,
    });
  });

  const size = await viewport;
  if (size) flow.viewport = size;

  fs.writeFileSync(paths.actions, JSON.stringify({ actionLog, overlayEvents }, null, 2));
  const keptPrevious = !saveRecording(flow, paths.flow);

  logInfo(`Recorded ${actionLog.length} raw action(s) -> ${countSteps(flow.steps)} replayable step(s).`, { event: EVENT.RECORDING_COMPLETED });
  if (!keptPrevious) logInfo(`Wrote ${path.relative(REPO_ROOT, paths.flow)}`);
  // The caveats were logged as they happened.
  for (const warning of warnings.filter((w) => !caveats.includes(w))) logWarn(`${warning.type}: ${warning.message}`);
  if (!flow.steps.length) {
    logError(`Nothing replayable was recorded.${keptPrevious ? ' The previous flow.json was kept.' : ''}`);
  }

  return { flow, warnings, paths, savedProfile, profileDir };
}

module.exports = { recordSite, sitePaths, countSteps, enrichCandidates };
