// overlay.js
//
// Everything that runs INSIDE the recorded page: overlay chrome, the click-swallowing
// picker, and the toolbar's marker wiring. Concatenated after selectors.js (whose pure
// cssPath/chooseItem/etc. functions this file calls) into the one script string
// src/ui-bundle.js hands to `context.addInitScript({ content })`, which - unlike a
// Chrome content script - runs in the page's MAIN world, so it can call the
// exposeBinding'd window.__pwEvent directly. It also re-runs on every navigation,
// which is exactly what the overlay needs when a flow dives into a job detail and
// comes back.
//
// `{ content }` mode has no second `arg` the way `addInitScript(fn, arg)` did, so the
// config that used to arrive as installOverlay's parameter is baked into the bundle as
// the __CFG__ literal ui-bundle.js appends after this file, alongside __HTML__ and
// __CSS__ - the markup and stylesheet this file mounts. This function's source (like
// selectors.js) is serialized as raw text and evaluated in the browser, so it must be
// entirely self-contained: no requires, no closing over Node scope.
function installOverlay(config, html, css) {
  if (window.__playright) return;

  const PREFIX = config.markerPrefix;
  const OVERLAY_ID = 'playright-overlay';

  const send = (payload) => {
    // The binding may not be installed yet on a very early event; dropping it is
    // correct, since nothing meaningful can have happened that early.
    if (typeof window.__pwEvent === 'function') window.__pwEvent(payload);
  };

  // Any full-viewport (or otherwise click-swallowing) layer we mount - the toolbar
  // itself (#playright-overlay) plus the picker, toast layer, and any future layer
  // like it - is tagged with data-playright-chrome (see openPicker/ensureToast below).
  // observe() below is registered on `document` with capture: true, which fires BEFORE
  // a layer's own capture handler; without recognising the layer here, a click on it
  // (e.g. the picker armed while an F body is open) would be reported as a genuine
  // per-item body event instead of being swallowed as chrome noise.
  // Walks out through shadow roots, since closest() stops at each boundary and every
  // piece of chrome renders inside one.
  const isOurs = (el) => {
    for (let node = el; node && node.closest; node = node.getRootNode().host) {
      if (node.closest('#' + OVERLAY_ID + ', [data-playright-chrome]')) return true;
    }
    return false;
  };


  // Reads a --pr-* token off the toolbar's :host custom properties, so that the
  // light-DOM picker/settings panels (chromeCss() below) draw colours,
  // radius and shadow from the SAME :host custom properties overlay.css declares
  // for the toolbar itself, instead of a second hardcoded copy of the same values
  // that can silently drift out of sync with the toolbar's own look.
  function chromeVar(name, fallback) {
    if (!host.isConnected) return fallback;
    const value = getComputedStyle(host).getPropertyValue(name).trim();
    return value || fallback;
  }

  const textOf = (el) => {
    const raw = (el.value !== undefined && el.value !== null && el.value !== '')
      ? String(el.value)
      : (el.innerText || el.textContent || '');
    return raw.trim().replace(/\s+/g, ' ').slice(0, 60);
  };

  // --- overlay chrome ---------------------------------------------------------
  //
  // An OPEN shadow root, confirmed safe for the marker mechanism by the Phase 2.0
  // spike (test/shadow-marker.test.js): Playwright's role locator still finds and
  // clicks a button inside one, and the recorder still keys the generated selector off
  // its accessible name. That is what lets overlay.css be a real stylesheet - none of
  // the recorded page's own CSS can bleed in, and none of ours can bleed out.
  const host = document.createElement('div');
  host.id = OVERLAY_ID;

  const shadow = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = css;
  shadow.appendChild(style);

  const template = document.createElement('template');
  template.innerHTML = html;
  shadow.appendChild(template.content.cloneNode(true));

  const row = shadow.querySelector('[data-pr="row"]');
  const dragHandle = shadow.querySelector('[data-pr="drag-handle"]');
  const openStrip = shadow.querySelector('[data-pr="open-strip"]');
  const rBtn = shadow.querySelector('[data-pr="r-btn"]');
  const fBtn = shadow.querySelector('[data-pr="f-btn"]');
  const aBtn = shadow.querySelector('[data-pr="a-btn"]');
  const wBtn = shadow.querySelector('[data-pr="w-btn"]');
  const sBtn = shadow.querySelector('[data-pr="s-btn"]');
  const cBtn = shadow.querySelector('[data-pr="c-btn"]');
  const settingsBtn = shadow.querySelector('[data-pr="settings-btn"]');
  const extras = shadow.querySelector('[data-pr="extras"]');

  // The aria-label IS the accessible name, which is what Playwright's own selector
  // generator keys a role-based locator off - so a press of this button is recorded
  // as internal:role=button[name="playright:R:start"i]. That is what lets the marker
  // ride in-band, at an exact stream position, with no cross-channel correlation. Set
  // here at mount time (mirroring the old makeButton()'s initial label) and again on
  // every state change below, so the press just recorded always carries the meaning it
  // actually had.
  rBtn.setAttribute('aria-label', PREFIX + 'R:start');
  fBtn.setAttribute('aria-label', PREFIX + 'F:arm');
  // kind 'ui', same bucket settingsBtn's own marker falls into (ir.js drops every
  // `ui` marker regardless of phase) - toggling the assert panel open/closed is not
  // itself a replayable step, unlike the pick-target/capture buttons inside it.
  aBtn.setAttribute('aria-label', PREFIX + 'ui:assert-toggle');
  wBtn.setAttribute('aria-label', PREFIX + 'ui:wait-toggle');
  sBtn.setAttribute('aria-label', PREFIX + 'ui:scroll-toggle');
  cBtn.setAttribute('aria-label', PREFIX + 'ui:call-toggle');
  cBtn.title = 'Function: call your own code at this point of a replay';
  settingsBtn.setAttribute('aria-label', PREFIX + 'ui:settings');

  // `title` is plain human-readable hover copy - independent of aria-label, which
  // must stay byte-identical to the playright:*  marker strings the recorder keys
  // off. Safe to word however's clearest, and updated alongside every state change
  // below so the tooltip never lags behind what the button will actually do next.
  const TITLE_R = {
    closed: 'Repeat pages: press before the steps to repeat on every page',
    open: 'Stop repeating: press after the step that goes to the next page',
  };
  const TITLE_F = {
    idle: 'For each item: choose a list, then do the same steps on every item in it',
    parent: 'Click the list or grid that holds the items (press again to cancel)',
    item: 'Click one item inside that list (press again to cancel)',
    body: 'Finish: press after the last step for one item',
    bodyDetached: 'Still working on one item. Press to finish',
  };
  rBtn.title = TITLE_R.closed;
  fBtn.title = TITLE_F.idle;
  aBtn.title = 'Check: make a replay fail if the page does not look as expected';
  wBtn.title = 'Wait: for an element, a set time, or a minimum number of list items';
  sBtn.title = 'Scroll: make a replay scroll the page here';
  settingsBtn.title = 'Settings: move or rotate this toolbar';

  function paint(btn, active) {
    btn.classList.toggle('is-active', active);
  }

  // A persistent at-a-glance answer to "what's still open",
  // recomputed after every rOpen/fState change below instead of tracked separately,
  // so it can never drift from the state that actually drives the buttons.
  function updateOpenStrip() {
    const parts = [];
    if (rOpen) parts.push('Repeat pages: on');
    if (fState !== 'idle') parts.push('For each item: on');
    if (parts.length) {
      openStrip.textContent = parts.join('\n');
      openStrip.hidden = false;
    } else {
      openStrip.hidden = true;
    }
    fitExtras();
  }

  // --- toast: floating status, mounted in the page's light DOM -----------------
  //
  // Deliberately NOT inside the overlay's shadow root. The :host rule in
  // overlay.css sets `transform: translateY(-50%)` on the toolbar's shadow host so
  // it can hug the vertical centre of the viewport edge - and a transformed
  // ancestor becomes the containing block for any `position: fixed` descendant, so
  // a toast rendered inside that shadow tree would end up positioned relative to
  // the toolbar's own little box instead of the viewport (the same hazard the
  // Phase 3.4 settings-panel note in CLAUDE.md warns about). Mounting it as a
  // sibling of the toolbar host, directly under <html>, sidesteps that - which is
  // also why it needs its own tiny stylesheet instead of reusing overlay.css:
  // :host custom properties only inherit into that host's OWN shadow tree, not
  // into unrelated light-DOM siblings, so the handful of colours below are plain
  // literals rather than var(--pr-*).
  // Each light-DOM layer is a host element with its own shadow root, so the recorded
  // page's CSS cannot restyle it. `!important` inside :host() outranks anything the page
  // can write against the host element itself.
  function isolate(el) {
    const root = el.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = chromeCss();
    root.appendChild(style);
    return root;
  }

  function chromeCss() {
    // Panel background/shadow/radius are read off the SAME --pr-chrome-* tokens
    // overlay.css declares on :host for the toolbar itself (via chromeVar(), the
    // same getComputedStyle(host) bridge) - one dark design language for
    // the toolbar and these light-DOM panels instead of two hardcoded copies of the
    // same values that could silently drift apart.
    const chromeBg = chromeVar('--pr-chrome-bg', 'rgba(17, 17, 17, .96)');
    const chromeShadow = chromeVar('--pr-chrome-shadow', '0 4px 16px rgba(0, 0, 0, .35)');
    const chromeRadius = chromeVar('--pr-chrome-radius', '8px');
    // Same bridge, extended to the R/F/A accent colors overlay.css's .pr-btn/.pr-pill
    // already key their look off. Before this, the level-stepper/settings panel below
    // hand-copied their own hex for "the same" colors - close enough to pass a glance
    // (the picker's red, the Use button's green) but not actually equal, and the focus
    // ring was a flat-out different blue (#0a84ff here vs --pr-accent-f's #007aff) that
    // nothing would have caught short of pixel-diffing the two surfaces. Pulling the
    // live values means a change to one token moves both places, the same way changing
    // --pr-chrome-bg already does for background/shadow/radius above.
    const accentR = chromeVar('--pr-accent-r', '#ff3366');
    const accentRTint = chromeVar('--pr-accent-r-tint', 'rgba(255, 51, 102, .12)');
    const accentF = chromeVar('--pr-accent-f', '#007aff');
    const accentA = chromeVar('--pr-accent-a', '#34c759');
    return ':host{position:fixed !important;z-index:2147483647 !important;margin:0 !important;'
        + 'transform:none !important;filter:none !important;opacity:1 !important;visibility:visible !important;'
        + 'float:none !important;box-sizing:border-box !important;min-width:0 !important;min-height:0 !important;'
        + 'letter-spacing:normal !important;text-transform:none !important;direction:ltr !important;'
        + 'font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif !important;}'
      + ':host(:not([hidden])){display:block !important;}'
      + ':host([hidden]){display:none !important;}'
      + ':host(.pr-picker){inset:0 !important;padding:0 !important;border:0 !important;cursor:crosshair !important;'
        + 'z-index:2147483645 !important;pointer-events:auto;'
        + 'background:radial-gradient(circle at 50% 40%,rgba(0,0,0,.05) 0%,rgba(0,0,0,.35) 85%) !important;}'
      + ':host(.pr-toast-layer){display:flex !important;flex-direction:column !important;gap:8px;'
        + 'width:max-content !important;height:auto !important;padding:0 !important;border:0 !important;'
        + 'background:none !important;pointer-events:none;color:#fff !important;font-size:13px !important;}'
      + '.pr-toast{display:flex;gap:8px;max-width:min(320px,calc(100vw - 32px));box-sizing:border-box;padding:10px 12px 10px 10px;'
        + 'border-radius:8px;background:rgba(17,17,17,.94);color:#fff;'
        + 'box-shadow:0 4px 16px rgba(0,0,0,.35);white-space:pre-line;'
        + 'border-left:4px solid #8e8e93;opacity:0;transform:translateX(12px);'
        + 'transition:opacity 160ms ease,transform 160ms ease;}'
      + '.pr-toast.is-visible{opacity:1;transform:translateX(0);}'
      + '.pr-toast--good{border-left-color:#34c759;}'
      + '.pr-toast--bad{border-left-color:#ff3b30;}'
      + '.pr-toast--warn{border-left-color:#ffd60a;}'
      + '.pr-toast--neutral{border-left-color:#8e8e93;}'
      + '.pr-toast-icon{flex:none;font-size:13px;line-height:1.5;}'
      + '.pr-toast-text{flex:1;}'
      + '.pr-cursor-label{position:fixed;z-index:2147483645;pointer-events:none;'
        + 'transform:translate(14px,18px);background:rgba(17,17,17,.92);color:#fff;'
        + 'font:12px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;'
        + 'padding:5px 8px;border-radius:6px;white-space:nowrap;display:none;}'
      + '.pr-hover-badge{position:fixed;z-index:2147483645;pointer-events:none;'
        + 'background:color-mix(in srgb,' + accentR + ' 92%,transparent);color:#fff;'
        + 'font:11px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;'
        + 'font-weight:600;padding:3px 6px;border-radius:4px;white-space:nowrap;display:none;}'
      + '.pr-pick-box{position:fixed;pointer-events:none;box-sizing:border-box;display:none;'
        + 'border:2px solid ' + accentR + ';background:' + accentRTint + ';border-radius:2px;}'
      + ':host(.pr-level-panel){width:max-content !important;max-width:min(460px,calc(100vw - 16px)) !important;'
        + 'max-height:calc(100vh - 16px) !important;overflow:auto !important;padding:10px 12px !important;border:0 !important;'
        + 'border-radius:' + chromeRadius + ' !important;background:' + chromeBg + ' !important;color:#fff !important;'
        + 'box-shadow:' + chromeShadow + ';pointer-events:auto;cursor:default;text-align:left !important;}'
      + 'button{all:unset;box-sizing:border-box;cursor:pointer;border-radius:4px;font:inherit;color:#fff;}'
      + 'button:focus-visible{outline:2px solid ' + accentF + ';outline-offset:1px;}'
      + 'button:disabled{opacity:.35;cursor:default;}'
      // `all:unset` above cancels the `[hidden]` UA rule's display:none (author
      // specificity wins over the UA stylesheet) - restore it explicitly so a hidden
      // button (e.g. Preview, on stages with no previewDetails()) actually disappears.
      + 'button[hidden]{display:none;}'
      + '.pr-level-reason{color:rgba(255,255,255,.75);margin-bottom:6px;}'
      + '.pr-level-crumbs{display:flex;flex-wrap:wrap;align-items:center;gap:2px 4px;margin-bottom:8px;'
        + 'font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;}'
      + '.pr-level-crumb{padding:1px 5px;background:rgba(255,255,255,.08);}'
      + '.pr-level-crumb:hover{background:rgba(255,255,255,.18);}'
      + '.pr-level-crumb.is-current{background:' + accentR + ';font-weight:600;}'
      + '.pr-level-sep{color:rgba(255,255,255,.4);}'
      + '.pr-level-actions{display:flex;align-items:center;gap:6px;}'
      + '.pr-level-actions button{padding:4px 9px;background:rgba(255,255,255,.12);}'
      + '.pr-level-actions button:not(:disabled):hover{background:rgba(255,255,255,.22);}'
      + '.pr-level-actions .pr-level-use{background:' + accentA + ';color:#000;font-weight:600;}'
      // Lightened from the same token via color-mix instead of a separately hand-picked
      // hex, so the hover shade can never drift out of relation to the button's own
      // resting color the way the flat #5ad67d literal it replaced silently could.
      + '.pr-level-actions .pr-level-use:not(:disabled):hover{background:color-mix(in srgb,' + accentA + ' 80%,white);}'
      + '.pr-level-spacer{flex:1;}'
      + '.pr-level-info{margin-top:8px;word-break:break-word;}'
      + '.pr-level-info--good{color:#8ef0a8;}'
      + '.pr-level-info--warn{color:#ffd60a;}'
      + '.pr-level-info--bad{color:#ff8a80;}'
      + '.pr-level-preview-detail{margin-top:8px;padding:8px;border-radius:6px;'
        + 'background:rgba(255,255,255,.06);color:rgba(255,255,255,.85);white-space:pre-wrap;'
        + 'word-break:break-word;font:11px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;}'
      + '.pr-level-preview-detail[hidden]{display:none;}'
      + ':host(.pr-settings-panel){background:' + chromeBg + ' !important;color:#fff !important;'
        + 'border:0 !important;border-radius:' + chromeRadius + ' !important;padding:12px !important;'
        + 'box-shadow:' + chromeShadow + ';width:180px !important;max-height:calc(100vh - 16px) !important;'
        + 'overflow:auto !important;}'
      + '.pr-settings-header{margin-bottom:8px;padding-bottom:4px;border-bottom:1px solid rgba(255,255,255,.2);}'
      + '.pr-settings-title{font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:.05em;'
        + 'color:rgba(255,255,255,.7);}'
      + '.pr-settings-group{display:flex;flex-direction:column;gap:6px;margin-bottom:12px;}'
      + '.pr-settings-group:last-child{margin-bottom:0;}'
      + '.pr-settings-radio{display:flex;align-items:center;gap:6px;cursor:pointer;user-select:none;'
        + 'padding:4px 6px;border-radius:4px;transition:background-color 120ms ease;}'
      + '.pr-settings-radio:hover{background-color:rgba(255,255,255,.1);}'
      + '.pr-settings-radio input[type="radio"]{cursor:pointer;}'
      + '.pr-settings-radio span{font-size:12px;}';
  }

  let toastLayer = null;
  let toastEl = null;
  let toastTimer = 0;
  const TOAST_MS = 8000;
  const TOAST_ICONS = { good: '✓', bad: '⊘', warn: '⚠', neutral: '•' };

  function ensureToast() {
    if (toastLayer) return;
    toastLayer = document.createElement('div');
    toastLayer.className = 'pr-toast-layer';
    toastLayer.setAttribute('data-playright-chrome', '');
    const root = isolate(toastLayer);
    toastEl = document.createElement('div');
    toastEl.innerHTML = '<span class="pr-toast-icon" data-pr="toast-icon"></span>'
      + '<span class="pr-toast-text" data-pr="toast-text"></span>';
    root.appendChild(toastEl);
    document.documentElement.appendChild(toastLayer);
  }

  // Messages go to the opposite side from the toolbar, so they hide neither it nor the
  // panels it opens.
  function positionToast() {
    const bar = host.getBoundingClientRect();
    const barOnRight = bar.left + bar.width / 2 > window.innerWidth / 2;
    const barOnBottom = bar.top + bar.height / 2 > window.innerHeight / 2;
    toastLayer.style.left = barOnRight ? '16px' : 'auto';
    toastLayer.style.right = barOnRight ? 'auto' : '16px';
    toastLayer.style.top = barOnBottom ? '16px' : 'auto';
    toastLayer.style.bottom = barOnBottom ? 'auto' : '16px';
  }

  // Four tones, an icon apiece, plus the left accent stripe. A message expires after a
  // few seconds, except while a pick is waiting: then it is the instruction. `say('')`
  // hides the message.
  function say(text, tone) {
    ensureToast();
    clearTimeout(toastTimer);
    if (!text) {
      toastEl.classList.remove('is-visible');
      return;
    }
    const toneKey = TOAST_ICONS[tone] ? tone : 'neutral';
    toastEl.className = 'pr-toast pr-toast--' + toneKey;
    toastEl.querySelector('[data-pr="toast-icon"]').textContent = TOAST_ICONS[toneKey];
    toastEl.querySelector('[data-pr="toast-text"]').textContent = text;
    positionToast();
    // Re-trigger the enter transition even when a toast is already showing, so
    // replacing one instruction with the next ("step 1 of 2" -> "step 2 of 2") is
    // visibly an update, not a silent text swap the user might not notice.
    toastEl.classList.remove('is-visible');
    void toastEl.offsetHeight; // force a reflow so the class removal above lands first
    toastEl.classList.add('is-visible');
    if (!pending) toastTimer = setTimeout(() => toastEl.classList.remove('is-visible'), TOAST_MS);
  }

  // --- pick lifecycle -----------------------------------------------------------
  //
  // "For each item", "+ Field", "Check" and "Wait" all press a button, then wait for an
  // element to be picked. Each press is announced with an id (`armed`) and answered by
  // exactly one result or cancellation carrying that id, which is how ir.js pairs them
  // (see pickQueue there). At most one pick is waiting at a time.
  const PICK_NAMES = {
    F: 'For each item', field: '+ Field', assert: 'Check', wait: 'Wait', scroll: 'Scroll', call: 'Function',
  };
  const CANCEL_HINT = '\n\nPress Escape to cancel.';
  let pending = null;

  const newPickId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const armedMessage = (type, id) => (type === 'F' ? { type, phase: 'armed', id } : { type, armed: true, id });
  const cancelMessage = (type, id) => (type === 'F' ? { type, phase: 'cancel', id } : { type, cancelled: true, id });

  function arm(kind) {
    abandonPick({ quiet: true });
    pending = { kind, id: newPickId() };
    send(armedMessage(kind, pending.id));
  }

  function finishPick(result) {
    if (!pending) return;
    const { kind, id } = pending;
    pending = null;
    send({ ...result, type: kind, id });
  }

  function abandonPick({ quiet = false } = {}) {
    if (!pending) return;
    const { kind, id } = pending;
    pending = null;
    send(cancelMessage(kind, id));
    if (kind === 'F') resetF();
    else closePicker();
    if (!quiet) say(PICK_NAMES[kind] + ': cancelled.', null);
  }

  // A press that cannot be honoured. It is still announced and cancelled, because the
  // click itself is recorded, and any pick already waiting is left alone.
  function refusePick(kind, reason) {
    const id = newPickId();
    send(armedMessage(kind, id));
    send(cancelMessage(kind, id));
    say(reason, 'warn');
  }

  const pickingItem = () => pending?.kind === 'F';
  const FINISH_ITEM_FIRST = 'Finish picking for "For each item" first, or press Escape to cancel it.';

  // --- picker: swallows the click so picking never fires the site's handlers ---
  //
  // A transparent full-viewport layer sits above everything at the browser's
  // hit-testing level, so the click never reaches the page underneath. A plain
  // document listener is not enough: a site can stopPropagation() before ours runs,
  // and more importantly the click would still activate the element - which is how
  // picking a job card used to navigate away in the middle of defining the loop.
  //
  // The picker is mounted in the light DOM (document.documentElement), not the
  // overlay's shadow root: it has to sit above the recorded page's own content at the
  // browser's hit-testing level regardless of which shadow tree that content lives in,
  // and it is transient chrome rather than part of the overlay's own visual design, so
  // it keeps the same inline-styled construction the rest of the chrome moved away
  // from. Its children - the cursor-following instruction label, the tag/count hover
  // badge and the highlight box - ride along on the picker's lifecycle
  // (openPicker/closePicker), so there is nothing extra to leak on cancel.
  //
  // The highlight is a separate positioned box, not an outline painted onto the site's
  // own element: an outline/background on a <tr> is routinely invisible (the <td>s paint
  // over it), and rows are exactly the case the level stepper below exists for. It also
  // means picking never mutates the recorded page's inline styles.
  let picker = null;
  let cursorLabel = null;
  let hoverBadge = null;
  let hoverBox = null;
  let pickStage = null;
  let lastPointer = null;
  let hoverRaw = null;
  let hoverShown = null;
  let hoverHint = '';

  // --- level stepper: reaching elements that cannot be clicked directly ----------
  //
  // elementFromPoint() only ever returns the INNERMOST element under the cursor, so an
  // element completely tiled by its children - a <tr> under its <td>s, a gapless <ul>
  // under its <li>s - has no pixel of its own to click. Container, item and field picks
  // all share this picker, and all three can hit that.
  //
  // So a click normally commits exactly as it always has, but FREEZES instead - opening
  // a stepper panel over the frozen element - when help is actually needed:
  //   - the clicked element's parent (within the stage's bounds) cannot be hit directly
  //     (selectors.js#isHitReachable), i.e. there is a level the user physically cannot
  //     click; or
  //   - the stage's own validation would reject/doubt the pick (stage.needsHelp); or
  //   - the user Shift-clicked, which always opens it.
  // Padded, well-formed markup therefore still commits on one click, byte-for-byte as
  // before. In the stepper the user walks the linear ancestor chain (selectors.js#
  // levelChain): down stops at the element actually clicked, up at the stage's bound
  // (<body> for a container, the child of the container for an item, the item itself
  // for a field), with a live validation line for the level currently selected.
  //
  // Every stepper control is a real in-page button whose aria-label is a
  // `playright:ui:level:*` marker, so the click Playwright records against it is dropped
  // by ir.js's existing `marker.kind === 'ui'` no-op - and the panel carries
  // data-playright-chrome so observe() never mistakes it for a per-item body event.
  // Keyboard (Arrow keys / Enter / Escape) is handled on a WINDOW capture listener that
  // stops the event there: Playwright's recorder listens on `document` (capture), which
  // comes later on the propagation path, so it never sees the key and never records a
  // stray `press` step.
  let levelPanel = null;
  let levelRoot = null;
  let frozen = null; // { raw, chain, idx, suggested, reason }

  // Every stage: { top(raw) -> bound element or null, preview(raw) -> element a click
  // would select, suggest(chain, raw) -> starting index, needsHelp(raw) -> bool,
  // hiddenMatters(raw, chain) -> whether an unclickable parent is worth stopping for
  // (a flush page wrapper above a perfectly good list is not),
  // describe(el, ctx) -> { tone, text, canUse }, commit(el, ctx) }. `ctx` is
  // { raw, suggested }; a commit with el === ctx.suggested means "exactly what a plain
  // single click would have picked".

  function hitTestThroughPicker(fn) {
    if (!picker) return fn();
    picker.style.pointerEvents = 'none';
    try { return fn(); } finally { picker.style.pointerEvents = 'auto'; }
  }

  function under(x, y) {
    return hitTestThroughPicker(() => document.elementFromPoint(x, y));
  }

  function parentHidden(chain) {
    if (!chain || chain.length < 2) return false;
    return !hitTestThroughPicker(() => isHitReachable(chain[1], (x, y) => document.elementFromPoint(x, y)));
  }

  function placeBox(el) {
    if (!hoverBox) return null;
    const rect = el ? el.getBoundingClientRect() : null;
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      hoverBox.style.display = 'none';
      return rect;
    }
    hoverBox.style.display = 'block';
    hoverBox.style.left = rect.left + 'px';
    hoverBox.style.top = rect.top + 'px';
    hoverBox.style.width = rect.width + 'px';
    hoverBox.style.height = rect.height + 'px';
    return rect;
  }

  function highlight(el, hint) {
    const rect = placeBox(el);
    if (!hoverBadge) return;
    if (!el) { hoverBadge.style.display = 'none'; return; }
    const info = siblingMatchInfo(el);
    const noBox = !rect || (rect.width === 0 && rect.height === 0);
    hoverBadge.textContent = info.tag.toUpperCase() + ' (' + info.matched + ' of ' + info.total + ')'
      + (noBox ? ' · no box' : '') + (hint ? ' · ' + hint : '');
    hoverBadge.style.display = 'block';
    const left = rect && !noBox ? rect.left : (lastPointer ? lastPointer.x : 4);
    const top = rect && !noBox ? rect.top : (lastPointer ? lastPointer.y : 26);
    hoverBadge.style.left = Math.max(4, left) + 'px';
    hoverBadge.style.top = Math.max(4, top - 22) + 'px';
  }

  function hoverAt(x, y) {
    if (!picker || frozen || !pickStage) return;
    const raw = under(x, y);
    if (!raw || isOurs(raw)) { hoverRaw = null; hoverShown = null; highlight(null); return; }
    // The preview (chooseItem for an item pick) and the hidden-parent probe are only
    // worth recomputing when the cursor reaches a different element.
    if (raw !== hoverRaw) {
      hoverRaw = raw;
      hoverShown = pickStage.preview(raw) || raw;
      const top = pickStage.top(raw);
      const chain = top ? levelChain(raw, top) : null;
      hoverHint = chain && pickStage.hiddenMatters(raw, chain) && parentHidden(chain) ? '⇡ ' + levelLabel(chain[1]) + ' hidden, click to choose level' : '';
    }
    highlight(hoverShown, hoverHint);
  }

  function ensureLevelPanel() {
    if (levelPanel) return;
    levelPanel = document.createElement('div');
    levelPanel.className = 'pr-level-panel';
    levelPanel.setAttribute('data-pr', 'level-panel');
    levelPanel.setAttribute('data-playright-chrome', '');
    levelPanel.hidden = true;
    levelRoot = isolate(levelPanel);
    levelRoot.innerHTML += '<div class="pr-level-reason" data-pr="level-reason"></div>'
      + '<div class="pr-level-crumbs" data-pr="level-crumbs"></div>'
      + '<div class="pr-level-actions">'
      + '<button type="button" data-pr="level-up" aria-label="' + PREFIX + 'ui:level:up" title="Select the element around this one (Arrow Up)"><span aria-hidden="true">▲ Parent</span></button>'
      + '<button type="button" data-pr="level-down" aria-label="' + PREFIX + 'ui:level:down" title="Go back towards what you clicked (Arrow Down)"><span aria-hidden="true">▼ Child</span></button>'
      + '<button type="button" data-pr="level-preview" aria-label="' + PREFIX + 'ui:level:preview" title="Show details about this choice"><span aria-hidden="true">🔍 Preview</span></button>'
      + '<span class="pr-level-spacer"></span>'
      + '<button type="button" data-pr="level-use" class="pr-level-use" aria-label="' + PREFIX + 'ui:level:use" title="Use this element (Enter)"><span aria-hidden="true">✓ Use</span></button>'
      + '<button type="button" data-pr="level-cancel" aria-label="' + PREFIX + 'ui:level:cancel" title="Back to picking (Escape)"><span aria-hidden="true">✕</span></button>'
      + '</div>'
      + '<div class="pr-level-info" data-pr="level-info"></div>'
      + '<div class="pr-level-preview-detail" data-pr="level-preview-detail" hidden></div>';
    document.documentElement.appendChild(levelPanel);

    levelRoot.querySelector('[data-pr="level-up"]').addEventListener('click', () => stepLevel(1));
    levelRoot.querySelector('[data-pr="level-down"]').addEventListener('click', () => stepLevel(-1));
    levelRoot.querySelector('[data-pr="level-use"]').addEventListener('click', () => useLevel());
    levelRoot.querySelector('[data-pr="level-cancel"]').addEventListener('click', () => unfreeze());
    levelRoot.querySelector('[data-pr="level-preview"]').addEventListener('click', () => togglePreviewDetail());
    levelRoot.querySelector('[data-pr="level-crumbs"]').addEventListener('click', (e) => {
      const crumb = e.target.closest && e.target.closest('[data-level-idx]');
      if (!crumb || !frozen) return;
      frozen.idx = Number(crumb.getAttribute('data-level-idx'));
      renderLevel();
    });
  }

  // Expands/collapses the full ranked-candidate breakdown for the level currently
  // selected in the stepper - the same data window.__playright.pickPreview() computes
  // (ranked item-selector candidates, occurrence count, item tag), surfaced here as a
  // visible button instead of requiring a devtools console round-trip. Only stages that
  // define previewDetails() show the button at all (currently: the item-pick stage,
  // since that is the one chooseItem() decision worth double-checking before committing).
  function togglePreviewDetail() {
    if (!frozen || !pickStage?.previewDetails) return;
    const detailEl = levelRoot.querySelector('[data-pr="level-preview-detail"]');
    if (!detailEl.hidden) { detailEl.hidden = true; return; }

    const el = frozen.chain[frozen.idx];
    const details = el.isConnected
      ? pickStage.previewDetails(el, { raw: frozen.raw, suggested: frozen.suggested })
      : null;
    if (!details) {
      detailEl.textContent = 'No details for this element.';
    } else {
      detailEl.textContent = 'Ways to find each item, best first: ' + details.candidates.join('  >  ')
        + '\nTimes what you clicked appears: ' + details.occurrenceCount
        + '\nElement type: <' + details.itemTag + '>';
    }
    detailEl.hidden = false;
    positionLevelPanel(el.isConnected ? el : frozen.raw);
  }


  function currentLevelInfo() {
    const el = frozen.chain[frozen.idx];
    if (!el.isConnected || !frozen.raw.isConnected) {
      return { tone: 'bad', text: 'The page changed under this selection. Click the element again.', canUse: false };
    }
    return pickStage.describe(el, { raw: frozen.raw, suggested: frozen.suggested });
  }

  function renderLevel() {
    if (!frozen || !levelPanel) return;
    const { chain, idx } = frozen;
    const el = chain[idx];

    levelRoot.querySelector('[data-pr="level-reason"]').textContent = frozen.reason;

    // Innermost - what you actually clicked (index 0) - always leads, growing OUTWARD
    // to the right toward body: td › tr › [tbody] › table › ... . Index 0 is always
    // pinned into view even when the current level (`idx`) has been stepped up far
    // enough that the sliding window below would otherwise leave it off-screen -
    // the breadcrumb starts from the child unconditionally, never from an ancestor,
    // regardless of where the stepper's current level happens to be. Long chains
    // still show a window around the current level (plus the pinned 0) so the panel
    // stays one line, with "…" marking any gap that isn't shown.
    const crumbs = levelRoot.querySelector('[data-pr="level-crumbs"]');
    crumbs.textContent = '';
    const hi = Math.min(chain.length - 1, Math.max(idx + 3, 6));
    const lo = Math.max(0, Math.min(idx - 3, chain.length - 7));
    const addSep = (text) => {
      const sep = document.createElement('span');
      sep.className = 'pr-level-sep';
      sep.textContent = text;
      crumbs.appendChild(sep);
    };
    const addCrumb = (i) => {
      const crumb = document.createElement('button');
      crumb.type = 'button';
      crumb.className = 'pr-level-crumb' + (i === idx ? ' is-current' : '');
      crumb.setAttribute('data-level-idx', String(i));
      crumb.setAttribute('aria-label', PREFIX + 'ui:level:at:' + i);
      crumb.title = i === 0 ? 'What you clicked' : i + ' level(s) above what you clicked';
      const text = document.createElement('span');
      text.setAttribute('aria-hidden', 'true');
      text.textContent = levelLabel(chain[i]);
      crumb.appendChild(text);
      crumbs.appendChild(crumb);
    };
    const shown = Array.from(new Set([0, ...Array.from({ length: hi - lo + 1 }, (_, k) => lo + k)])).sort((a, b) => a - b);
    let prev = -1;
    for (const i of shown) {
      if (prev >= 0) addSep(i - prev > 1 ? '›  … ' : '›');
      addCrumb(i);
      prev = i;
    }
    if (hi < chain.length - 1) addSep('›  … ');

    const info = currentLevelInfo();
    const infoEl = levelRoot.querySelector('[data-pr="level-info"]');
    infoEl.textContent = (info.tone === 'good' ? '✓ ' : info.tone === 'bad' ? '✕ ' : info.tone === 'warn' ? '⚠ ' : '• ') + info.text;
    infoEl.className = 'pr-level-info pr-level-info--' + info.tone;

    levelRoot.querySelector('[data-pr="level-up"]').disabled = idx >= chain.length - 1;
    levelRoot.querySelector('[data-pr="level-down"]').disabled = idx <= 0;
    levelRoot.querySelector('[data-pr="level-use"]').disabled = !info.canUse;

    // Only stages that can compute the ranked-candidate breakdown (currently the
    // item-pick stage) show the button at all - hidden, not just disabled, so it
    // doesn't imply a feature the container/field stages don't have.
    const previewBtn = levelRoot.querySelector('[data-pr="level-preview"]');
    previewBtn.hidden = !pickStage?.previewDetails;
    // Stale from a level the user has since moved away from - collapse it rather than
    // showing detail for the wrong element.
    levelRoot.querySelector('[data-pr="level-preview-detail"]').hidden = true;

    highlight(el.isConnected ? el : null, idx === 0 ? 'clicked' : '▲' + idx);
    levelPanel.hidden = false;
    positionLevelPanel(el);
  }

  // Below the selection when there is room, else above it, clamped into the viewport.
  function positionLevelPanel(el) {
    const margin = 8;
    const panelRect = levelPanel.getBoundingClientRect();
    const rect = el.isConnected ? el.getBoundingClientRect() : null;
    let left = rect ? rect.left : margin;
    let top = rect ? rect.bottom + margin : margin;
    if (rect && top + panelRect.height > window.innerHeight - margin) top = rect.top - panelRect.height - margin;
    left = Math.min(Math.max(margin, left), Math.max(margin, window.innerWidth - panelRect.width - margin));
    top = Math.min(Math.max(margin, top), Math.max(margin, window.innerHeight - panelRect.height - margin));
    levelPanel.style.left = left + 'px';
    levelPanel.style.top = top + 'px';
  }

  function freeze(raw, chain, idx, reason) {
    ensureLevelPanel();
    // Last in the document wins at equal z-index: above the toolbar and any message.
    document.documentElement.appendChild(levelPanel);
    frozen = { raw, chain, idx, suggested: chain[idx], reason };
    if (cursorLabel) cursorLabel.style.display = 'none';
    renderLevel();
  }

  function unfreeze() {
    frozen = null;
    if (levelPanel) levelPanel.hidden = true;
    hoverRaw = null;
    highlight(null);
    if (lastPointer) hoverAt(lastPointer.x, lastPointer.y);
  }

  function stepLevel(delta) {
    if (!frozen) return;
    const next = frozen.idx + delta;
    if (next < 0 || next >= frozen.chain.length) return;
    frozen.idx = next;
    renderLevel();
  }

  function useLevel() {
    if (!frozen || !pickStage) return;
    const info = currentLevelInfo();
    if (!info.canUse) { renderLevel(); return; }
    const stage = pickStage;
    const el = frozen.chain[frozen.idx];
    const ctx = { raw: frozen.raw, suggested: frozen.suggested };
    closePicker();
    stage.commit(el, ctx);
  }

  // True for an event that started on any part of the overlay. Inside the toolbar's open
  // shadow root a listener out here sees `event.target` retargeted to the host, so the
  // real element is read from composedPath().
  const fromChrome = (e) => e.target === host || isOurs(e.composedPath()[0]);

  // Key events on the overlay never reach Playwright's recorder (a window-capture
  // listener runs before its document-capture one), so using the toolbar from the
  // keyboard records no `press` step. preventDefault is NOT called for those, so Enter
  // and Space still operate the focused button, which records the same single click a
  // mouse does. Keys that drive a pick, and anything typed while one is waiting, are
  // swallowed entirely.
  const swallowedKeys = new Set();
  const swallow = (e) => {
    e.preventDefault();
    e.stopImmediatePropagation();
    swallowedKeys.add(e.key);
  };
  window.addEventListener('keydown', (e) => {
    if (frozen) {
      const actions = { ArrowUp: () => stepLevel(1), ArrowDown: () => stepLevel(-1), Enter: useLevel, Escape: unfreeze };
      const act = actions[e.key];
      if (act) { swallow(e); act(); return; }
    }
    if (e.key === 'Escape' && pending) { swallow(e); abandonPick(); return; }
    if (e.key === 'Escape' && fromChrome(e)) { swallow(e); closeFieldCard(); return; }
    if (fromChrome(e)) { e.stopImmediatePropagation(); return; }
    if (picker && e.key !== 'Tab') swallow(e);
  }, true);
  for (const type of ['keyup', 'keypress']) {
    window.addEventListener(type, (e) => {
      const driven = type === 'keyup' ? swallowedKeys.delete(e.key) : swallowedKeys.has(e.key);
      if (driven) { e.preventDefault(); e.stopImmediatePropagation(); return; }
      if (fromChrome(e)) e.stopImmediatePropagation();
    }, true);
  }

  // Clicks on marker elements must reach the recorder (that recording, then ir.js
  // dropping it by marker, IS the mechanism). Any other click on the overlay - panel
  // text or padding - must not, or it becomes a stray step, and a stray step is what a
  // following "Wait" would attach itself to. The second click of a double-click on the
  // toolbar is dropped too: the recorder would fold it into the first one, renamed to
  // whatever the button says by then.
  for (const type of ['click', 'dblclick']) {
    window.addEventListener(type, (e) => {
      if (!fromChrome(e)) return;
      const target = e.composedPath()[0];
      const repeated = e.target === host && (e.detail > 1 || type === 'dblclick');
      if (!repeated && target.closest('[aria-label^="' + PREFIX + '"]')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      // A click on a control's text label still works. The synthetic click is untrusted,
      // so the recorder ignores it.
      const control = type === 'click' && target.closest('label')?.control;
      if (!control) return;
      if (control.type === 'radio') control.click();
      else control.focus();
    }, true);
  }

  function onPickerClick(raw, force) {
    const stage = pickStage;
    const top = stage.top(raw);
    const chain = top ? levelChain(raw, top) : null;
    // Outside the stage's bounds: the stage's own commit path owns the error message.
    if (!chain) { closePicker(); stage.commit(raw, { raw, suggested: raw }); return; }

    const hidden = stage.hiddenMatters(raw, chain) && parentHidden(chain);
    const doubtful = stage.needsHelp(raw);
    if (!force && !hidden && !doubtful) {
      closePicker();
      stage.commit(raw, { raw, suggested: raw });
      return;
    }

    const reason = hidden
      ? levelLabel(chain[1]) + ' is behind what you clicked and cannot be clicked itself. Move up a level to select it.'
      : doubtful
        ? 'Not sure this is the right element. Move up or down a level, then press Use.'
        : 'Choose which element to use.';
    freeze(raw, chain, Math.min(chain.length - 1, Math.max(0, stage.suggest(chain, raw))), reason);
  }

  let viewportRaf = 0;
  function onViewportChange() {
    if (viewportRaf) return;
    viewportRaf = requestAnimationFrame(() => {
      viewportRaf = 0;
      if (frozen) renderLevel();
      else if (lastPointer) { hoverRaw = null; hoverAt(lastPointer.x, lastPointer.y); }
    });
  }

  function closePicker() {
    frozen = null;
    if (levelPanel) levelPanel.hidden = true;
    if (picker) { picker.remove(); picker = null; }
    window.removeEventListener('scroll', onViewportChange, true);
    window.removeEventListener('resize', onViewportChange);
    cursorLabel = null;
    hoverBadge = null;
    hoverBox = null;
    hoverRaw = null;
    hoverShown = null;
    pickStage = null;
  }

  // `instruction` is short, imperative cursor-label copy ("Click the CONTAINER") -
  // always supplied by the F state machine below (pickParent/pickItem), never
  // hardcoded here, so it always names the actual next step rather than a generic
  // "pick something". `stage` is the per-pick policy described above.
  function openPicker(instruction, stage) {
    closePicker();
    pickStage = stage;

    picker = document.createElement('div');
    picker.setAttribute('role', 'button');
    picker.setAttribute('aria-label', PREFIX + 'pick');
    picker.setAttribute('data-playright-chrome', '');
    picker.className = 'pr-picker';
    // The stylesheet's radial gradient is the "armed state" vignette: everything dims
    // except a soft spotlight near the centre, a signal (on top of the crosshair cursor)
    // that this whole viewport is live for picking - and it swallows the click via the
    // listener below regardless of where in that gradient it lands.
    const pickerRoot = isolate(picker);

    hoverBox = document.createElement('div');
    hoverBox.className = 'pr-pick-box';
    pickerRoot.appendChild(hoverBox);

    cursorLabel = document.createElement('div');
    cursorLabel.className = 'pr-cursor-label';
    cursorLabel.textContent = instruction;
    pickerRoot.appendChild(cursorLabel);

    hoverBadge = document.createElement('div');
    hoverBadge.className = 'pr-hover-badge';
    pickerRoot.appendChild(hoverBadge);

    picker.addEventListener('mousemove', (e) => {
      lastPointer = { x: e.clientX, y: e.clientY };
      if (frozen) return;
      cursorLabel.style.display = 'block';
      cursorLabel.style.left = e.clientX + 'px';
      cursorLabel.style.top = e.clientY + 'px';
      hoverAt(e.clientX, e.clientY);
    });

    picker.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      lastPointer = { x: e.clientX, y: e.clientY };
      const raw = under(e.clientX, e.clientY);
      if (!raw || isOurs(raw)) return;
      // A click while frozen is a fresh pick at the new point, under the normal rules.
      if (frozen) { frozen = null; levelPanel.hidden = true; }
      onPickerClick(raw, e.shiftKey);
    }, true);

    window.addEventListener('scroll', onViewportChange, { capture: true, passive: true });
    window.addEventListener('resize', onViewportChange, { passive: true });
    document.documentElement.appendChild(picker);
  }

  // --- R ----------------------------------------------------------------------

  let rOpen = false;
  rBtn.addEventListener('click', () => {
    abandonPick({ quiet: true });
    rOpen = !rOpen;
    // Label the button with what the NEXT press will mean, so the press just recorded
    // carries the meaning it actually had.
    rBtn.setAttribute('aria-label', PREFIX + (rOpen ? 'R:end' : 'R:start'));
    rBtn.title = rOpen ? TITLE_R.open : TITLE_R.closed;
    paint(rBtn, rOpen);
    updateOpenStrip();
    say(rOpen
      ? 'Repeat pages is on.\nDo the steps for one page, ending with the click that goes to the next page. Then press Repeat pages again.'
      : 'Repeat pages: done. Those steps will run on every page.', rOpen ? null : 'good');
  });

  // --- F ----------------------------------------------------------------------
  //
  // Strictly sequential, enforced here rather than trusted: arm -> pick parent ->
  // pick item -> record body -> close. At most one F is ever in flight, which is what
  // makes the out-of-band pick payloads unambiguous on the Node side. While picking, the
  // button's marker is `ui:F:cancel`, so pressing it again opens nothing.
  let fState = 'idle';
  let fItem = null;
  // The address the item was picked at: an item gone from a page still at that address was
  // replaced by the site, whereas one gone after a navigation is simply on another page.
  let fItemHref = null;
  // Every item of the picked list, as it is now: what a field pick is checked against.
  let fItems = () => [];
  let bodySeq = 0;
  // Whether anything has been done since the item was picked.
  let bodyUsed = false;

  function resetF() {
    fState = 'idle';
    fItem = null;
    fBtn.setAttribute('aria-label', PREFIX + 'F:arm');
    fBtn.title = TITLE_F.idle;
    paint(fBtn, false);
    updateOpenStrip();
    closePicker();
    updateFieldsVisibility();
  }

  function pickParent() {
    fState = 'parent';
    fBtn.setAttribute('aria-label', PREFIX + 'ui:F:cancel');
    fBtn.title = TITLE_F.parent;
    updateOpenStrip();
    say('For each item, step 1 of 2:\nClick the whole list or grid that holds the items (not a single item).\n\nThis click will not affect the site.' + CANCEL_HINT);
    const onParent = (parentEl) => {
      const parents = parentCandidates(parentEl);
      if (!parents.length) {
        say('That element cannot be found reliably later.\nTry clicking a slightly different part of the list.', 'bad');
        pickParent();
        return;
      }
      pickItem(parentEl, parents);
    };
    openPicker('Click the whole list', {
      top: () => document.body,
      preview: (raw) => raw,
      // Always start the stepper at the innermost element - what was actually
      // clicked - never at some distant ancestor. A "most repeating same-tag
      // children anywhere up to body" heuristic used to pick the initial level here,
      // but on a real page with several unrelated repeating blocks (nav lists,
      // widget grids, footer links) it could jump the default selection to one of
      // those instead of the list actually under the click - confusing at best, and
      // on at least one real site landing the initial pick on an unrelated section
      // with more repeating children than the intended table. The user can still
      // step up manually with "Parent" if the clicked element itself isn't usable;
      // `needsHelp`/`hiddenMatters` below are what open the stepper in the first
      // place; this only controls where it starts.
      suggest: () => 0,
      needsHelp: (raw) => !hasRepeatingDescendant(raw),
      // A flush parent only matters when it is a better list than what was clicked:
      // the <tr> behind a <td>, the gapless <ul> behind an <li> - not the layout
      // wrapper around a list that was clicked correctly.
      hiddenMatters: (raw, chain) => repeatingChildren(chain[1]).count > repeatingChildren(raw).count,
      describe: (el) => {
        const direct = repeatingChildren(el);
        if (direct.count >= 2) return { tone: 'good', text: direct.count + ' similar items inside', canUse: true };
        if (hasRepeatingDescendant(el)) return { tone: 'neutral', text: 'The items are deeper inside this', canUse: true };
        return { tone: 'warn', text: 'Nothing repeats inside this. Move up to the list or grid.', canUse: true };
      },
      commit: (el) => onParent(el),
    });
  }

  function pickItem(parentEl, parents) {
    fState = 'item';
    fBtn.title = TITLE_F.item;
    updateOpenStrip();
    say('For each item, step 2 of 2:\nNow click one item in that list (one card or row).\n\nThis click will not affect the site either.' + CANCEL_HINT);
    // `opts.pinned` only comes from the level stepper, when the user chose a level other
    // than the one chooseItem() would have picked on its own.
    const onItem = (clicked, opts) => {
      if (!parentEl.contains(clicked)) {
        say('That element is not inside the list you picked.\nStarting over: click the whole list again.', 'bad');
        pickParent();
        return;
      }

      const chosen = chooseItem(clicked, parentEl, opts);
      if (!chosen) {
        say('That element does not repeat in the list in a way that can be found reliably.\nClick the whole list again, then a card or row that repeats.', 'bad');
        pickParent();
        return;
      }

      fItem = chosen.level;
      fItemHref = location.href;
      const itemSelector = chosen.cands[0].selector;
      fItems = () => (parentEl.isConnected ? Array.from(parentEl.querySelectorAll(itemSelector)) : [fItem]);
      fState = 'body';
      bodySeq = 0;
      bodyUsed = false;
      const pickId = pending?.id;
      pending = null;
      fBtn.setAttribute('aria-label', PREFIX + 'F:close');
      fBtn.title = TITLE_F.body;
      paint(fBtn, true);
      updateOpenStrip();
      // Only now does a field selector have anything to be relative to.
      updateFieldsVisibility();

      const count = chosen.count;
      send({
        type: 'F', phase: 'scope', id: pickId,
        parents: parents.map((p) => p.selector),
        items: chosen.cands.map((c) => c.selector),
        count,
        occurrenceCount: chosen.occurrence.count,
        exact: chosen.exact,
        itemTag: chosen.level.tagName.toLowerCase(),
      });

      // Validated live and shown immediately. A count of 0 or 1, or one that disagrees
      // with how often the clicked element actually appears, is knowable in the instant
      // it is picked - the previous implementation wrote matchCount: 0 to disk and only
      // failed days later, at replay time.
      const headline = 'Found ' + count + ' items.';
      const finish = '\nWhen the steps for one item are done, press For each item again.'
        + '\nTo discard this choice, press For each item now, before doing anything else.';
      if (chosen.exact) {
        say(headline + '\n\nWhat you do now will be repeated for each of them.' + finish, 'good');
      } else {
        say(headline
          + '\n\nPlease check: what you clicked appears ' + chosen.occurrence.count
          + ' time(s) in that list, which does not match.' + finish, 'warn');
      }
    };

    // What a level resolves to: the plain single-click result at the suggested level,
    // a pinned evaluation of exactly that element anywhere else.
    const resolveAt = (el, ctx) => (el === ctx.suggested
      ? chooseItem(ctx.raw, parentEl)
      : chooseItem(el, parentEl, { pinned: true }));

    let previewRaw = null;
    let previewChosen = null;
    const autoChoice = (raw) => {
      if (raw !== previewRaw) { previewRaw = raw; previewChosen = chooseItem(raw, parentEl); }
      return previewChosen;
    };

    openPicker('Click one item', {
      // Up stops at the container's direct child on the clicked path - the container
      // itself can never be its own repeating item.
      top: (raw) => {
        if (raw === parentEl || !parentEl.contains(raw)) return null;
        let node = raw;
        while (node.parentElement !== parentEl) node = node.parentElement;
        return node;
      },
      // Outline what will ACTUALLY be picked (often an ancestor), not the raw hit.
      preview: (raw) => {
        if (!parentEl.contains(raw) || raw === parentEl) return raw;
        const chosen = autoChoice(raw);
        return chosen ? chosen.level : raw;
      },
      suggest: (chain, raw) => {
        const chosen = autoChoice(raw);
        const i = chosen ? chain.indexOf(chosen.level) : -1;
        return i >= 0 ? i : 0;
      },
      needsHelp: (raw) => {
        const chosen = autoChoice(raw);
        return !chosen || !chosen.exact;
      },
      // When chooseItem() already climbed above the clicked element, a flush parent of
      // that element is beside the point; only a pick stuck AT the clicked level (a
      // <td> standing in for its <tr>) needs the stepper.
      hiddenMatters: (raw, chain) => {
        const chosen = autoChoice(raw);
        return !chosen || chain.indexOf(chosen.level) <= 0;
      },
      describe: (el, ctx) => {
        const chosen = resolveAt(el, ctx);
        if (!chosen) return { tone: 'bad', text: 'This does not repeat in the list in a way that can be found reliably.', canUse: false };
        const found = chosen.count + ' items found';
        if (chosen.exact) return { tone: 'good', text: found, canUse: true };
        return { tone: 'warn', text: found + ', but what you clicked appears ' + chosen.occurrence.count + ' time(s)', canUse: true };
      },
      // The full breakdown behind describe()'s one-line summary - same fields
      // window.__playright.pickPreview() returns, computed from the live selection
      // instead of via querySelector'd strings against a saved snapshot. Backs the
      // level panel's "Preview" button (togglePreviewDetail above).
      previewDetails: (el, ctx) => {
        const chosen = resolveAt(el, ctx);
        if (!chosen) return null;
        return {
          candidates: chosen.cands.map((c) => c.selector),
          occurrenceCount: chosen.occurrence.count,
          itemTag: chosen.level.tagName.toLowerCase(),
        };
      },
      commit: (el, ctx) => (el === ctx.suggested ? onItem(ctx.raw) : onItem(el, { pinned: true })),
    });
  }

  fBtn.addEventListener('click', () => {
    if (pickingItem()) { abandonPick(); return; }
    abandonPick({ quiet: true });
    if (fState === 'idle') { arm('F'); pickParent(); return; }
    const discarded = fState === 'body' && !bodyUsed;
    resetF();
    if (discarded) say('For each item: discarded, because no steps were done for an item.', 'warn');
    else say('For each item: done.', 'good');
  });

  // While an F body is being recorded, report for each observed interaction whether it
  // targeted the current item (and how to reach it from the item root). Node pairs
  // these with the recorded actions in order, cross-checking the reported text against
  // the action's own selector before trusting the pairing.
  function observe(event) {
    if (fState !== 'body' || !fItem) return;
    const target = event.target;
    if (!target || isOurs(target)) return;
    const inItem = target === fItem || fItem.contains(target);
    bodyUsed = true;
    send({
      type: 'F', phase: 'bodyEvent', n: bodySeq++,
      inItem,
      rel: inItem ? relativeCandidates(target, fItem) : null,
      tag: target.tagName ? target.tagName.toLowerCase() : null,
      text: textOf(target),
    });
  }

  document.addEventListener('click', observe, { capture: true, passive: true });
  // Playwright merges keystrokes into a single fill action finalised around commit/blur,
  // which is what `change` tracks here too.
  document.addEventListener('change', observe, { capture: true, passive: true });

  // --- field extraction (Phase 3.2) --------------------------------------------
  //
  // No preset field names - this overlay has no idea whether the page it's recording
  // against is a job board, a product listing, or something else entirely, so "+ Field"
  // is the only entry point and the user always types the label that fits their own
  // page. One-shot arm -> pick -> capture, not a toggle: typing a label and confirming
  // arms picking for that field, the very next picker click captures it (out-of-band,
  // same as F's scope pick), and the toolbar falls straight back to idle - ready for the
  // next field - with no separate "close" gesture the way F needs one. That is also why
  // the marker only has a `pick` phase (`playright:field:pick:<key>`, see
  // generalize.js#parseMarker): there is nothing else to name.
  //
  // Only meaningful, and only shown, while an F body is open (fState === 'body') - a
  // field selector is relative to fItem, which does not exist otherwise.
  const fieldsRow = shadow.querySelector('[data-pr="fields"]');
  const fieldAddBtn = shadow.querySelector('[data-pr="field-add-btn"]');
  const fieldCustomWrap = shadow.querySelector('[data-pr="field-custom"]');
  const fieldInput = shadow.querySelector('[data-pr="field-input"]');
  const fieldConfirmBtn = shadow.querySelector('[data-pr="field-confirm-btn"]');
  const fieldCancelBtn = shadow.querySelector('[data-pr="field-cancel-btn"]');

  // No-op markers (kind "field", phase anything but "pick" - see ir.js's field
  // handling) so these are recognized as overlay chrome and dropped, the same way
  // stepper/settings buttons are. Never change, so set once here rather than per-click.
  // The input needs one too, not just the buttons around it: typing into it commits a
  // real `fill` action (Playwright records the text box being filled, same as any real
  // form field), and isOverlayAction() keys off the marker prefix regardless of action
  // type - a plain `placeholder` is not an accessible NAME, so without this the fill
  // would leak into the recorded flow as a stray step.
  fieldAddBtn.setAttribute('aria-label', PREFIX + 'field:add');
  fieldInput.setAttribute('aria-label', PREFIX + 'field:input');
  fieldCancelBtn.setAttribute('aria-label', PREFIX + 'ui:field-cancel');

  let fieldArmedKey = null;

  // Names offered while typing.
  function suggest(list, names) {
    for (const name of names) {
      if ([...list.children].some((option) => option.value === name)) continue;
      const option = document.createElement('option');
      option.value = name;
      list.appendChild(option);
    }
  }

  function updateFieldsVisibility() {
    const show = fState === 'body';
    // A value can be taken from any page, with or without a list.
    fieldsRow.hidden = false;
    // Checks on a saved field, and leaving an item out, exist only inside an item.
    const fieldOption = shadow.querySelector('[data-pr="assert-type"] option[value="field"]');
    const skipOption = shadow.querySelector('[data-pr="assert-fail"] option[value="skip"]');
    fieldOption.disabled = !show;
    skipOption.disabled = !show;
    if (!show) {
      const type = shadow.querySelector('[data-pr="assert-type"]');
      const fail = shadow.querySelector('[data-pr="assert-fail"]');
      if (type.value === 'field') { type.value = 'exists'; type.dispatchEvent(new Event('change')); }
      if (fail.value === 'skip') fail.value = 'fail';
    }
    fitExtras();
  }

  function closeFieldCard() {
    fieldCustomWrap.hidden = true;
    fitExtras();
  }

  // `instruction` mirrors pickParent/pickItem's cursor-label style. Re-entrant: called
  // both for a fresh pill press AND by onFieldPick's own error branches to retry the
  // SAME field.
  function armField(key) {
    fieldArmedKey = key;
    say('Field "' + key + '": click the value.\n\nInside an item it is saved for every item; anywhere else it is read from the page (or the item\'s own page).\n\nThis click will not affect the site.' + CANCEL_HINT, null);
    openPicker('Click the ' + key + ' value', {
      // Up stops at the item root itself (relative selector '') for a value inside the
      // item; anywhere else it is a value of the page.
      top: (raw) => (inCurrentItem(raw) ? fItem : document.body),
      preview: (raw) => raw,
      suggest: () => 0,
      needsHelp: (raw) => (inCurrentItem(raw) ? !relativeCandidates(raw, fItem).length : !parentCandidates(raw).length),
      hiddenMatters: () => true,
      describe: (el) => {
        const text = textOf(el);
        const shown = text ? 'Value: ' + JSON.stringify(text) : 'This element has no text';
        if (!inCurrentItem(el)) {
          if (!parentCandidates(el).length) return { tone: 'bad', text: 'This element cannot be found reliably later. Try another one.', canUse: false };
          return { tone: 'good', text: shown + ' (from the page)', canUse: true };
        }
        const rel = relativeCandidates(el, fItem);
        if (!rel.length) return { tone: 'bad', text: 'Cannot be told apart from other elements in the item. Move up a level.', canUse: false };
        return { tone: 'good', text: shown, canUse: true };
      },
      commit: (el) => onFieldPick(el),
    });
  }

  // Inside the item being repeated (false on the item's own page, where there is no item).
  const inCurrentItem = (el) => !!(fState === 'body' && fItem && fItem.isConnected && (el === fItem || fItem.contains(el)));

  function onFieldPick(el) {
    // The site re-drew the list under the picked item: a value clicked now cannot be placed in
    // it, and must not quietly become a value of the whole page.
    if (fState === 'body' && fItem && !fItem.isConnected && location.href === fItemHref) {
      abandonPick({ quiet: true });
      say('The list was redrawn by the site, so the item picked earlier is gone. Finish "For each item" and pick the list again.', 'bad');
      fieldArmedKey = null;
      return;
    }
    if (!inCurrentItem(el)) {
      const parents = parentCandidates(el);
      if (!parents.length) {
        say('That element cannot be found reliably later.\nTry a slightly different one.', 'bad');
        armField(fieldArmedKey);
        return;
      }
      const key = fieldArmedKey;
      finishPick({ key, inItem: false, selectors: parents.map((p) => p.selector), tag: el.tagName.toLowerCase(), text: textOf(el) });
      suggest(shadow.querySelector('[data-pr="fields-list"]'), [key]);
      say('Saved "' + key + '" from the page: ' + JSON.stringify(textOf(el) || '').slice(0, 80), 'good');
      fieldArmedKey = null;
      return;
    }
    const rel = relativeCandidates(el, fItem);
    if (!rel.length) {
      say('That element cannot be found reliably later.\nTry a slightly different one, or Shift-click to choose a larger element around it.', 'bad');
      armField(fieldArmedKey);
      return;
    }
    const key = fieldArmedKey;
    bodyUsed = true;
    const items = fItems();
    finishPick({
      key, rel, matches: fieldMatches(rel, items), items: items.length, tag: el.tagName.toLowerCase(), text: textOf(el),
    });
    suggest(shadow.querySelector('[data-pr="fields-list"]'), [key]);
    say('Saved "' + key + '": ' + JSON.stringify(textOf(el) || '').slice(0, 80), 'good');
    fieldArmedKey = null;
  }

  fieldAddBtn.addEventListener('click', () => {
    // A list or item still being picked is not given up for a field.
    if (pickingItem()) { say(FINISH_ITEM_FIRST, 'warn'); return; }
    abandonPick({ quiet: true });
    fieldCustomWrap.hidden = false;
    fieldInput.value = '';
    fieldConfirmBtn.setAttribute('aria-label', PREFIX + 'field:pick:');
    fieldConfirmBtn.disabled = true;
    fitExtras();
    fieldInput.focus();
  });

  fieldCancelBtn.addEventListener('click', () => {
    abandonPick({ quiet: true });
    closeFieldCard();
  });

  // Pressing Enter in the input submits the form, which the browser does by clicking the
  // submit button - so the recorder sees the same marker click as with a mouse.
  fieldCustomWrap.addEventListener('submit', (e) => e.preventDefault());

  // Sets the confirm button's aria-label as the user TYPES, not inside its own click
  // handler - the marker IS the accessible name Playwright reads off the button at the
  // moment it is clicked, so it has to already be correct before that click happens,
  // not mutated by the same event that fires it.
  fieldInput.addEventListener('input', () => {
    const label = fieldInput.value.trim();
    fieldConfirmBtn.setAttribute('aria-label', PREFIX + 'field:pick:' + label);
    fieldConfirmBtn.disabled = !label;
  });

  fieldConfirmBtn.addEventListener('click', (e) => {
    e.preventDefault();
    const label = fieldInput.value.trim();
    if (!label) return;
    closeFieldCard();
    arm('field');
    armField(label);
  });

  // --- Check panel (an `assert` step) -------------------------------------------
  //
  // Resolves to one outcome in one instant, same as a field pick - no arm/close
  // pairing, so ir.js needs only a single fixed marker (`playright:assert:pick`, set
  // once in overlay.html, never mutated) to know "a pick happened here"; everything
  // that pick actually checks travels out-of-band, same channel field uses.
  //
  // Independent of fState/rOpen on purpose: a page-scoped assert ("this banner is
  // gone", "we're on the confirmation page") is not tied to being inside an open F
  // body the way a field extraction is - it can be pressed any time the toolbar is
  // idle, and it still nests inside whatever repeat/foreach happens to be open at the
  // moment (ir.js just pushes it onto top().body), the same as any other page-scoped
  // action recorded while a block is open.
  const assertPanel = shadow.querySelector('[data-pr="assert"]');
  const assertTypeSelect = shadow.querySelector('[data-pr="assert-type"]');
  const assertAttrInput = shadow.querySelector('[data-pr="assert-attr"]');
  const assertValueInput = shadow.querySelector('[data-pr="assert-value"]');
  const assertPickBtn = shadow.querySelector('[data-pr="assert-pick-btn"]');
  const assertCaptureBtn = shadow.querySelector('[data-pr="assert-capture-btn"]');

  // Same reasoning as fieldInput's own marker: a real interaction with these (a
  // `selectOption` on the dropdown, a `fill` on either text box) would otherwise be
  // recorded with a marker-free generated selector and leak into flow.json as a
  // stray step - kind 'ui' so ir.js drops it regardless of phase, same bucket the
  // settings panel's own radios fall into.
  assertTypeSelect.setAttribute('aria-label', PREFIX + 'ui:assert-type');
  assertAttrInput.setAttribute('aria-label', PREFIX + 'ui:assert-attr');
  assertValueInput.setAttribute('aria-label', PREFIX + 'ui:assert-value');

  // Which of the two check-building fields (attribute name, expected value) this type
  // actually needs, and whether it needs an element picked at all ("url-*" reads the
  // current page's own URL instead - see updateAssertControls below).
  const ASSERT_TYPE_INFO = {
    exists: { needsValue: false, needsAttr: false, needsPick: true },
    'not-exists': { needsValue: false, needsAttr: false, needsPick: true },
    multiple: { needsValue: false, needsAttr: false, needsPick: true },
    'text-equals': { needsValue: true, needsAttr: false, needsPick: true },
    'text-contains': { needsValue: true, needsAttr: false, needsPick: true },
    attribute: { needsValue: true, needsAttr: true, needsPick: true },
    'url-contains': { needsValue: false, needsAttr: false, needsPick: false },
    'url-equals': { needsValue: false, needsAttr: false, needsPick: false },
    field: { needsValue: false, needsAttr: false, needsPick: false },
  };
  const assertFieldInput = shadow.querySelector('[data-pr="assert-field"]');
  const assertOpSelect = shadow.querySelector('[data-pr="assert-op"]');
  const assertFailSelect = shadow.querySelector('[data-pr="assert-fail"]');
  const assertCallInput = shadow.querySelector('[data-pr="assert-call"]');
  const OPS_WITHOUT_VALUE = ['not-empty', 'number'];
  assertFieldInput.setAttribute('aria-label', PREFIX + 'ui:assert-field');
  assertOpSelect.setAttribute('aria-label', PREFIX + 'ui:assert-op');
  assertFailSelect.setAttribute('aria-label', PREFIX + 'ui:assert-fail');
  assertCallInput.setAttribute('aria-label', PREFIX + 'ui:assert-call');

  function assertReady() {
    const info = ASSERT_TYPE_INFO[assertTypeSelect.value];
    if (assertTypeSelect.value === 'field') {
      if (!assertFieldInput.value.trim()) return false;
      return OPS_WITHOUT_VALUE.includes(assertOpSelect.value) || !!assertValueInput.value.trim();
    }
    if (info.needsValue && !assertValueInput.value.trim()) return false;
    if (info.needsAttr && !assertAttrInput.value.trim()) return false;
    return true;
  }

  function updateAssertControls() {
    const info = ASSERT_TYPE_INFO[assertTypeSelect.value];
    assertAttrInput.hidden = !info.needsAttr;
    const onField = assertTypeSelect.value === 'field';
    assertFieldInput.hidden = !onField;
    assertOpSelect.hidden = !onField;
    assertValueInput.hidden = onField ? OPS_WITHOUT_VALUE.includes(assertOpSelect.value) : !info.needsValue;
    assertCaptureBtn.textContent = onField ? 'Add check' : 'Use this URL';
    assertPickBtn.hidden = !info.needsPick;
    assertCaptureBtn.hidden = info.needsPick;
    assertPickBtn.disabled = !assertReady();
    assertCaptureBtn.disabled = !assertReady();
  }

  assertTypeSelect.addEventListener('change', () => { updateAssertControls(); fitExtras(); });
  assertAttrInput.addEventListener('input', updateAssertControls);
  assertValueInput.addEventListener('input', updateAssertControls);
  assertFieldInput.addEventListener('input', updateAssertControls);
  assertOpSelect.addEventListener('change', () => { updateAssertControls(); fitExtras(); });
  updateAssertControls();

  // Gives up a field, Check or Wait pick. A "For each item" pick is left running: these
  // panels may not take it over.
  const abandonSidePick = () => { if (!pickingItem()) abandonPick(); };

  aBtn.addEventListener('click', () => {
    const show = assertPanel.hidden;
    abandonSidePick();
    if (show) { closeOtherPanels(assertPanel); updateAssertControls(); }
    showPanel(assertPanel, aBtn, show);
  });

  // Built once here from the panel's current controls, then carried unchanged through
  // either path below (arm-and-pick, or the immediate URL capture) - so the payload a
  // later picker click sends is exactly what the dropdown said at the moment "Pick
  // target"/"Capture" was pressed, not whatever the dropdown happens to show later.
  function currentCheckPayload() {
    const check = currentCheck();
    const call = assertCallInput.value.trim();
    return check && {
      ...check,
      ...(assertFailSelect.value !== 'fail' && { onFail: assertFailSelect.value }),
      ...(call && { call }),
    };
  }

  function currentCheck() {
    const type = assertTypeSelect.value;
    const value = assertValueInput.value.trim();
    switch (type) {
      case 'exists': return { checkType: 'count', op: 'gte', count: 1 };
      case 'not-exists': return { checkType: 'count', op: 'eq', count: 0 };
      case 'multiple': return { checkType: 'count', op: 'gt', count: 1 };
      case 'text-equals': return { checkType: 'text-equals', value };
      case 'text-contains': return { checkType: 'text-contains', value };
      case 'attribute': return { checkType: 'attribute', attribute: assertAttrInput.value.trim(), value };
      case 'field': {
        const op = assertOpSelect.value;
        return {
          checkType: 'field', field: assertFieldInput.value.trim(), op, ...(!OPS_WITHOUT_VALUE.includes(op) && { value }),
        };
      }
      case 'url-contains': return { checkType: 'url', op: 'contains', value: location.href };
      case 'url-equals': return { checkType: 'url', op: 'equals', value: location.href };
      default: return null;
    }
  }

  function resetAssertPanel() {
    assertValueInput.value = '';
    assertAttrInput.value = '';
    assertFieldInput.value = '';
    assertCallInput.value = '';
    assertFailSelect.value = 'fail';
    updateAssertControls();
  }

  function onAssertPick(el) {
    const parents = parentCandidates(el);
    if (!parents.length) {
      say('That element cannot be found reliably later.\nTry a slightly different one.', 'bad');
      armAssertPick();
      return;
    }
    const payload = currentCheckPayload();
    // Inside the current item the check is made on every item, relative to it.
    const inItem = !!(fState === 'body' && fItem && (el === fItem || fItem.contains(el)));
    const rel = inItem ? relativeCandidates(el, fItem) : [];
    if (inItem && !rel.length) {
      say('That element cannot be told apart inside the item.\nTry a slightly different one.', 'bad');
      armAssertPick();
      return;
    }
    bodyUsed = true;
    finishPick({
      ...payload, ...(inItem && { rel }), selectors: parents.map((p) => p.selector), tag: el.tagName.toLowerCase(), text: textOf(el),
    });
    say((inItem ? 'Check saved for every item: ' : 'Check saved: ') + JSON.stringify(textOf(el) || '').slice(0, 80), 'good');
    resetAssertPanel();
  }

  function armAssertPick() {
    say('Check: click the element to check.\n\nThis click will not affect the site.' + CANCEL_HINT, null);
    openPicker('Click the element to check', {
      top: () => document.body,
      preview: (raw) => raw,
      suggest: () => 0,
      needsHelp: () => false,
      hiddenMatters: () => false,
      describe: (el) => {
        const parents = parentCandidates(el);
        if (!parents.length) return { tone: 'bad', text: 'This element cannot be found reliably later. Try another one.', canUse: false };
        return { tone: 'good', text: describeElement(el), canUse: true };
      },
      commit: (el) => onAssertPick(el),
    });
  }

  assertPickBtn.addEventListener('click', () => {
    if (!assertReady()) return;
    if (pickingItem()) { refusePick('assert', FINISH_ITEM_FIRST); return; }
    arm('assert');
    armAssertPick();
  });

  // No picker for a URL check - the marker and the out-of-band payload both fire from
  // this same click, immediately, since there is no element to pick.
  assertCaptureBtn.addEventListener('click', () => {
    if (!assertReady()) return;
    if (pickingItem()) { refusePick('assert', FINISH_ITEM_FIRST); return; }
    const payload = currentCheckPayload();
    arm('assert');
    bodyUsed = true;
    finishPick(payload);
    say(payload.checkType === 'field'
      ? 'Check saved for every item: field ' + JSON.stringify(payload.field)
      : 'Check saved: URL ' + (payload.op === 'equals' ? 'is' : 'contains') + ' ' + JSON.stringify(payload.value), 'good');
    resetAssertPanel();
  });

  // Shows or hides one of the toolbar's panels. They float beside the button row, so
  // opening one never moves the toolbar.
  function showPanel(panel, btn, show) {
    panel.hidden = !show;
    paint(btn, show);
    fitExtras();
  }

  // Only one side panel is open at a time.
  function closeOtherPanels(keep) {
    for (const [panel, btn] of [[assertPanel, aBtn], [waitPanel, wBtn], [scrollPanel, sBtn], [callPanel, cBtn]]) {
      if (panel !== keep && !panel.hidden) showPanel(panel, btn, false);
    }
  }

  const describeElement = (el) => {
    const text = textOf(el);
    return text ? 'Element: ' + JSON.stringify(text) : 'Element: ' + levelLabel(el);
  };

  // --- Wait panel ---------------------------------------------------------------
  //
  // Same arm -> pick -> capture shape as the Check panel: the fixed
  // `playright:wait:pick` marker fixes the position in the action stream, and the choice
  // plus the picked element follow out-of-band.
  const waitPanel = shadow.querySelector('[data-pr="wait"]');
  const waitStateSelect = shadow.querySelector('[data-pr="wait-state"]');
  const waitTimeoutInput = shadow.querySelector('[data-pr="wait-timeout"]');
  const waitPickBtn = shadow.querySelector('[data-pr="wait-pick-btn"]');
  const MAX_WAIT_SECONDS = Number(waitTimeoutInput.max);
  const WAIT_REFUSALS = {
    'no-step': 'Wait: there is no step to follow yet.\nClick or type something first, then press Wait.',
    'after-block': 'Wait: a block was just finished, so this wait would be thrown away.\nUse Wait before finishing a block, or after your next step.',
  };

  waitStateSelect.setAttribute('aria-label', PREFIX + 'ui:wait-state');
  waitTimeoutInput.setAttribute('aria-label', PREFIX + 'ui:wait-timeout');
  const waitAmountRow = shadow.querySelector('[data-pr="wait-amount-row"]');
  const waitAmountLabel = shadow.querySelector('[data-pr="wait-amount-label"]');
  const waitAmountInput = shadow.querySelector('[data-pr="wait-amount"]');
  const waitTimeoutRow = shadow.querySelector('[data-pr="wait-timeout-row"]');
  waitAmountInput.setAttribute('aria-label', PREFIX + 'ui:wait-amount');

  // The settings chosen at the moment "Pick element" was pressed.
  let waitChoice = null;

  function waitTimeoutMs() {
    const seconds = Number(waitTimeoutInput.value);
    return Number.isFinite(seconds) && seconds > 0 && seconds <= MAX_WAIT_SECONDS ? Math.round(seconds * 1000) : null;
  }

  // The two kinds that need no element: { state, ms } or { state, count }, else null.
  function waitAmount() {
    const value = Number(waitAmountInput.value);
    if (waitAmountInput.value.trim() === '' || !Number.isFinite(value) || value <= 0) return null;
    if (waitStateSelect.value === 'count') return Number.isInteger(value) ? { state: 'count', count: value } : null;
    return value <= MAX_WAIT_SECONDS ? { state: 'pause', ms: Math.round(value * 1000) } : null;
  }

  const waitNeedsElement = () => waitStateSelect.value === 'visible' || waitStateSelect.value === 'hidden';

  function updateWaitControls() {
    const element = waitNeedsElement();
    const count = waitStateSelect.value === 'count';
    waitAmountRow.hidden = element;
    waitTimeoutRow.hidden = !element;
    waitAmountLabel.textContent = count ? 'Items (on the first page of the next list)' : 'Seconds (up to ' + MAX_WAIT_SECONDS + ')';
    waitPickBtn.textContent = element ? 'Pick element' : 'Add wait';
    waitPickBtn.disabled = element ? !waitTimeoutMs() : !waitAmount();
  }

  waitStateSelect.addEventListener('change', () => {
    waitAmountInput.value = waitStateSelect.value === 'count' ? '10' : '2';
    updateWaitControls();
    fitExtras();
  });
  waitTimeoutInput.addEventListener('input', updateWaitControls);
  waitAmountInput.addEventListener('input', updateWaitControls);
  updateWaitControls();
  // A page that navigates by itself mid-pick takes the picker with it; best effort.
  window.addEventListener('pagehide', () => abandonPick({ quiet: true }));

  wBtn.addEventListener('click', () => {
    const show = waitPanel.hidden;
    abandonSidePick();
    if (show) closeOtherPanels(waitPanel);
    showPanel(waitPanel, wBtn, show);
  });

  function onWaitPick(el) {
    const parents = parentCandidates(el);
    if (!parents.length) {
      say('That element cannot be found reliably later.\nTry a slightly different one.', 'bad');
      armWaitPick();
      return;
    }
    const { state, timeoutMs } = waitChoice;
    const inItem = !!(fState === 'body' && fItem && (el === fItem || fItem.contains(el)));
    const selectors = parents.map((p) => p.selector);
    finishPick({ state, timeoutMs, selectors, inItem, tag: el.tagName.toLowerCase(), text: textOf(el) });
    const summary = 'Wait saved: up to ' + timeoutMs / 1000 + ' s until ' + describeElement(el).replace('Element: ', '')
      + (state === 'hidden' ? ' disappears.' : ' appears.');
    if (inItem) {
      say(summary + '\n\nPlease check: this element is inside one item, but replay looks for it on the whole page.', 'warn');
    } else if (selectors[0].includes(':nth-of-type')) {
      say(summary + '\n\nPlease check: nothing marks this element out, so it is found by its position on the page.', 'warn');
    } else {
      say(summary, 'good');
    }
  }

  function armWaitPick() {
    say('Wait: click the element to wait for.\n\nThis click will not affect the site.' + CANCEL_HINT, null);
    openPicker('Click the element to wait for', {
      top: () => document.body,
      preview: (raw) => raw,
      suggest: () => 0,
      needsHelp: () => false,
      hiddenMatters: () => false,
      describe: (el) => {
        const parents = parentCandidates(el);
        if (!parents.length) return { tone: 'bad', text: 'This element cannot be found reliably later. Try another one.', canUse: false };
        return { tone: 'good', text: describeElement(el), canUse: true };
      },
      commit: (el) => onWaitPick(el),
    });
  }

  waitPickBtn.addEventListener('click', () => {
    if (!waitNeedsElement()) {
      const amount = waitAmount();
      if (!amount) return;
      if (pickingItem()) { refusePick('wait', FINISH_ITEM_FIRST); return; }
      arm('wait');
      bodyUsed = true;
      finishPick(amount);
      say(amount.state === 'pause'
        ? 'Wait saved: replay pauses here for ' + amount.ms / 1000 + ' s.'
        : 'Wait saved: the next list must show at least ' + amount.count + ' item(s), or the replay fails.', 'good');
      return;
    }
    const timeoutMs = waitTimeoutMs();
    if (!timeoutMs) return;
    if (pickingItem()) { refusePick('wait', FINISH_ITEM_FIRST); return; }
    waitChoice = { state: waitStateSelect.value, timeoutMs };
    arm('wait');
    armWaitPick();
    // Only Node knows what has been recorded (it survives navigations), so ask it
    // whether this wait has a step to follow, and withdraw the pick if not.
    const { id } = pending;
    Promise.resolve(window.__pwEvent?.({ type: 'wait', query: true })).then((reason) => {
      if (!WAIT_REFUSALS[reason] || pending?.id !== id) return;
      abandonPick({ quiet: true });
      say(WAIT_REFUSALS[reason], 'warn');
    });
  });

  // --- Scroll panel ---------------------------------------------------------------
  const scrollPanel = shadow.querySelector('[data-pr="scroll"]');
  const scrollToSelect = shadow.querySelector('[data-pr="scroll-to"]');
  const scrollPickBtn = shadow.querySelector('[data-pr="scroll-pick-btn"]');
  scrollToSelect.setAttribute('aria-label', PREFIX + 'ui:scroll-to');

  scrollToSelect.addEventListener('change', () => {
    scrollPickBtn.textContent = scrollToSelect.value === 'element' ? 'Pick element' : 'Add scroll';
  });
  sBtn.addEventListener('click', () => {
    const show = scrollPanel.hidden;
    abandonSidePick();
    if (show) closeOtherPanels(scrollPanel);
    showPanel(scrollPanel, sBtn, show);
  });

  function onScrollPick(el) {
    const parents = parentCandidates(el);
    if (!parents.length) {
      say('That element cannot be found reliably later.\nTry a slightly different one.', 'bad');
      armScrollPick();
      return;
    }
    bodyUsed = true;
    finishPick({ to: 'element', selectors: parents.map((p) => p.selector), text: textOf(el) });
    el.scrollIntoView({ block: 'center' });
    say('Scroll saved: to ' + describeElement(el).replace('Element: ', ''), 'good');
  }

  function armScrollPick() {
    say('Scroll: click the element to scroll to.\n\nThis click will not affect the site.' + CANCEL_HINT, null);
    openPicker('Click the element to scroll to', {
      top: () => document.body,
      preview: (raw) => raw,
      suggest: () => 0,
      needsHelp: () => false,
      hiddenMatters: () => false,
      describe: (el) => {
        if (!parentCandidates(el).length) return { tone: 'bad', text: 'This element cannot be found reliably later. Try another one.', canUse: false };
        return { tone: 'good', text: describeElement(el), canUse: true };
      },
      commit: (el) => onScrollPick(el),
    });
  }

  scrollPickBtn.addEventListener('click', () => {
    if (pickingItem()) { refusePick('scroll', FINISH_ITEM_FIRST); return; }
    arm('scroll');
    if (scrollToSelect.value === 'element') { armScrollPick(); return; }
    const to = scrollToSelect.value;
    bodyUsed = true;
    finishPick({ to });
    window.scrollTo(0, to === 'top' ? 0 : document.documentElement.scrollHeight);
    say('Scroll saved: to the ' + to + ' of the page.', 'good');
  });

  // --- Function panel -------------------------------------------------------------
  const callPanel = shadow.querySelector('[data-pr="call"]');
  const callNameInput = shadow.querySelector('[data-pr="call-name"]');
  const callAddBtn = shadow.querySelector('[data-pr="call-add-btn"]');
  callNameInput.setAttribute('aria-label', PREFIX + 'ui:call-name');
  callNameInput.addEventListener('input', () => { callAddBtn.disabled = !callNameInput.value.trim(); });
  cBtn.addEventListener('click', () => {
    const show = callPanel.hidden;
    abandonSidePick();
    if (show) closeOtherPanels(callPanel);
    showPanel(callPanel, cBtn, show);
  });
  callAddBtn.addEventListener('click', () => {
    const handler = callNameInput.value.trim();
    if (!handler) return;
    if (pickingItem()) { refusePick('call', FINISH_ITEM_FIRST); return; }
    arm('call');
    bodyUsed = true;
    finishPick({ handler });
    say('Function saved: replay calls "' + handler + '" here' + (fState === 'body' ? ', for every item.' : '.'), 'good');
    callNameInput.value = '';
    callAddBtn.disabled = true;
  });

  // --- settings panel (Phase 3.4) -----------------------------------------------
  //
  // Mounted in the page's light DOM (document.documentElement), not the overlay's
  // shadow root - a transformed ancestor (the toolbar host uses `transform` for its
  // positioning) becomes the containing block for `position:fixed` descendants, which
  // would land the panel off-screen. Same reasoning as the toast layer above.
  //
  // Built and appended EAGERLY (right here, not lazily on first gear-button click):
  // unlike the toast layer, which only needs to exist when there is something to say,
  // this panel's presence-but-hidden state is itself observable (tests, and any real
  // user peeking at devtools) from the moment the page loads. Lazily creating it left
  // a window where `[data-pr="settings-panel"]` simply did not exist yet.
  //
  // Each radio's aria-label IS its marker (`playright:ui:position:<value>` /
  // `playright:ui:orientation:<value>`), exactly like the R/F buttons and field pills
  // above - not the human-readable "Top-Left" text, which stays in the <span> as the
  // visible (but not accessible-name) label. That is what lets ir.js recognise and
  // drop the click via the existing `marker.kind === 'ui'` no-op - the actual element
  // the user (or Playwright) clicks carries the marker directly, so there is no need
  // for - and no leaked duplicate from - a second synthetic marker click.
  let settingsPanel = null;
  let settingsRoot = null;

  // --- position & orientation state ---------------------------------------------
  //
  // Two independent axes: WHERE the toolbar sits (positionState) and how its buttons
  // lay out within it (orientationState). Both start at the defaults overlay.css's
  // :host rule and the settings radios below already assumed (top-right corner,
  // vertical) and are mutated ONLY through applyPosition() / applyFreePosition() /
  // applyOrientation() further down - a Settings radio click, a drag, and
  // window.__playright.restore() after a navigation all funnel through the same
  // three functions, so there is exactly one place that decides what the
  // toolbar's position/orientation actually is right now.
  let positionState = { mode: 'corner', corner: 'top-right' };
  let orientationState = 'vertical';

  const CORNER_STYLES = {
    'top-right': { top: '12px', right: '12px', bottom: 'auto', left: 'auto' },
    'top-left': { top: '12px', left: '12px', bottom: 'auto', right: 'auto' },
    'bottom-right': { bottom: '12px', right: '12px', top: 'auto', left: 'auto' },
    'bottom-left': { bottom: '12px', left: '12px', top: 'auto', right: 'auto' },
  };

  // Keeps the Settings radios honest about the CURRENT position/orientation,
  // regardless of whether it got there via a radio click, a drag-to-corner snap,
  // a free-form drop (no radio applies - both groups go unchecked), or restore()
  // after a navigation. `.checked = true` does not fire `change`, so this never
  // feeds back into applyPosition()/applyOrientation() itself.
  function syncSettingsRadios() {
    if (!settingsPanel) return;
    for (const radio of settingsRoot.querySelectorAll('input[name="position"]')) {
      radio.checked = positionState.mode === 'corner' && radio.value === positionState.corner;
    }
    for (const radio of settingsRoot.querySelectorAll('input[name="orientation"]')) {
      radio.checked = radio.value === orientationState;
    }
  }

  function initSettingsPanel() {
    if (settingsPanel) return;

    settingsPanel = document.createElement('div');
    settingsPanel.className = 'pr-settings-panel';
    settingsPanel.setAttribute('data-pr', 'settings-panel');
    settingsPanel.setAttribute('data-playright-chrome', '');
    settingsPanel.hidden = true;
    settingsRoot = isolate(settingsPanel);

    settingsRoot.innerHTML += `
      <div class="pr-settings-header">
        <div class="pr-settings-title">Position</div>
      </div>
      <div class="pr-settings-group">
        <label class="pr-settings-radio">
          <input type="radio" name="position" value="top-right" data-pr="pos-top-right" aria-label="${PREFIX}ui:position:top-right" />
          <span>Top-Right</span>
        </label>
        <label class="pr-settings-radio">
          <input type="radio" name="position" value="top-left" data-pr="pos-top-left" aria-label="${PREFIX}ui:position:top-left" />
          <span>Top-Left</span>
        </label>
        <label class="pr-settings-radio">
          <input type="radio" name="position" value="bottom-right" data-pr="pos-bottom-right" aria-label="${PREFIX}ui:position:bottom-right" />
          <span>Bottom-Right</span>
        </label>
        <label class="pr-settings-radio">
          <input type="radio" name="position" value="bottom-left" data-pr="pos-bottom-left" aria-label="${PREFIX}ui:position:bottom-left" />
          <span>Bottom-Left</span>
        </label>
      </div>
      <div class="pr-settings-header">
        <div class="pr-settings-title">Orientation</div>
      </div>
      <div class="pr-settings-group">
        <label class="pr-settings-radio">
          <input type="radio" name="orientation" value="vertical" data-pr="orient-vertical" aria-label="${PREFIX}ui:orientation:vertical" />
          <span>Vertical</span>
        </label>
        <label class="pr-settings-radio">
          <input type="radio" name="orientation" value="horizontal" data-pr="orient-horizontal" aria-label="${PREFIX}ui:orientation:horizontal" />
          <span>Horizontal</span>
        </label>
      </div>
    `;
    document.documentElement.appendChild(settingsPanel);

    syncSettingsRadios();

    // Wire up position and orientation change handlers. The `change` event fires on
    // the SAME element whose aria-label is the marker, so Playwright's recorder
    // already captured the right accessible name before this handler even runs.
    for (const radio of settingsRoot.querySelectorAll('input[name="position"]')) {
      radio.addEventListener('change', (e) => {
        applyPosition(e.target.value);
        send({ type: 'ui', kind: 'position', mode: 'corner', corner: e.target.value });
      });
    }

    for (const radio of settingsRoot.querySelectorAll('input[name="orientation"]')) {
      radio.addEventListener('change', (e) => {
        applyOrientation(e.target.value);
        send({ type: 'ui', kind: 'orientation', orientation: e.target.value });
      });
    }
  }

  // Anchors the settings panel to wherever the toolbar ACTUALLY is, instead of the
  // fixed top-right corner `.pr-settings-panel`'s base CSS assumes - the toolbar moves
  // (any of 4 corners via applyPosition(), row/column via applyOrientation()) and the
  // panel has to follow it. It opens beside a vertical toolbar and above/below a
  // horizontal one, toward the middle of the viewport, so the toolbar never covers it;
  // then it is clamped on screen. Needs the panel to be visible so it can be measured.
  function positionSettingsPanel() {
    if (!settingsPanel) return;
    const bar = host.getBoundingClientRect();
    const size = settingsPanel.getBoundingClientRect();
    const margin = 8;
    const onRight = bar.left + bar.width / 2 > window.innerWidth / 2;
    const onBottom = bar.top + bar.height / 2 > window.innerHeight / 2;
    let left;
    let top;
    if (orientationState === 'horizontal') {
      left = onRight ? bar.right - size.width : bar.left;
      top = onBottom ? bar.top - size.height - margin : bar.bottom + margin;
    } else {
      left = onRight ? bar.left - size.width - margin : bar.right + margin;
      top = onBottom ? bar.bottom - size.height : bar.top;
    }
    const clamp = (value, max) => Math.min(Math.max(margin, value), Math.max(margin, max - margin));
    settingsPanel.style.left = clamp(left, window.innerWidth - size.width) + 'px';
    settingsPanel.style.top = clamp(top, window.innerHeight - size.height) + 'px';
    settingsPanel.style.right = 'auto';
    settingsPanel.style.bottom = 'auto';
  }

  // Bug fix: positionSettingsPanel() above only ever reads a LIVE
  // getBoundingClientRect() off the gear button, but until now nothing called it
  // again after the panel opened - it was only invoked once, at open time (and
  // whenever applyPosition()/applyOrientation() themselves moved the toolbar). A
  // plain viewport resize or device rotation while the panel was open left it
  // pinned to those stale coordinates, visibly detached from the toolbar
  // (real, reported symptom: "when orientation changes the menu stays in the old
  // place"). This mirrors the picker/level-panel's existing resize/scroll
  // handling (see onViewportChange, openPicker/closePicker above) - registered
  // only while the settings panel is actually open, torn down when it closes, so
  // a closed panel costs nothing.
  function onSettingsViewportChange() {
    positionSettingsPanel();
  }

  function openSettingsPanel() {
    if (!settingsPanel) initSettingsPanel();
    settingsPanel.hidden = false;
    positionSettingsPanel();
    window.addEventListener('resize', onSettingsViewportChange, { passive: true });
    window.addEventListener('orientationchange', onSettingsViewportChange);
  }

  function closeSettingsPanel() {
    if (!settingsPanel || settingsPanel.hidden) return;
    window.removeEventListener('resize', onSettingsViewportChange);
    window.removeEventListener('orientationchange', onSettingsViewportChange);
    settingsPanel.hidden = true;
  }

  function toggleSettingsPanel() {
    if (!settingsPanel) initSettingsPanel();
    if (settingsPanel.hidden) openSettingsPanel();
    else closeSettingsPanel();
  }

  // Canonical `mode: 'corner'` setter - used by the Settings radios (a real
  // recorded click, so record.js learns the new corner straight from the
  // marker on that click) and by the drag handle's snap-on-release (not a
  // recorded action, so the drag handler sends it out-of-band; see onDragEnd).
  function applyPosition(corner) {
    const styles = CORNER_STYLES[corner];
    if (!styles) return;
    positionState = { mode: 'corner', corner };
    host.style.top = styles.top;
    host.style.right = styles.right;
    host.style.bottom = styles.bottom;
    host.style.left = styles.left;
    host.style.transform = 'none';
    syncSides();
    // The gear button (and, mid-drag, the whole toolbar) just moved; keep an
    // already-open Settings panel glued to it, and the radios truthful.
    if (settingsPanel && !settingsPanel.hidden) positionSettingsPanel();
    syncSettingsRadios();
  }

  // Free-form placement (drag), independent of the 4 named corners. Clamped into
  // the viewport so a drag can never leave the toolbar partly or fully
  // off-screen - also reused on window resize (see the always-on resize listener
  // below) to pull an already-placed free-form toolbar back on screen after the
  // window shrinks out from under it.
  function applyFreePosition(left, top) {
    const rect = host.getBoundingClientRect();
    const width = rect.width || 0;
    const height = rect.height || 0;
    const clampedLeft = Math.min(Math.max(0, left), Math.max(0, window.innerWidth - width));
    const clampedTop = Math.min(Math.max(0, top), Math.max(0, window.innerHeight - height));
    positionState = { mode: 'free', left: clampedLeft, top: clampedTop };
    host.style.left = clampedLeft + 'px';
    host.style.top = clampedTop + 'px';
    host.style.right = 'auto';
    host.style.bottom = 'auto';
    host.style.transform = 'none';
    syncSides();
    if (settingsPanel && !settingsPanel.hidden) positionSettingsPanel();
    syncSettingsRadios();
  }

  // The strip and panels float beside the toolbar, on the side with room: next to a
  // vertical toolbar, above or below a horizontal one. These attributes tell overlay.css
  // which edge the toolbar is nearest.
  function syncSides() {
    const rect = host.getBoundingClientRect();
    const corner = positionState.mode === 'corner' ? positionState.corner : null;
    const right = corner ? corner.endsWith('right') : positionState.left + rect.width / 2 > window.innerWidth / 2;
    const bottom = corner ? corner.startsWith('bottom') : positionState.top + rect.height / 2 > window.innerHeight / 2;
    host.setAttribute('data-side-x', right ? 'right' : 'left');
    host.setAttribute('data-side-y', bottom ? 'bottom' : 'top');
    host.style.setProperty('--pr-align', right ? 'flex-end' : 'flex-start');
    fitExtras();
    if (toastLayer) positionToast(); // a message already showing must move out of the way
  }

  // Limits the floating panels to the room between their anchored edge and the window
  // edge; beyond that they scroll.
  function fitExtras() {
    if (!host.isConnected) return;
    const bar = host.getBoundingClientRect();
    const bottom = host.getAttribute('data-side-y') === 'bottom';
    const horizontal = orientationState === 'horizontal';
    const room = horizontal
      ? (bottom ? bar.top : window.innerHeight - bar.bottom) - 14
      : (bottom ? bar.bottom : window.innerHeight - bar.top) - 8;
    extras.style.maxHeight = Math.max(60, room) + 'px';
  }

  function applyOrientation(orientation) {
    orientationState = orientation === 'horizontal' ? 'horizontal' : 'vertical';
    host.style.flexDirection = orientationState === 'horizontal' ? 'row' : 'column';
    // CSS hook (see overlay.css's .pr-drag-handle rule) so the grip glyph can lie
    // on its side in horizontal layout - a stable attribute instead of
    // string-matching the style attribute.
    host.setAttribute('data-orientation', orientationState);
    syncSides();
    if (settingsPanel && !settingsPanel.hidden) positionSettingsPanel();
    syncSettingsRadios();
  }

  settingsBtn.addEventListener('click', () => {
    toggleSettingsPanel();
  });

  // --- drag handle: freeform placement + corner snap -----------------------------
  //
  // Mousedown on the handle switches the toolbar from wherever it's pinned (a
  // named corner, or an earlier free-form spot) into live left/top tracking under
  // the cursor. The snap decision - whether releasing lands back on one of the 4
  // named corners, magnetically, or stays exactly where it was dropped - is made
  // ONLY at mouseup, not live during the drag: snapping mid-drag would make the
  // toolbar visibly jump out from under the cursor while the user is still moving
  // it, which reads as broken rather than assistive.
  //
  // A drag itself is mousedown/mousemove/mouseup, never a `click`, so none of
  // this is recordable by Playwright's recorder - which is exactly why the final
  // position has to be forwarded to Node explicitly (via send(), the same
  // out-of-band channel F's scope/field picks already use) instead of riding a
  // marker the way the Settings radios do.
  const SNAP_THRESHOLD_PX = 48;
  let dragOffset = null;

  function nearestCorner(rect) {
    const distances = {
      'top-left': Math.hypot(rect.left, rect.top),
      'top-right': Math.hypot(window.innerWidth - rect.right, rect.top),
      'bottom-left': Math.hypot(rect.left, window.innerHeight - rect.bottom),
      'bottom-right': Math.hypot(window.innerWidth - rect.right, window.innerHeight - rect.bottom),
    };
    let best = null;
    for (const corner of Object.keys(distances)) {
      if (!best || distances[corner] < distances[best]) best = corner;
    }
    return distances[best] <= SNAP_THRESHOLD_PX ? best : null;
  }

  function onDragStart(e) {
    e.preventDefault();
    const rect = host.getBoundingClientRect();
    dragOffset = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    // Avoid repositioning the Settings panel on every pixel of the drag - simpler
    // and cheaper than keeping it glued to a button that is itself in motion.
    closeSettingsPanel();
    // Start free-tracking from exactly the toolbar's current on-screen spot, so
    // switching a corner-pinned toolbar into drag mode never visibly jumps.
    applyFreePosition(rect.left, rect.top);
    row.classList.add('is-dragging');
    window.addEventListener('mousemove', onDragMove);
    window.addEventListener('mouseup', onDragEnd);
  }

  function onDragMove(e) {
    if (!dragOffset) return;
    applyFreePosition(e.clientX - dragOffset.x, e.clientY - dragOffset.y);
  }

  function onDragEnd() {
    if (!dragOffset) return;
    dragOffset = null;
    row.classList.remove('is-dragging');
    window.removeEventListener('mousemove', onDragMove);
    window.removeEventListener('mouseup', onDragEnd);

    const rect = host.getBoundingClientRect();
    const snapTo = nearestCorner(rect);
    if (snapTo) {
      applyPosition(snapTo);
      send({ type: 'ui', kind: 'position', mode: 'corner', corner: snapTo });
    } else {
      // Fractions of the CURRENT viewport, not raw px - a navigation can load
      // into a differently-sized viewport, and restore() converts these back to
      // px against whatever size the new page actually has.
      send({
        type: 'ui', kind: 'position', mode: 'free',
        leftFrac: positionState.left / window.innerWidth,
        topFrac: positionState.top / window.innerHeight,
      });
    }
  }

  dragHandle.addEventListener('mousedown', onDragStart);

  // Always-on (unlike the settings-panel listener above, this isn't gated to
  // "while something is open"): after a resize, pull a free-form-placed toolbar
  // back fully on screen if the window shrank out from under it. Corner
  // placements need no equivalent - their CSS (top/right/bottom/left: 12px) is
  // inherently resize-safe.
  window.addEventListener('resize', () => {
    if (positionState.mode === 'free') applyFreePosition(positionState.left, positionState.top);
    else syncSides();
  }, { passive: true });

  // --- mount ------------------------------------------------------------------

  // Playwright's recorder draws its own toolbar and highlight in <x-pw-glass>. Its
  // toolbar covers ours and can stop the recording from inside the page, so it is hidden.
  // (The `hideToolbar` option is dropped by the protocol in 1.62.) A constructed
  // stylesheet also works on pages whose security policy blocks inline styles.
  function hideRecorderChrome() {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('x-pw-glass { display: none !important; }');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  }

  const mount = () => {
    if (!document.body) return;
    if (!document.getElementById(OVERLAY_ID)) {
      document.body.appendChild(host);
      hideRecorderChrome();
      applyPosition('top-right');
    }
    // Built (hidden) here rather than deferred to the first gear-button click.
    // installOverlay() itself runs via addInitScript BEFORE document.documentElement
    // exists (confirmed: appendChild there throws "Cannot read properties of null"),
    // which is exactly why mount() itself is deferred to DOMContentLoaded below - so
    // this piggybacks on that same readiness gate rather than adding a second one.
    // `[data-pr="settings-panel"]` must be findable-but-hidden as soon as
    // window.__playright exists, not only after the gear button is first clicked.
    initSettingsPanel();
  };

  window.__playright = {
    // Something Node noticed that the person should know while still recording.
    notify(message) {
      say(message, null);
    },

    // Diagnostic: what WOULD the picker choose for this container/target pair? Any page
    // snapshot saved under sites/<id>/failures/ can be replayed through a changed picker
    // offline with this, instead of re-recording against the live site to find out.
    pickPreview(containerSelector, targetSelector) {
      const parentEl = document.querySelector(containerSelector);
      const clicked = document.querySelector(targetSelector);
      if (!parentEl || !clicked) return { error: 'container or target not found' };
      if (!parentEl.contains(clicked)) return { error: 'target is not inside the container' };
      const chosen = chooseItem(clicked, parentEl);
      if (!chosen) return { error: 'no addressable repeating unit found' };
      return {
        parents: parentCandidates(parentEl).map((p) => p.selector),
        items: chosen.cands.map((c) => c.selector),
        count: chosen.count,
        occurrenceCount: chosen.occurrence.count,
        exact: chosen.exact,
        relativeSelectors: chosen.rels,
        itemTag: chosen.level.tagName.toLowerCase(),
      };
    },

    // Re-announce state after a navigation re-runs this script: the R/F block may still
    // be logically open on the Node side even though the DOM was replaced.
    restore(state) {
      if (state.handlers) suggest(shadow.querySelector('[data-pr="handlers-list"]'), state.handlers);
      if (state.rOpen) {
        rOpen = true;
        rBtn.setAttribute('aria-label', PREFIX + 'R:end');
        rBtn.title = TITLE_R.open;
        paint(rBtn, true);
      }
      if (state.fOpen) {
        // The item element is gone with the old document, so per-item scope detection
        // cannot continue across a navigation; Node is told and falls back to page scope.
        fBtn.setAttribute('aria-label', PREFIX + 'F:close');
        fBtn.title = TITLE_F.bodyDetached;
        paint(fBtn, true);
        fState = 'bodyDetached';
        say('"For each item" is still on.\nOn this new page, steps apply to the whole page, not to one item.\nPress For each item when you are done.', null);
      }
      // Position/orientation, like rOpen/fOpen above, are logically still set on
      // the Node side even though the DOM (and any drag in progress) was wiped by
      // the navigation - re-apply through the same applyPosition()/
      // applyFreePosition()/applyOrientation() a live drag or Settings click would
      // use, so this is never a second, divergent code path for "place the
      // toolbar." leftFrac/topFrac are fractions of whatever viewport size the
      // PREVIOUS page had; converting back through the new page's own
      // innerWidth/innerHeight is what makes a free-form position still land
      // somewhere sensible after navigating into a differently-sized viewport.
      if (state.position) {
        if (state.position.mode === 'free' && typeof state.position.leftFrac === 'number') {
          applyFreePosition(state.position.leftFrac * window.innerWidth, state.position.topFrac * window.innerHeight);
        } else if (state.position.corner) {
          applyPosition(state.position.corner);
        }
      }
      if (state.orientation) applyOrientation(state.orientation);
      updateOpenStrip();
      // fItem does not survive a navigation even when fOpen does (see above) - fields
      // stay hidden in bodyDetached the same as any other non-'body' state.
      updateFieldsVisibility();
    },

    // Diagnostic: the level stepper's current state, or null when it is not open. Read
    // by test/picker-level.test.js; tests still DRIVE the stepper through its real
    // buttons and keys, never through this.
    __debugLevelState() {
      if (!frozen) return null;
      return {
        labels: frozen.chain.map((el) => levelLabel(el)),
        idx: frozen.idx,
        current: levelLabel(frozen.chain[frozen.idx]),
        info: currentLevelInfo(),
      };
    },
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
}
