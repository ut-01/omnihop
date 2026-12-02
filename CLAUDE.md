# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Record a browser flow once in a real Chromium window, mark its loops with on-page
buttons, and get a `flow.json` that replays unattended (e.g. from cron) with no LLM in the
loop. Built for paginated listing pages: repeat over pages, foreach over the cards on each
page, optionally open each card's detail.

Plain CommonJS Node, zero dev tooling. The only dependency is `playwright`.

## Commands

```
npm install                                    # no node_modules checked in; also needs `npx playwright install chromium`
omnihop record --id=<id> --url="<url>"     # headed; writes sites/<id>/, then self-verifies
omnihop verify --id=<id>                   # replay headed + per-step report; does NOT touch fingerprint.json
omnihop play   --id=<id>                   # headless; what a schedule runs; updates the drift fingerprint
omnihop emit   --id=<id>                   # regenerate the read-only flow.js view
omnihop list                               # recorded sites, tags, last-run status; --porcelain for the old plain format
omnihop validate --id=<id>                 # static flow.json shape check - no browser, no network
omnihop tag --id=<id> --add=<name>         # add/remove a name from flow.json's tags array (--remove=<name> too)
omnihop init [--force]                     # scaffold omnihop.config.json (+ a commented .jsonc reference)
omnihop config --id=<id>                   # print the fully-resolved config for <id>, with which layers set what

# not installed (npm link / global install) yet? record/verify/play/emit/list/run have
# npm script aliases too (package.json's "scripts"); init/config/tag/validate don't, so
# without the bin installed those four are `node src/cli.js <command> ...` instead:
npm run record -- --id=<id> --url="<url>"
node src/cli.js init [--force]
```

Flags (all commands): `--headless[=true|false]` (default: false for record/verify, true for
play), `--times <n>` overrides *every* `repeat` block's iteration count — the fast way to
smoke-test a flow without editing `flow.json`. `--times` also seeds `config.repeat.defaultTimes`
(so a block with no `times` of its own agrees with the flag too), which means a value above
`config.repeat.maxTimes` (default 50) is rejected at config-load time with a "raise
repeat.maxTimes" error, before the run even starts — raise the cap via `omnihop.config.json`
or `--times` stays capped at 50 regardless of what's passed.

There **is** a test suite now (`npm test`, `node --test`; no linter, no build).
`recordSite()`'s `drive` parameter is the seam that made it possible — it replaces "wait
for a human to close the browser" with a callback, so a recording session can be driven
headlessly against a local fixture. Verification of a real site is still done by running
`verify` against it; the test suite covers the pipeline's own logic.

Exit codes matter — they are the scheduled-job contract. `play` exits non-zero with a
distinct code per cause (`src/constants.js#EXIT_CODE`, checked in this priority order):
`16` security policy refusal (any `PolicyError`, from any command; ends the run, publishes
no rows),
`10` drift `BROKEN`, `11` any `SELECTOR_UNRESOLVED`, `14` any `ASSERT_FAILED` (an `assert`
step's check failed — the page rendered fine but its state/data didn't match), `17` a
`call` step's handler failed, timed out or went over the call limit, `15` data
suspect, `13` any other step error (`page-turn-failed`, `WAIT_TIMEOUT`, ...) or an aborted
run, `12` zero actions ran. A step failing outside every loop is reported the same way:
`runFlow` records it and only rejects for a malformed flow or an empty list. `verify` stays plain 0/1 — it never touches the
fingerprint and is meant for a human reading the per-step report, not an automated branch.

## Architecture

The pipeline is `record.js → ir.js → flow.json → interpret.js`, with `flow.json` as the
single authoritative artifact. `flow.js` is a **debug view only** — never parsed, never
executed, regenerated on every record.

### Recording: three channels, deliberately separated

`src/record.js` drives Playwright's recorder itself via the undocumented
`context._enableRecorder(params, eventSink)` with **`recorderMode: 'api'`**. That mode is
load-bearing: without it Playwright builds the Inspector UI and never emits the
`actionAdded` events this whole system consumes. `npx playwright codegen` cannot be used
because it can neither inject the overlay nor run in api mode.

1. **Action stream** (`actionAdded`/`actionUpdated`) — every gesture in true order, with
   the selector produced by Playwright's own generator (`internal:role=link[name="…"i]`).
   Nothing here parses generated JavaScript, and nothing generates CSS paths from scratch;
   that is why one flow works across two different sites with the same shape.
