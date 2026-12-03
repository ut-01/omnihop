// ir.js
//
// Turns the raw recording into flow.json.
//
// Structure comes entirely from IN-BAND markers: pressing "Repeat pages" (R) or "For
// each item" (F) is itself a recorded
// action, so its position in the stream is exact by construction. A stack turns those
// markers into nested blocks, which is what makes `F` inside `R` - the shape every real
// paginated careers site has - work at all. The previous implementation walked a flat
// list and silently swallowed the inner block.
//
// Payloads (which container, which item, which steps were per-item) come out-of-band
// from the overlay. That is safe here because the overlay enforces at most one F in
// flight, so payload streams cannot interleave; and each per-step pairing is
// cross-checked against the action's own accessible name before being trusted.
const { MARKER_PREFIX, REPEAT_DEFAULT_TIMES } = require('./constants');
const {
  isOverlayAction, parseMarker, nameFilterValue, rankItemCandidates, rankFieldCandidates,
} = require('./generalize');

// Actions describing the recording session's own tab management rather than anything
// to replay. `navigate` IS kept - it is how a flow gets to its start page and how any
// mid-flow navigation is reproduced.
const SESSION_ACTIONS = new Set(['openPage', 'closePage']);

function splitOverlayEvents(events) {
  const blocks = [];
  let current = null;
  for (const event of events) {
    if (event.type !== 'F') continue;
    if (event.phase === 'scope') {
      current = { scope: event, bodyEvents: [] };
      blocks.push(current);
    } else if (event.phase === 'bodyEvent') {
      if (current) current.bodyEvents.push(event);
    } else if (event.phase === 'cancel') {
      current = null;
    }
  }
  return blocks;
}

// Field picks (Phase 3.2) resolve to one outcome in one instant - the picker swallows
// the click, computes a relative selector against the current item, and sends it
// out-of-band right then. There is no arm/close pairing to reconstruct (unlike F's
// scope/bodyEvent split above), so a plain in-order queue is enough: each `field:pick:*`
// marker seen in the action stream claims the next entry here.
function splitFieldEvents(events) {
  return events
    .filter((event) => event.type === 'field' && !event.armed && !event.cancelled)
    .map((event) => ({
      key: event.key || null, rel: event.rel || [], tag: event.tag || null, text: event.text || null,
      ...(event.inItem === false && { inItem: false, selectors: event.selectors || [] }),
    }));
}

// Assert picks (the "A" sigil) resolve to one outcome in one instant too, the same
// shape a field pick does - so the same plain in-order queue works: each
// `assert:pick` marker seen in the action stream claims the next entry here. Unlike a
// field, the check TYPE/value already travelled in full on this same payload (see
// overlay.js's currentCheckPayload) - the marker itself carries nothing beyond "a pick
// happened here".
function splitAssertEvents(events) {
  return events
    .filter((event) => event.type === 'assert')
    .map((event) => ({
      checkType: event.checkType,
      op: event.op,
      count: event.count,
      value: event.value,
      attribute: event.attribute,
      selectors: event.selectors || [],
      tag: event.tag || null,
      text: event.text || null,
    }));
}

// Pairs each pick marker with what was picked. The overlay announces every pick with an
// id when the button is pressed (`armed`), and the result or cancellation carries the
// same id: the n-th marker is the n-th announcement, so a pick that was given up on, or
// whose cancel message was lost in a navigation, can never take a later pick's result.
// Recordings made before ids existed have no announcements and pair in plain order.
function pickQueue(events, type) {
  const own = events.filter((event) => event.type === type);
  const arms = own.filter((event) => event.armed);
  const byId = arms.length > 0;
  const inOrder = own.filter((event) => !event.cancelled);
  let n = 0;
  return {
    byId,
    next() {
      if (!byId) return { payload: inOrder[n++] };
      const arm = arms[n++];
      const results = arm ? own.filter((event) => !event.armed && event.id === arm.id) : [];
      return {
        payload: results.find((event) => !event.cancelled),
        cancelled: results.some((event) => event.cancelled),
      };
    },
  };
}

const isBlockStep = (step) => step.kind === 'repeat' || step.kind === 'foreach';
// Steps that only pace a replay: they never turn a page.
const isPacing = (step) => step.kind === 'wait' || step.kind === 'scroll';