2. **R/F marker presses, in-band** — the overlay buttons live *in the page*, so pressing
   one is itself a recorded action. Its meaning is carried in the button's `aria-label`
   (`playright:R:start`, `playright:F:arm`, …), which Playwright turns into the accessible
   name inside the recorded selector. Stream position is therefore exact by construction —
   no cross-channel correlation, no timing assumptions. **Only a `click` action is a
   marker**; any other action on a toolbar control is dropped. Window-capture listeners
   keep the overlay's noise out of the recording: clicks on non-marker chrome (panel text,
   padding) and the second click of a double-click are swallowed, and key events on chrome
   are stopped *without* `preventDefault`, so keyboard activation records one click and no
   `press`. Both read the real target via `composedPath()`.
3. **Pick payloads, out-of-band** via `exposeBinding('__pwEvent')` — which container, which
   item, per-step "was this inside the current item" observations, and field / assert /
   wait picks. Every F, field, Check and Wait press is announced with an id (`armed`) and
   answered by one result or cancellation carrying it; `ir.js#pickQueue` matches the n-th
   marker to the n-th announcement, so an abandoned pick (even one whose cancel was lost)
   never takes a later result. Recordings without ids pair in plain order, unchanged.
   `abandonPick()` is the one way a pick is given up (Escape, closing its panel, another
   tool); Check and Wait refuse rather than replace an F pick. While F is picking its
   marker is `playright:ui:F:cancel`. Safe only because
   the overlay enforces at most one `F` in flight, and because `ir.js` cross-checks each
   pairing against the action's own accessible name (`looksLikeSameTarget`, plus a
   3-deep lookahead so one missed observation self-heals).

Toolbar captions are plain language and differ from the internal names used in markers,
code and `flow.json`: "Repeat pages" = `R`, "For each item" = `F`, "Check" = `assert`,
"Wait" = `waitFor`. Rewording captions, tooltips or toasts is safe; the `playright:`
aria-labels are not (old recordings depend on them). Settings is a single gear icon.

The in-page half lives under `src/ui/`: `overlay.html` (markup, `data-pr-*` hooks, no inline
styles), `overlay.css` (all styling, mounted as a real stylesheet), `overlay.js` (chrome, the
click-swallowing picker, R/F wiring), and `selectors.js` (the pure selector-construction
functions, `cssPath`…`chooseItem`, with no dependency on overlay chrome). `src/ui-bundle.js`
is the Node-side seam: it reads those files and concatenates them — the two JS files, a baked
`const __CFG__ = <JSON>` line (config can no longer arrive as a function argument once the
script is passed as raw text), then the HTML/CSS as string literals, then a bootstrap call —
into one `content` string, cached after the first read. `record.js` hands that string to
`context.addInitScript({ content })`. Because it ends up as raw text evaluated in the page,
every file under `src/ui/` must stay **entirely self-contained** — no `require`, no closing
over Node scope. It runs in the main world (so it can call `window.__pwEvent` directly) and
re-runs on every navigation, which is why Node re-announces open-block state via
`window.__playright.restore()`.

`overlay.js` mounts into an **open shadow root** (host `div#playright-overlay` in the light
DOM, so `document.getElementById('playright-overlay')` still finds — and removing it still
tears down — the whole thing). This was proven safe for the marker mechanism by the Phase 2.0
spike (`test/shadow-marker.test.js`): Playwright's role locator pierces an open shadow root
and the recorder still keys the generated selector off the button's accessible name, so
`overlay.css` can be a real stylesheet with none of the recorded page's CSS bleeding in (and
none of the overlay's leaking out). The picker layer is the one exception — it stays in the
light DOM, appended to `document.documentElement`, because it must sit above the recorded
page at the browser's hit-testing level regardless of which shadow tree that page's content
lives in.

The picker is a transparent full-viewport layer, not a document listener: the click must
never reach the site, or picking a card navigates you away mid-recording.