// The action step a wait belongs to: the one recorded just before the press. Field and
// check steps are looked past (they are not actions). An empty block defers to the block
// around it - `crossedBlock` says the wait therefore runs once, before the loop. A block
// that has already CLOSED is a dead end: attaching inside it would silently turn "wait
// after the loop" into "wait on every iteration".
function findWaitTarget(stack) {
  for (let depth = stack.length - 1; depth >= 0; depth -= 1) {
    const { body } = stack[depth];
    for (let i = body.length - 1; i >= 0; i -= 1) {
      if (isBlockStep(body[i])) return { step: null, afterBlock: true };
      if (body[i].kind === 'action' || isPacing(body[i])) return { step: body[i], crossedBlock: depth < stack.length - 1 };
    }
  }
  return { step: null, afterBlock: false };
}

function attachWait(stack, { payload, cancelled }, warnings) {
  const warn = (type, message) => warnings.push({ type, message });
  if (!payload) {
    if (!cancelled) warn('wait-without-pick', '"Wait" was pressed but no element was picked; skipped');
    return;
  }
  const selector = (payload.selectors || [])[0];
  if (!selector) {
    warn('wait-unaddressable', 'the element picked for "Wait" cannot be found reliably; skipped');
    return;
  }
  const target = findWaitTarget(stack);
  if (!target.step) {
    if (target.afterBlock) {
      warn('wait-after-block', `"Wait" for ${selector} was pressed right after a block was closed; skipped. Press "Wait" before closing the block, or after a later step.`);
    } else {
      warn('wait-without-step', `"Wait" for ${selector} has no earlier step to follow; skipped. Click or type something first, then press "Wait".`);
    }
    return;
  }
  if (target.crossedBlock) {
    warn('wait-moved-before-block', `"Wait" for ${selector} was pressed before any step in the block, so it is attached to the step before the block and runs only once`);
  }
  if (payload.inItem) {
    warn('wait-inside-item', `"Wait" for ${selector} points at an element inside one item, but replay looks for it on the whole page; check this step`);
  }
  if (target.step.waitFor) {
    warn('wait-replaced', `a second "Wait" on the same step replaced ${target.step.waitFor.selector} with ${selector}`);
  }
  target.step.waitFor = {
    selector,
    state: payload.state === 'hidden' ? 'hidden' : 'visible',
    timeoutMs: payload.timeoutMs,
  };
}

// overlay.js's currentCheckPayload() -> flow.json's `check` shape (src/interpret.js's
// runAssert). A `url` check carries no selectors at all (there is nothing to pick -
// see overlay.js's assertCaptureBtn), so buildAssertStep below only attaches
// `selectors` for every other check type.
function buildAssertCheck(payload) {
  if (payload.checkType === 'field') {
    return {
      type: 'field', field: payload.field, op: payload.op, ...(payload.value !== undefined && { value: payload.value }),
    };
  }
  if (payload.checkType === 'count') return { type: 'count', op: payload.op, count: payload.count };
  if (payload.checkType === 'url') return { type: 'url', op: payload.op, value: payload.value };
  if (payload.checkType === 'attribute') return { type: 'attribute', attribute: payload.attribute, value: payload.value };
  return { type: payload.checkType, value: payload.value };
}

const norm = (s) => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();

// Does this overlay-observed event plausibly describe the same interaction as this
// recorded action? Compared on the accessible name / typed text, which both sides see.
function looksLikeSameTarget(event, action) {
  const eventText = norm(event.text);
  const actionText = norm(nameFilterValue(action.selector) || action.text || '');
  if (!eventText || !actionText) return true; // nothing to disagree about
  return eventText.includes(actionText) || actionText.includes(eventText);
}

// Order-based pairing WITH a consistency gate, plus a small lookahead so one missed or
// extra observation self-heals instead of misaligning everything after it. This is the
// part the old blind FIFO got wrong: it would happily hand an unrelated action the
// scope info belonging to a different one.
function takeBodyEvent(queue, action, warnings) {
  for (let offset = 0; offset < Math.min(3, queue.length); offset += 1) {
    if (looksLikeSameTarget(queue[offset], action)) {
      const skipped = queue.splice(0, offset);
      if (skipped.length) {
        warnings.push({
          type: 'scope-realigned',
          message: `skipped ${skipped.length} extra click(s) noticed on the page before "${nameFilterValue(action.selector) || action.name}"`,
        });
      }
      return queue.shift();
    }
  }
  if (queue.length) {
    warnings.push({
      type: 'scope-uncertain',
      message: `could not tell whether "${nameFilterValue(action.selector) || action.name}" happened inside the item; it is treated as a step on the whole page`,
    });
  }
  return null;
}

function actionSelectors(action) {
  const out = [];
  const push = (s) => { if (s && !out.includes(s)) out.push(s); };
  push(action.selector);
  for (const fallback of action.__fallbacks || []) push(fallback);
  return out;
}

function buildActionStep(action) {
  return {
    kind: 'action',
    scope: 'page',
    selectors: actionSelectors(action),
    action: cleanAction(action),
    ...(action.__dialogs && { dialogs: action.__dialogs }),
    ...(action.__download && { download: true }),
  };
}

// Keep only what replay needs, plus the aria snapshot for failure reports. Dropping
// `ariaSnapshot` from the action itself (it is ~1KB per action) keeps flow.json
// readable; it is preserved once per step instead.
function cleanAction(action) {
  const out = { name: action.name };
  for (const key of ['url', 'text', 'key', 'clickCount', 'button', 'options', 'modifiers']) {
    if (action[key] !== undefined) out[key] = action[key];
  }
  if (action.__password) out.password = true;
  return out;
}

// Marks the steps of a foreach body that ran on a job's DETAIL page rather than on the
// list, using the URL each action was recorded at.
//
// This is what makes "open the detail in a new tab" possible. Clicking a job in the same
// tab destroys the list - the item locators, the container, and any "load more" progress
// go with it, which is exactly how a run ended up reporting "item list no longer
// resolves". If instead the detail is opened in its own tab, the list page is never
// touched at all and the loop can just keep going.
//
// The click that leads off the detail page is tagged `opensDetail`, and the step that
// navigates back to the list is tagged `returnsToList` - in new-tab mode there is nothing
// to go back from, so that step becomes "close the tab" instead of a click.
// Drops what only markDetailSteps reads.
function forgetOrigin(step) {
  delete step.__url;
  delete step.__tab;
}

function markDetailSteps(block, listUrl, urlAfterBlock, warnings) {
  const body = block.body;
  const firstDetail = body.findIndex((s) => s.__url && listUrl && s.__url !== listUrl);
  if (firstDetail <= 0) {
    for (const step of body) forgetOrigin(step);
    return;
  }

  // The click that left the list: the last action before the first step on the other page
  // (a wait or a value in between is not what opened it).
  let openerAt = firstDetail - 1;
  while (openerAt >= 0 && body[openerAt].kind !== 'action') openerAt -= 1;
  if (openerAt < 0) {
    for (const step of body) forgetOrigin(step);
    return;
  }
  const opener = body[openerAt];
  opener.opensDetail = true;

  let lastDetail = -1;
  for (let i = firstDetail; i < body.length; i += 1) {
    if (body[i].__url === listUrl) break;
    // Pacing steps, function calls and checks on a saved value have no page of their own.
    const ownPage = body[i].kind !== 'wait' && body[i].kind !== 'call'
      && !(body[i].kind === 'assert' && body[i].check?.type === 'field');
    if (ownPage) {
      body[i].scope = 'detail';
      delete body[i].relativeSelectors;
    }
    // What leaves the page is an action.
    if (body[i].kind === 'action') lastDetail = i;
  }

  // If the recording came back to the list, the last detail step is what did it - unless
  // the item had its own tab, which was closed or left rather than clicked away from: that
  // step is real work, and replay closes the tab after each item anyway.
  if (urlAfterBlock === listUrl) {
    if (lastDetail >= 0 && body[lastDetail].__tab === opener.__tab) body[lastDetail].returnsToList = true;
  } else {
    warnings.push({
      type: 'foreach-does-not-return',
      message: 'the steps for one item open another page and never come back to the list; replay will open each item\'s page in its own tab',
    });
  }

  for (const step of body) forgetOrigin(step);
}