Hit-testing only returns the innermost element, so anything its children tile completely
(a `<tr>` under its `<td>`s, a gapless `<ul>`) cannot be clicked. The picker's **level
stepper** covers that: a click commits as before *unless* the clicked element's parent
cannot be hit directly (`isHitReachable`, and only when that parent matters for the stage
— `hiddenMatters`), the stage's validation doubts the pick (`needsHelp`), or it was a
Shift-click. Then the click freezes and a panel walks `levelChain(raw, stage.top(raw))`
with a live validation line. Each pick stage (container / item / field) is a policy object
passed to `openPicker(instruction, stage)`. Invariants:
- A single-click commit calls the stage's commit with the **raw** element, exactly as
  before; only the stepper can hand over another level. An item level other than
  `chooseItem`'s own choice is committed with `chooseItem(el, parent, { pinned: true })`.
- The toolbar, its panels, the settings panel and the toast must not hide each other:
  strip and panels float in `.pr-extras` beside the button row (so nothing moves the
  row; they scroll when short of room), the settings panel opens beside the row, toasts
  go to the opposite side, and the level panel is drawn above everything. Each light-DOM
  layer is a host with its own shadow root and `:host` `!important` rules, so page CSS
  cannot restyle it. Playwright's recorder UI (`x-pw-glass`) is hidden with a constructed
  stylesheet, because `hideToolbar` is dropped by the protocol. A page's modal `<dialog>`
  makes the toolbar inert (documented limitation).