function finalizeForeach(block, warnings) {
  // The most robust item selector available comes from Playwright's own generator: if
  // the first per-item step targets the item itself, its recorded selector with the
  // accessible-name filter stripped matches every sibling. The structural selectors the
  // overlay verified by counting are the fallbacks behind it.
  let recordedItemSelector = null;
  const first = block.body.find((s) => s.kind === 'action' && s.scope === 'item');
  if (first && (first.relativeSelectors || []).includes('') && first.__absoluteSelector) {
    recordedItemSelector = first.__absoluteSelector;
  }

  const itemSelectors = rankItemCandidates({ recordedItemSelector, structural: block.__structuralItems });
  for (const step of block.body) delete step.__absoluteSelector;

  // A foreach that only reads fields (no per-item click/fill) is a legitimate shape -
  // a pure "scrape this listing" flow with nothing to act on - so an `extract` step
  // counts as "does something per item" here alongside an item-scoped action.
  if (!block.body.some((s) => s.scope === 'item' || s.kind === 'extract')) {
    // With more than one item, a foreach whose body never touches the item would do the
    // same thing N times. Almost always a scope-detection failure rather than intent.
    warnings.push({
      type: 'foreach-without-item-steps',
      message: 'a "For each item" block has no steps that use the item, so every round would do the same thing. Record this block again.',
    });
  }

  return {
    kind: 'foreach',
    parentSelectors: block.__parents,
    itemSelectors,
    expectedCount: block.__expectedCount,
    ...(block.__minCount && { minCount: block.__minCount }),
    body: block.body,
  };
}

function finalizeRepeat(block) {
  const direct = block.body;

  // The action that advances the loop is the LAST step in the body, and it must be a
  // CLICK - pagination is always a click. Naming it lets replay exit cleanly the moment
  // there is nothing left to advance to, instead of burning the remaining iterations.
  //
  // Both constraints matter. A smoke test on a real careers page whose repeat block ended
  // in a `fill` had that textbox nominated as the advance control, which would have made
  // replay silently SKIP a genuine step the moment the field was disabled. Anything other
  // than a trailing click simply gets no early exit, and `times` remains the bound.
  const last = direct.findLast((s) => !isPacing(s));
  const advance = last && last.kind === 'action' && last.scope === 'page' && last.action?.name === 'click'
    ? last
    : null;
  const inner = direct.find((s) => s.kind === 'foreach');

  const out = { kind: 'repeat', times: REPEAT_DEFAULT_TIMES, body: direct };
  if (advance) out.untilGone = advance.selectors[0];
  // The list content must actually change before the next iteration, or an SPA that
  // swaps its list in place would be re-scraped as if it were a new page.
  if (inner) out.settle = { selector: inner.parentSelectors[0] };
  return out;
}

// Closes a "For each item" block into the block around it. One finished with nothing in
// it was started by mistake (or on the wrong list) and is left out. Recordings without
// pick ids keep it, so they fold as they always did.
function closeForeach(open, parent, warnings) {
  if (open.__byId && !open.body.length) {
    warnings.push({ type: 'foreach-discarded', message: 'a "For each item" block was finished without any steps, so it was left out' });
    return;
  }
  parent.body.push(finalizeForeach(open, warnings));
}

function buildFlow({ siteId, startUrl, actionLog, overlayEvents }) {
  const warnings = [];
  const scopeBlocks = splitOverlayEvents(overlayEvents);
  let nextScopeBlock = 0;
  const itemArms = overlayEvents.filter((event) => event.type === 'F' && event.phase === 'armed');
  let nextItemArm = 0;
  const fieldPicks = pickQueue(overlayEvents, 'field');
  const assertPicks = pickQueue(overlayEvents, 'assert');
  const waitPicks = pickQueue(overlayEvents, 'wait');
  const scrollPicks = pickQueue(overlayEvents, 'scroll');
  const callPicks = pickQueue(overlayEvents, 'call');
  // "At least N items", pressed before the list it is about.
  let nextMinCount;

  const rootSteps = [];
  const stack = [{ kind: 'root', body: rootSteps }];
  const top = () => stack[stack.length - 1];
  // Where a step was recorded, for markDetailSteps: inside a foreach, every step says which page.
  const placed = (step, entry) => (top().kind === 'foreach' ? Object.assign(step, { __url: entry.url, __tab: entry.tab }) : step);
  let detectedStartUrl = startUrl || null;
  let sawNavigation = false;
  // Replay stays on one page: a click that led to a new tab opens that address in place,
  // and going back to the earlier tab becomes going back a page.
  let currentTab = null;
  const earlierTabs = [];
  const seenTabs = new Set();
  const lastGesture = new Map();

  for (const entry of actionLog) {
    const action = entry.action;
    if (!action) continue;

    if (isOverlayAction(action, MARKER_PREFIX)) {
      // Only a click presses a toolbar button. A key press, fill or check on a toolbar
      // control carries the same name but means nothing.
      if (action.name !== 'click') continue;
      const marker = parseMarker(action, MARKER_PREFIX);
      if (!marker) continue;

      if (marker.kind === 'R') {
        if (marker.phase === 'start') {
          stack.push({ kind: 'repeat', body: [] });
        } else if (marker.phase === 'end') {
          const open = top();
          if (open.kind !== 'repeat') {
            warnings.push({ type: 'unbalanced-marker', message: '"Repeat pages" was turned off without being on; ignored' });
          } else {
            stack.pop();
            top().body.push(finalizeRepeat(open));
          }
        }
        continue;
      }

      if (marker.kind === 'F') {
        if (marker.phase === 'arm') {
          let scopeBlock;
          if (itemArms.length) {
            const arm = itemArms[nextItemArm++];
            scopeBlock = arm && scopeBlocks.find((b) => b.scope.id === arm.id);
            // Cancelled before an item was picked: no block was ever opened.
            if (!scopeBlock && arm && overlayEvents.some((e) => e.type === 'F' && e.phase === 'cancel' && e.id === arm.id)) continue;
          } else {
            scopeBlock = scopeBlocks[nextScopeBlock];
            nextScopeBlock += 1;
          }
          if (!scopeBlock) {
            warnings.push({ type: 'f-without-scope', message: '"For each item" was pressed but no list and item were picked; those steps are not repeated' });
            continue;
          }
          stack.push({
            kind: 'foreach',
            body: [],
            __parents: scopeBlock.scope.parents,
            __structuralItems: scopeBlock.scope.items,
            __expectedCount: scopeBlock.scope.count,
            __bodyEvents: scopeBlock.bodyEvents.slice(),
            // Where the list lives, so a step recorded elsewhere is recognisable as a
            // detail-page step.
            __listUrl: entry.url,
            __byId: itemArms.length > 0,
            __minCount: nextMinCount,
          });
          nextMinCount = undefined;
        } else if (marker.phase === 'close') {
          const open = top();
          if (open.kind !== 'foreach') {
            warnings.push({ type: 'unbalanced-marker', message: '"For each item" was finished without being started; ignored' });
          } else {
            stack.pop();
            // `entry.url` here is where the browser was when F was pressed to close -
            // i.e. whether the recording had made it back to the list.
            markDetailSteps(open, open.__listUrl, entry.url, warnings);
            closeForeach(open, top(), warnings);
          }
        }
        continue;
      }

      if (marker.kind === 'field' && marker.phase === 'pick') {
        const open = top();
        const outside = open.kind !== 'foreach';
        const pick = fieldPicks.next();
        if (pick.cancelled && !pick.payload) continue;
        const { payload } = pick;
        // A value of the page itself (a detail page, a single page, a header): read from
        // the page, not relative to an item. Inside "For each item" it is added to every
        // row; outside it makes one row of its own.
        if (payload?.inItem === false) {
          if (!(payload.selectors || []).length) {
            warnings.push({ type: 'field-unaddressable', message: `field "${marker.label}" cannot be found reliably; skipped` });
            continue;
          }
          const step = { kind: 'extract', key: payload.key || marker.label, scope: 'page', selectors: payload.selectors };
          // So markDetailSteps can tell a value on the item's own page from one on the list.
          if (!outside) Object.assign(step, { __url: entry.url, __tab: entry.tab });
          open.body.push(step);
          continue;
        }
        // A value inside an item has nothing to be relative to outside a foreach body: a
        // hand-edited action log or a race during recording could get here.
        if (outside) {
          warnings.push({
            type: 'field-outside-foreach',
            message: `field "${marker.label}" was picked while "For each item" was off; ignored`,
          });
          continue;
        }
        if (!payload) {
          warnings.push({
            type: 'field-without-pick',
            message: `"+ Field" was used for "${marker.label}" but no element was picked; skipped`,
          });
          continue;
        }
        if (!(payload.rel || []).length) {
          warnings.push({
            type: 'field-unaddressable',
            message: `field "${marker.label}" cannot be found reliably; skipped`,
          });
          continue;
        }
        // Prefer the out-of-band payload's own `key` over the marker's label parsed
        // from the recorded click's accessible name: for a custom "+ Field" label, that
        // accessible name is set dynamically (via the confirm button's aria-label, right
        // before it's clicked - see overlay.js), and Chromium's accessibility tree does
        // not always reflect that update by the time Playwright's recorder reads it back
        // out, even when the DOM attribute itself is already correct. `payload.key`
        // carries the same label through a direct JS->Node binding call instead
        // (exposeBinding, not the accessibility tree), so it is never subject to that
        // staleness. `marker.label` is kept as a fallback for a hand-built action log
        // whose field payload predates this field, i.e. has no `key` of its own.
        open.body.push({
          kind: 'extract',
          key: payload.key || marker.label,
          relativeSelectors: rankFieldCandidates(payload.rel, payload.matches, payload.items),
        });
        continue;
      }

      if (marker.kind === 'assert' && marker.phase === 'pick') {
        const { payload, cancelled } = assertPicks.next();
        if (!payload) {
          if (!cancelled) {
            warnings.push({ type: 'assert-without-pick', message: '"Check" was started but nothing was picked; skipped' });
          }
          continue;
        }
        // A `url` check has nothing to pick (see splitAssertEvents/buildAssertCheck) -
        // every other check type needs at least one selector candidate to be useful.
        const needsElement = payload.checkType !== 'url' && payload.checkType !== 'field';
        if (needsElement && !(payload.selectors || []).length) {
          warnings.push({
            type: 'assert-unaddressable',
            message: 'the element picked for "Check" cannot be found reliably; skipped',
          });
          continue;
        }
        const list = stack.findLast((block) => block.kind === 'foreach');
        if (payload.checkType === 'field' && !list) {
          warnings.push({ type: 'check-outside-foreach', message: 'a check on a saved field was added while "For each item" was off; skipped' });
          continue;
        }
        const step = { kind: 'assert', scope: 'page', check: buildAssertCheck(payload) };
        if (payload.checkType === 'field') {
          step.scope = 'item';
        } else if (list && payload.rel?.length) {
          // Picked inside the item: checked on every item.
          step.scope = 'item';
          // A count is of one selector.
          step.relativeSelectors = payload.checkType === 'count' ? payload.rel.slice(0, 1) : payload.rel;
        } else if (needsElement) step.selectors = payload.selectors;
        if (payload.onFail === 'warn' || (payload.onFail === 'skip' && list)) step.onFail = payload.onFail;
        if (payload.call) step.call = payload.call;
        top().body.push(placed(step, entry));
        continue;
      }

      if (marker.kind === 'wait' && marker.phase === 'pick') {
        const pick = waitPicks.next();
        const { payload } = pick;
        if (payload?.state === 'pause') {
          top().body.push(placed({ kind: 'wait', ms: payload.ms }, entry));
        } else if (payload?.state === 'count') {
          // Inside "For each item" it is about that list, otherwise about the next one.
          const list = stack.findLast((block) => block.kind === 'foreach');
          if (list) list.__minCount = payload.count;
          else nextMinCount = payload.count;
        } else attachWait(stack, pick, warnings);
        continue;
      }

      if (marker.kind === 'call' && marker.phase === 'pick') {
        const { payload } = callPicks.next();
        if (payload?.handler) {
          const inItem = stack.some((block) => block.kind === 'foreach');
          top().body.push(placed({ kind: 'call', scope: inItem ? 'item' : 'page', handler: payload.handler }, entry));
        }
        continue;
      }

      if (marker.kind === 'scroll' && marker.phase === 'pick') {
        const { payload, cancelled } = scrollPicks.next();
        if (!payload) {
          if (!cancelled) warnings.push({ type: 'scroll-without-pick', message: '"Scroll" was started but no element was picked; skipped' });
          continue;
        }
        const step = { kind: 'scroll', to: payload.to };
        if (payload.to === 'element') step.selectors = payload.selectors;
        top().body.push(placed(step, entry));
        continue;
      }

      if (marker.kind === 'ui') {
        // Settings panel markers (Phase 3.4) are UI configuration noise, not replayable steps.
        // Silently dropped: position, orientation, settings clicks all fall here.
        continue;
      }

      // `pick` and anything else recorded against the overlay: noise, dropped.
      continue;
    }

    if (SESSION_ACTIONS.has(action.name)) continue;

    // Inside "For each item" an item's own tab is handled by `opensDetail` instead.
    const inForeach = stack.some((block) => block.kind === 'foreach');
    if (entry.tab !== undefined && entry.tab !== currentTab) {
      const returningTo = earlierTabs.findIndex((tab) => tab === entry.tab);
      if (currentTab === null || inForeach || (seenTabs.has(entry.tab) && returningTo < 0)) {
        // Nothing to translate.
      } else if (returningTo >= 0) {
        for (const _ of earlierTabs.splice(returningTo)) {
          top().body.push({ kind: 'action', scope: 'page', selectors: [], action: { name: 'goBack' } });
        }
      } else if (action.name !== 'navigate' && lastGesture.has(currentTab)) {
        lastGesture.get(currentTab).opensTab = true;
        earlierTabs.push(currentTab);
      } else {
        warnings.push({
          type: 'tab-unsupported',
          message: 'steps were recorded in a tab that no click opened; replay will run them on the first page',
        });
      }
      currentTab = entry.tab;
      seenTabs.add(entry.tab);
    }

    if (action.name === 'navigate') {
      // The first one is the recorder reaching the start page, under the URL a redirect
      // ended on. A `startUrl` that was given wins: replay goes there and is redirected,
      // or not, according to who it is logged in as by then.
      const first = !sawNavigation;
      sawNavigation = true;
      if (!detectedStartUrl || (first && startUrl && !rootSteps.length)) {
        detectedStartUrl ||= action.url;
        continue;
      }
      top().body.push({ kind: 'action', scope: 'page', selectors: [], action: cleanAction(action) });
      continue;
    }

    const step = buildActionStep(action);
    const open = top();

    if (open.kind === 'foreach') {
      const event = takeBodyEvent(open.__bodyEvents, action, warnings);
      if (event && event.inItem && (event.rel || []).length) {
        step.scope = 'item';
        step.relativeSelectors = event.rel;
        // Held for finalizeForeach, then removed - the generalized form of this is what
        // becomes the item selector when the step targets the item itself.
        step.__absoluteSelector = action.selector;
        delete step.selectors;
      }
    }

    // Deliberately NOT copying action.ariaSnapshot here. flow.json is meant to be read
    // and hand-edited; a ~1KB aria dump per step buries the two lines that matter (and
    // it also contains our own overlay buttons). The full snapshots are preserved in
    // last-recording.actions.json for forensics.
    if (open.kind === 'foreach') Object.assign(step, { __url: entry.url, __tab: entry.tab }); // for markDetailSteps
    open.body.push(step);
    if (action.name === 'click' || action.name === 'press') lastGesture.set(entry.tab, step);
  }

  if (nextMinCount) {
    warnings.push({ type: 'wait-without-list', message: '"At least N items" was chosen but no list followed, so it was left out' });
  }

  // Where a "Wait" pressed at this point would go - record.js asks mid-recording, so the
  // toolbar can refuse one that would be thrown away.
  const waitTarget = findWaitTarget(stack);

  // Anything still open when recording ended: close it so the flow is still usable,
  // and say so rather than dropping the steps.
  while (stack.length > 1) {
    const open = stack.pop();
    warnings.push({
      type: 'unclosed-block',
      message: `"${open.kind === 'repeat' ? 'Repeat pages' : 'For each item'}" was still on when the browser was closed; it was ended at the last step`,
    });
    if (open.kind === 'repeat') top().body.push(finalizeRepeat(open));
    else closeForeach(open, top(), warnings);
  }

  return {
    flow: {
      siteId,
      startUrl: detectedStartUrl,
      recordedAt: new Date().toISOString(),
      verified: false,
      steps: rootSteps,
    },
    warnings,
    waitTarget,
  };
}

module.exports = { buildFlow, splitOverlayEvents, splitFieldEvents, looksLikeSameTarget };