- Stepper buttons are `playright:ui:level:*` markers (dropped by `ir.js`'s `ui` no-op) and
  the panel carries `data-playright-chrome` so `observe()` ignores it.
- Stepper keys are stopped on a **window** capture listener: Playwright's recorder listens
  on `document` capture, later on the path, so it never records a `press`.
  `test/picker-level.test.js` has a control proving the key *is* recorded otherwise.
- The highlight is a positioned box, not an outline on the site's element — outlines and
  backgrounds on a `<tr>` are invisible under its cells.
- The item stage's `describe()` already shows a one-line live count/mismatch summary at
  every level. A stage may additionally define `previewDetails(el, ctx)` (currently only
  the item stage does) returning the full ranked-candidate breakdown; when present, the
  stepper panel shows a "Preview" button (`playright:ui:level:preview`, also a `ui` no-op)
  that expands it inline — the same data `pickPreview` returns, computed live instead of
  via `querySelector`'d strings, so checking a pick no longer requires opening devtools.

`chooseItem()` in `selectors.js` is the hardest logic in the repo. Picking the repeating unit
is *not* "outermost child of the container" nor "innermost repeating level" — it walks
ancestors of the clicked element and prefers the **outermost** level whose match count
equals how often the clicked thing itself occurs in the container. When nothing lines up it
still picks something and flags the mismatch in red in the overlay, because a wrong count is
knowable at pick time. `window.__playright.pickPreview(containerSel, targetSel)` replays
this logic against a saved page snapshot for offline debugging.

### IR: `src/ir.js`

Folds the action stream + markers through a **stack** of open blocks, which is what makes
`F` inside `R` (the real-world shape) work. Detail-page steps are detected purely from the
URL each action was recorded at — no extra channel — and tagged `opensDetail` /
`returnsToList` / `scope: 'detail'`. Unbalanced or unclosed markers are closed with a
warning rather than dropping steps. A `foreach` finished with an empty body is left out
(`foreach-discarded`) in recordings that carry pick ids.

`finalizeRepeat` nominates the loop's early-exit control (`untilGone`) only when the last
body step is a page-scoped **click** — anything else (e.g. a trailing `fill`) would make
replay skip a genuine step once that element went disabled.

`ir.js` deliberately drops `action.ariaSnapshot` from steps (≈1KB each) to keep `flow.json`
hand-editable; the full snapshots survive in `last-recording.actions.json`.

### Browser launch: `src/browser.js` + `src/profile.js`

`openBrowser()` is the only place a browser is launched (record, verify, play, `index.js`,
`runFlow`'s own launch), so `browser.*` (`executablePath` for Brave, `channel`, `args`,
`userAgent`, `viewport`, `locale`, `timezoneId`, `proxy`) and `profile.*` mean the same
everywhere. Record and replay share the persistent profile `~/.omnihop/profiles/<id>`,
keyed by the id the caller states, never by `flow.siteId` (a shared flow must not pick
whose logins it gets). `runFlow` opens a saved profile only when given `siteId`,
`userDataDir` or `profile.dir`. Invariants:

- A persistent headless launch uses `channel: 'chromium'`. Playwright's default headless
  shell takes no `SingletonLock`, so a second browser could open the same profile.
- `<profile>.lock` (`files.acquireLock`) is held while a profile is open, and migration and
  `clearTracking` happen under it.
- A replay passes `flow` to `openBrowser`; without `flow.profileVersion` (stamped by a
  recording that had a profile) it gets no saved state unless
  `profile.reuseForUnstamped`.
- Self-verify runs on `snapshotTo`: a copy of the profile taken before the recording, so
  login and banner steps still have a target. It is removed afterwards.
- `<profile>/omnihop-profile.json` (`profile.claimProfile`) binds a per-site profile to
  one `sitesDir` and any marked profile to one browser. Only marked (or empty) directories
  may be wiped.
- `clearTracking` is passed only by the recorder; replay never wipes.
- `config.js` runs `flow.config` through `policy.sanitizeFlowConfig` and project config
  files through `sanitizeProjectConfig`: privileged keys throw, blank ones are dropped so
  they cannot clear a user's setting. `~/.omnihop/config.json` is the user layer.

### Security policy: `src/security.js` over `policy.js`, `security-file.js`, `secrets.js`

A flow.json may be somebody else's, so replay denies by default. Invariants:

- The policy comes only from `~/.omnihop/security.json`, `--security=<path>`, or library
  `security` / `securityFile`. `loadConfig` refuses `security` keys in project config and
  flows. `resolveSecurity` loads it once per command (`run --all` hands its own to each
  site). `runFlow`, `verifyFlow` and `recordSite` never read a file: no `security` means
  deny. `verifyFlow` passes options by name, so a new one must be added to its list.
- Commands call `assertPreflight` before any browser, probe or display work.
- Every URL from a flow or the command line goes through `gotoAllowed` (or
  `classifyDetailHref` plus `assertLanded` for detail tabs, checked only if `goto`
  succeeded).
- Fills go through `fillWithSecrets` with the run's registry. Redact an error before it is
  split or wrapped, and a row before it reaches `stats.records` or the chunk writer; `code`,
  `type` and `path` are left alone. `log.js` redacts every line.
- After a secret is typed (or from the start, with a saved profile and a flow that uses
  secrets) no failure screenshot/HTML is written.
- `PolicyError` is fatal at every depth (`isFatal`), is never recorded as a step error,
  and `post-run.js` discards the run's rows.
- Tests opt into `file:` fixtures with `test/helpers/file-policy.js`. Secrets need a
  served page.

### Replay: `src/interpret.js` + `src/candidates.js`

`repeat`, `foreach` and `if` nest arbitrarily around `action`, `extract`, `assert` and
`call`. The `flow.json` schema reference lives in
[sites/_template/README.md](sites/_template/README.md) and is worth reading before touching
either file. `if` is hand-authored; the recorder produces `call` (the Function button) but not `if`.

**Walk nested steps only through `src/steps.js`** (`childLists`, `walkSteps`,
`inlineBranches`). A walker that recurses into `body` by hand silently misses `then`/`else`,
and several of them are safety checks (secrets, navigation policy, handler preflight).
`inlineBranches` is what `repeat` and `foreach` use to see the lists, fields and advance
clicks that sit inside a loop body's branches.

Every step carries a **ranked list** of selectors, not one. `candidates.resolve()` returns
the first usable one and calls `onFallback` when the winner is not index 0 — that warning is
the earliest signal the site changed, well before drift reports BROKEN. Ranking is by
*robustness, not specificity*: `li.card` beats `li.card.sc-9f8a1b`. Hand-reordering
candidates in `flow.json` is a supported way to harden a flow.

Non-obvious invariants encoded in these two files (each fixed a specific real failure —
don't "simplify" them away):

- `locator.count()` does **not** auto-wait. All candidates are polled against one shared
  deadline (`RESOLVE_WAIT_MS`), so a list that renders row shells before filling them does
  not fail in the gap.
- Field reads (`forRead`) never take a **positional** fallback (`generalize.js#isPositional`)
  before the deadline, and its use is data suspect: once the real element is gone, position
  names a different one. A unique candidate beats an ambiguous one; matches that read
  differently are suspect too. `ir.js` ranks field candidates against all items at record
  time. A positional primary is normal (table cells) and not judged.
- A guarded advance (inside an `if`) that is skipped while `untilGone` is enabled is
  `page-turn-failed` unless `allowNoopAdvance`.
- Action targets need `requireVisible` + `preferUnique`. An attached-but-hidden match is
  what turns into a 30-second actionability timeout; an ambiguous one silently clicks the
  wrong row.
- Items are re-resolved on every look; nothing is cached, because any navigation in the body
  detaches the handles and can even change which candidate wins.
- `list-reader.js` is the only reader of lists: **every row or an error** (`LIST_INCOMPLETE`,
  `LIST_CHANGED`, `LIST_RESET`). Never turn one of these into a warning.
  - One look is one page-side capture of all rows and fields. CSS candidates are prefixed
    with `:scope` (Playwright's meaning). Candidates only Playwright understands are looked up
    first and only when a row needs them; a look whose elements went stale is thrown away.
  - `readList` is done only when nothing says otherwise (placeholder, `aria-busy`, a stated
    "1-50 of 200" near the list, data requests). It waits for requests made before the list
    first held still, and up to `SERIES_LIMIT` more to the same address; never remember an
    address as "background". Waiting for late cells is measured from the last cell that filled.
  - `readAll` then scrolls both ways. A list is windowed only on evidence about the row
    elements (gone, reused, or their places vacated without more rows) - heights changing is
    not enough. `mergeWindow` joins windows only where exactly one join is possible (row
    numbers; else text and place; else text; else place), and two passes must agree. Ambiguity
    is an error, never a guess.
  - A list with clicks is read one row at a time through `pinRow`: identity is every steady
    column, checked before each item step. Look-alikes are told apart only by elements still
    there from the first read, by position when nothing moved, or (windowed) by place. An
    element showing new text is the same row only if part of its identity held.
  - Its candidate choice must stay the same as `candidates.resolve()`'s `forRead`.
- `quality.js#checkPageSizes` fails a non-final page smaller than the run's biggest page,
  judged within one run only and per run of the paging repeat; appended ("Load More") lists
  are not compared. Do not add
  checks that need an earlier run or `accept` to be right.
- `opensDetail` prefers reading the link's `href` and opening a **new tab**, so the list
  page is never navigated and "load more" progress is not lost. `returnsToList` then means
  "close the tab". Non-link targets (JS route pushes) fall back to same-tab clicking.
- `repeat` never re-checks `untilGone` *between* iterations — only the advance action itself
  reporting "nothing to click" ends the loop. Checking between iterations dropped the last
  page of every site.
- `repeat` also ends early when its nested `foreach` finds no unread rows - this covers an
  advance control that stays present and enabled forever (with `allowNoopAdvance`; without
  it, an enabled control that produces no new rows is the `page-turn-failed` step error).
- Page turns and "Load More" dedup are judged by **row identity** (`src/waits.js`:
  `identityColumns`, `resumeList`, `waitForPageTurn`), never by "some text changed": a
  ticking price satisfied a text comparison before the page had turned. Identity is the
  composite of stable extract columns (text first), whole-row text when none is distinct;
  columns that change without a page turn are excluded, and values that never hold still
  never count as a turn. `settle`'s text check remains only for a repeat with no list to
  compare.
- Lists are never read on a single look: placeholders, rows still arriving and transient
  duplicate DOMs were all observed. A list shorter than `expectedCount` (or than the
  previous page) waits longer.
- Quiet windows are deliberately three sizes (`quietMs` with xhr/fetch traffic,
  `DOM_QUIET_MS` without, `ITEM_QUIET_MS` inside one item); one size everywhere made a
  100-row list take a minute. The advance click skips its own quiet wait because the
  page-turn wait watches the same load.
- Delays are applied only when a real page load happened, not around every click.
- `runAssert` reports every outcome (pass and fail, not just fail) through two channels
  kept deliberately separate from each other: the synchronous `options.onAssert(result)`
  callback threaded through `runFlow`/`play()`/`verify()` for an in-process npm consumer,
  and the `assert-passed`/`assert-failed` `EVENT`s in `src/log.js`'s existing `--log=json`
  NDJSON stream for anything out-of-process (a CI step, an n8n Execute Command node).
  Both fire from inside `runAssert`'s own try/catch, before a failing assert's error is
  thrown — deliberately not routed through `handleError`'s generic `step-failed` path.

### Dialogs, downloads, tabs: `src/browser-events.js`

- Playwright cancels dialogs and discards downloads when nothing listens. The recorder adds a
  do-nothing `dialog` listener (so the person can answer) and learns the answer by wrapping
  `confirm`/`prompt` in the page. Replay answers from the step's `dialogs`, and stands aside
  when the page has another `dialog` listener.
- Downloads are staged in `sites/<id>/downloads/.partial-*` and moved by `post-run.js` with
  the same publish/reject rules as rows. Names come from the server: keep `safeFileName`.
- A new tab is followed by loading its address in the current page (`opensTab`), so replay
  has one page; `ir.js` turns a return to an earlier tab into a `goBack` step.
- `maxRunMs` (`withinRunLimit`) sets `opts.cancelled`, after which abandoned steps may not
  report or start anything, and `stats.timedOut`, which skips the drift comparison.

- Two repairs run only when a click target has not appeared: hovering a hidden menu
  (`revealByHover`) and retyping the previous `fill` key by key (`retypeLastFill`, never for
  a password or `{{env:}}` value). Both warn.
- `saveRecording` (record.js) is the only writer of a new recording: it keeps `tags`, `config`
  and an explicit headed choice, backs up to `flow.previous.json`, and writes nothing for an
  empty recording.

### Conditions and handlers: `src/condition.js`, `src/handlers.js`

- `evaluateCondition` returns false only from an observation made on a quiet page; every
  failure to observe (bad selector, closed or crashed page, vanished item, still loading)
  throws `CONDITION_FAILED`. Never add a `catch` that turns an error into false.
- Handler code comes only from the `handlers` library option or `--handlers=<file>`. Do not
  add a config key, environment variable, flow key or discovery path for it. `eval` and
  building code from page values are ruled out.
- `HANDLER_FAILED` is fatal (`isFatal`), exits `17` and publishes nothing. `gatePlay`
  ignores the "0 items processed" drift rule for such a run, which would otherwise report
  `10` for what the abort itself caused.
- Handler results and errors are redacted before they are cut short; every string in a result
  is redacted before it is serialised.
- Stray rejections and throws are attributed through `AsyncLocalStorage`
  (`createStrayTrap`): a handler's becomes `HANDLER_FAILED`; anyone else's keeps Node's
  default. The `node --test` runner traps these itself, so test them in a child process.
- `quality.js` also judges what no step reports: branches against the baseline
  (`checkBranches`, opt-out `"expect": "may-be-false"`), vanished fields and a drop in repeat
  iterations. All are compared only for complete runs with the same `--times`.
- A field extracted inside a branch is tallied in `stats.conditionalFields`, so
  `quality.js` judges it only on rows that took the branch (`emptyRate: null` if none did).

### Fields of a page (`extract` with `scope: "page" | "detail"`)

A "+ Field" pick outside the current item (`inItem: false`, page-level `selectors` from
`parentCandidates`) becomes an `extract` step with `scope: 'page'`; the field row is shown
whether or not "For each item" is open. `markDetailSteps` turns one recorded on the item's
own page into `scope: 'detail'` (it must carry `__url` like any body step, and keeps its
`selectors`). Invariants:

- `runExtract` reads a page-scoped step from `pageAfter(step, ctx)`, never from the item. A
  `detail` step with no open detail page writes null and warns; it must never fall back to
  the list page, which would put another page's value on the row.
- Page fields inside a foreach are not captured by `list-reader.js` (only item fields are:
  `fieldSteps` vs `bodySteps` in `runForeach`); the copied-row path runs them live, and
  `needsRow` does not pin the row for them.
- Outside any foreach, `withPageRow` gives the flow (and each repeat iteration) one row of
  its own, emitted even when a step failed, like a foreach row.
- Drift does not watch them: their selector cannot be counted on whatever page the run ends
  on. A vanished value is a null column, which the data checks judge.

### The "Check" button (assert)

`src/ui/overlay.js`'s assert button follows the exact same one-shot arm → pick → capture
shape the "+ Field" mechanism (Phase 3.2) already uses — chosen deliberately over
inventing a new correlation mechanism: a dropdown picks the check type first (the
`aria-label`/marker only gets its final value once the type is chosen, same reason
field's confirm button sets its marker on `input`, not inside its own `click` handler),
then arming a picker sends the pick payload out-of-band over `__pwEvent`, and `ir.js`
pairs marker-click with payload FIFO-style (same queue field's `splitFieldEvents` uses)
into `{ kind: 'assert', check: {...} }` instead of `{ kind: 'extract' }`. "Found" / "not
found" / "multiple found" in the dropdown are UI sugar over `count` `gte 1` / `eq 0` /
`gt 1` — there is no separate check type for them in `flow.json` or `interpret.js`.

### The "Wait" button (`waitFor`)

Same arm → pick → capture shape as assert. The toggle (`playright:ui:wait-toggle`) and the
two controls (`playright:ui:wait-state`, `playright:ui:wait-timeout`) are dropped `ui`
markers; "Pick element" carries the fixed `playright:wait:pick`. The payload is
`{ type: 'wait', id, state: 'visible'|'hidden', timeoutMs, selectors, inItem }` (timeout at
most 600 s). The toolbar asks Node (`{ type: 'wait', query: true }`, answered from
`buildFlow().waitTarget`) and withdraws the pick when it would be discarded. `ir.js`
puts `waitFor: { selector, state, timeoutMs }` on the **preceding action step**
(`selector` is a page-level CSS selector that was unique at pick time).

Block boundaries (`findWaitTarget`): extract/assert steps are looked past; a wait first
thing inside a block attaches to the step before the block (`wait-moved-before-block`); a
wait right after a closed block is skipped (`wait-after-block`) rather than pushed into
the loop; with no earlier action it is skipped (`wait-without-step`). A pick inside the
current item warns (`wait-inside-item`) because the selector is page-level.

### Trust gates: `src/verify.js` and `src/drift.js`

`verify` is intentionally stricter than `play`: it passes only when every step resolves on
its **primary** selector and `auditShape()` finds no structural problems. Surviving on a
fallback is acceptable for a daily run but a failure for a fresh recording. The result is
persisted as `flow.verified`, and `play` warns loudly when a flow was never verified.

`drift.js` derives its watched selectors **from the flow** (foreach parent/items, repeat
advance) rather than from a hand-maintained list. A `BROKEN` run deliberately does **not**
advance `fingerprint.json` — saving a broken run's zero counts as the baseline would make
every later comparison pass and the job would go quiet forever. `history.jsonl` records
every run regardless.

## Per-site layout

`sites/<id>/`: `flow.json` (authoritative, hand-editable), `flow.js` (debug view, rewritten
by `verify`/`play`; literal passwords masked, see `src/password.js`),
`last-recording.actions.json` (raw forensics), `fingerprint.json` + `history.jsonl` (drift),
`failures/` (screenshot + HTML at the moment a step failed). `sites/_template/` is docs
only and is skipped by `list`. Browser profiles live outside it, in
`~/.omnihop/profiles/<id>`. Tests must not touch the real one: `npm test` preloads
`test/helpers/temp-home.js` (temp `HOME` and `TMPDIR`); a new test file that replays or
records should require it, or a helper that does.

## Gotchas

- **Naming is load-bearing in one place, and nowhere else.** The package, README, and CLI
  usage text all consistently say `omnihop` now — but
  `MARKER_PREFIX = 'playright:'` in [src/constants.js](src/constants.js) is baked into
  every recorded marker selector and into `sites/*/last-recording.actions.json`. This one
  spelling must NOT change; changing it invalidates existing recordings.
- `context._enableRecorder` is internal and absent from `playwright-core/types/types.d.ts`.
  It is verified against `playwright-core@1.62.1` (line references are in the comments at
  the top of [src/record.js](src/record.js)). Re-verify recording end-to-end after any
  Playwright bump.
- `flow.startUrl` is the `--url` given to `record`, not the URL a redirect ended on; the
  recorder's first `navigate` action is therefore dropped.
- `record` only warns (`src/saved-profile.js`) about steps a saved login would break; it
  never marks them `optional`, since a skipped login step would be a warning, not a failure.
- Keyboard `f`/`r` do nothing useful: Playwright records the keystroke as a real `press`
  step. `verify` flags it as an advisory but never deletes it (some sites do use single-key
  shortcuts) — delete it from `flow.json` by hand.
- Never hand-write selectors during recording; everything must come from clicks so that
  Playwright's generator remains the source.

## Browser for tests

Use Brave, never Google Chrome and never Playwright's bundled "Google Chrome for Testing".
`npm test` preloads `test/helpers/use-brave.js`, which points every Playwright launch at Brave
when it is installed. Run single test files or ad-hoc scripts the same way:
`NODE_OPTIONS="--require $PWD/test/helpers/use-brave.js" node <script>`.
Running `node --test` without that preload opens the bundled browser.
