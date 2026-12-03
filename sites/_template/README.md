# Adding a target

```
npm run record -- --id=<target-id> --url="https://example.com/records"
```

A browser opens with a toolbar. **Do not hand-write selectors** - everything comes from
what you click. The main [README](../../README.md) explains every button; this page adds
detail on what ends up in `flow.json`.

## The two loop buttons

The toolbar says **Repeat pages** and **For each item**; this page uses their short names,
**R** (`repeat`) and **F** (`foreach`).

**R - repeat.** Press once to open a repeat block, again to close it. Everything in
between runs up to 5 times. If the last thing in the block is a click (a "Next" control),
that control is remembered as the loop's exit condition: replay stops as soon as it is
missing or disabled, rather than burning the remaining iterations.

**F - foreach.** Press once, then:

1. Click the **container** holding the repeating entries - the list or grid, not one entry.
2. Click **one of the entries** inside it.

Neither click reaches the site, so picking a repeating entry cannot navigate you away. The
overlay then tells you how many entries matched. **If it says 0 or 1, re-pick immediately** —
that number is the whole ballgame, and it is knowable now rather than three days into a
broken schedule.

The container you pick only *bounds* the search; the repeating row is usually nested well
below it, so picking a roomy outer container is fine. The entry unit is chosen by matching
how often the thing you clicked appears — on a typical listing that rules out both the
enclosing `<section>` (2 of them) and the label column (one per row but too narrow),
landing on the entry row itself. If the count found does not line up, the overlay says so
in red and names both numbers; press **F** again before doing anything else to discard it, and pick a tighter container.

Use the **buttons**, not the keyboard. Playwright records keystrokes, so tapping the `f`
key adds a meaningless `press` step to the flow (verification flags it as an advisory so
you can delete it).

Everything you do after that is recorded as the per-entry body and repeats for each match.
Steps you perform on the entry (or inside it) are stored as per-entry steps; once you
navigate into a detail page, steps are stored as page-level. Press **F** again to close
the block.

`F` inside `R` is the normal shape: repeat over pages, foreach over the entries on each page.

### Field extraction: turning the loop into rows

While an `F` body is open, a **+ Field** button appears — there are no preset field
names, since the overlay has no idea whether it's recording a job board, a product
listing, or anything else; you always type the label that fits your own page. Press it,
type a name (e.g. "Title", "Price", "Posted date" — whatever your page actually has),
confirm, then click the value **inside the current entry**, and it is captured — no
toggle, no separate "close" press. Press **+ Field** again to capture another field on
the same entry; nothing is captured until you do.

If the pick lands outside the entry, it tells you and re-arms the same field
automatically. If the overlay cannot build a selector unique to that spot, the **level
stepper** opens instead (see below) so you can step up to a wrapper that can be addressed.

The saved `relativeSelectors` are ranked against every entry of the list: those matching at
most one element in each come first, named ones (class, id, attribute) before positional ones
(`:nth-child`, a bare tag). Positional ones are dropped when a named one covers at least half
the entries. At replay a unique match wins over an ambiguous one, and a positional fallback is
read only when nothing else matched. The data is then suspect (exit `15`), as it is when a
field comes from a fallback on some rows and is missing on others, or from several matches that
read differently. A positional **primary** selector is fine. Fix the selectors in `flow.json`,
or `accept` the run to approve those selectors as they are.

### Picking an element you cannot click: the level stepper

Every pick (container, item, field) hit-tests the innermost element under the cursor, so
an element completely covered by its children — a table row under its cells, a gapless
list under its items — has no pixel of its own to click. When that is the case, or when
the pick would be rejected or looks doubtful, the click **freezes** on the element and a
panel opens:

```
tr.job sits under what you clicked and cannot be clicked directly. Step up to reach it.
body › div#table-wrap › table#jobs › [tbody] › tr.job › td.title
▲ Parent   ▼ Child                                  ✓ Use   ✕
✓ 5 repeating <tr> children
```

- **▲ / ▼** (or Arrow Up / Arrow Down) walk the ancestor chain; any breadcrumb jumps
  straight to that level. Down stops at the element you clicked; up stops at `<body>` for a
  container, just below the container for an item, and at the entry itself for a field.
- The last line validates the selected level live: repeating children for a container,
  the item count for an item, the selector and sample text for a field. **✓ Use** is
  disabled on a level that cannot be used.
- **✓ Use** (or Enter) commits; **✕** (or Escape) goes back to picking; clicking elsewhere
  on the page starts a fresh pick there; pressing F cancels the whole F as usual.
- **Shift-click** opens the stepper on any pick, even one that did not need it.

A pick that needs none of this still commits on a single click. The hover badge tells you
ahead of time: `TD (1 of 3) · ⇡ tr.job hidden, click to choose level`.

None of the stepper's clicks or keys end up in `flow.json`: the buttons are
`playright:ui:level:*` markers (dropped like the settings panel), and the keys are stopped
before Playwright's recorder sees them.

Tagged fields become one flat row per entry. `play`/`verify` write them to
`sites/<id>/output.csv` (or `.json`, by `--out`'s extension) — nothing is written if no
field was ever tagged. A field that fails to resolve on a given entry writes `null`
rather than failing the whole run.

### Opening a detail record inside the loop

Click straight into an entry's detail during the per-entry steps — that is the natural
thing to do, and the recorder handles it. It notices that those steps happened on a
*different URL* and marks them as detail steps.

At replay the detail is opened in **its own tab** (read from the link's `href`), so the
list page is never navigated and cannot be lost mid-loop. The step where you clicked
"back" then becomes "close the tab". If the thing you clicked is not a real link (a
JS-driven expand or route push), replay falls back to clicking in place and using the
recorded back step.

Close the browser window when the flow is done. The recording is replayed immediately and
you get a per-step report.

## Files this produces

| File | What it is |
|---|---|
| `flow.json` | **The thing that runs.** Hand-editable. |
| `flow.js` | A readable view of the same flow. Debug only — never executed, regenerated on every record. |
| `last-recording.actions.json` | Raw action stream + overlay events, for forensics. |
| `fingerprint.json` / `history.jsonl` | Selector match counts per run, for drift detection. |
| `failures/` | Screenshot + HTML captured at the moment any step failed. |

## Browser profile

`record`, `verify` and `play` open the same persistent browser profile, controlled by
`omnihop.config.json`'s `profile` block (see `src/browser.js`):

| Key | Default | Effect |
|---|---|---|
| `profile.persist` | `true` | `true` uses `~/.omnihop/profiles/<id>` for every run of this site. `false` runs with no saved state at all. A profile left in the old `<tmp>/playright-profile-<id>` location is moved on first use. |
| `profile.clearTracking` | `false` | Recording only. Wipes cookies/local storage/session storage/IndexedDB/preferences both *before* launch and again *after* the browser closes; the check that follows the recording then runs without the profile. `verify` and `play` never wipe. |
| `profile.dir` | `null` | Uses this directory as the profile instead (even when `persist` is `false`). `~` is expanded. |
| `profile.reuseForUnstamped` | `false` | Lets a flow without `profileVersion` use the saved profile (also `--use-saved-profile`). |

`profile.dir` and `profile.reuseForUnstamped` are accepted only from
`~/.omnihop/config.json`, the environment, the command line or library options.

A recording made with a saved profile stamps `"profileVersion": 1` on the flow. Without
that stamp a replay runs with no saved state. The check that follows a recording runs on a
throwaway copy of the profile taken before the recording started.

One run at a time per profile: a `<profile>.lock` file guards it, and a second run stops
with an error naming the holder. `<profile>/omnihop-profile.json` records which
recordings folder and browser a profile belongs to; a mismatch is refused, and only
directories carrying that marker (or empty ones) can be wiped.

**The tradeoff runs both ways.** The saved profile (the default) means logins and consent
choices carry from the recording into every replay. It also means a step recorded to log
in or to dismiss a banner may find nothing to click on replay (mark it
`"optional": true`, or set `persist: false`), and a stale session can affect every later
run until it is cleared by hand (delete the profile directory, or record again with
`clearTracking: true`). Cookies without an expiry date do not survive a browser
restart.

### `config` in flow.json

A flow's own `config` object tunes that site (timeouts, `browser.locale`,
`browser.userAgent`, `output.mode`, `profile.persist: false`, ...). It may **not** set
`browser.args`, `browser.proxy`, `browser.executablePath`, `browser.channel`,
`profile.dir`, `profile.persist: true`, `profile.clearTracking`,
`profile.reuseForUnstamped`, `sitesDir` or `output.path`: a shared flow could use those
to run a program, intercept traffic, write files or use saved logins, so `play`,
`verify`, `config` and `validate` refuse it. The browser keys and `profile.dir` /
`profile.reuseForUnstamped` are also refused in a project's `omnihop.config.json`; set
them in `~/.omnihop/config.json`, a `REPLAYRIGHT_*` variable, or a command-line flag.

## Batch running many sites: `run --all` and `tags`

```
npm run run -- --all                       # play every recorded site
npm run run -- --all --tag=daily            # play only sites tagged "daily"
npm run run -- --all --concurrency=3        # up to 3 sites' play() at once
```

`run --all` calls the exact same `play` every site would get from `play --id=<id>` - one
Xvfb/browser/drift/run-record cycle per site - and never lets one site's failure (even a
thrown exception, e.g. a corrupt `flow.json`) stop the others: the batch always attempts
every matching site, and the process exits non-zero only if at least one of them did.

`--tag=<name>` filters which sites run, by an optional top-level `tags` array in
`flow.json`:

```jsonc
{ "startUrl": "...", "steps": [...],
  "tags": ["daily", "jobs"] }
```

Add or remove a tag with `omnihop tag --id=<id> --add=<name>` / `--remove=<name>`
(both may be given in one call), or edit the array by hand - it is still plain
hand-editable JSON, same as `flow.config` (see below). No `--tag` means "run every
recorded site", tagged or not.

`--concurrency=<n>` (default `1`, i.e. sequential) bounds how many sites' `play()` run at
once. Raising it trades wall-clock time for two things worth knowing before you do:

- Each concurrent site is a full extra Chromium (and, for a `requiresHeaded` site, its own
  Xvfb) - pick a number your machine can actually hold in memory at once.
- With more than one site genuinely in flight, the *step-level* log lines that come from
  deep inside a site's own `play()` run (`interpret.js`/`drift.js`) can be attributed to
  the wrong `siteId` in a `--log=json` stream, because those call sites rely on a
  process-wide "current site" rather than passing `siteId` explicitly. This is a known,
  documented limitation, not an oversight - fixing it means threading `siteId` through
  every log call inside `interpret.js`/`drift.js`, which is out of scope for what added
  batch running. It does **not** affect correctness: each site's own
  `sites/<id>/runs/<iso>.json` report and `run --all`'s own per-site summary line are both
  attributed correctly regardless of concurrency (both carry `siteId` explicitly). Use
  `--concurrency=1` if exact per-line attribution in a machine-read log stream matters more
  than wall-clock time.

## Then

```
npm run verify -- --id=<target-id>     # replay headed, report per step
npm run play   -- --id=<target-id>     # headless; what a schedule runs
```

`verify` is strict: it only passes when **every** step resolves on its *primary* selector.
Surviving on a fallback is fine for a daily run but a failure for a fresh recording,
because it means the selector we would have picked is already wrong.

`play` exits non-zero when the drift check reports `BROKEN` — a selector that used to
match something and now matches nothing. That is the signal to re-record.

## flow.json reference

Seven step kinds, nestable:

```jsonc
{ "kind": "action",
  "scope": "page" | "item",          // "item" = relative to the current foreach entry
  "selectors": ["..."],              // page scope: ranked candidates, first that resolves wins
  "relativeSelectors": ["..."],      // item scope: "" means the entry element itself
  "action": { "name": "click" },      // click | fill | press | check | uncheck | select | hover | navigate
  "opensDetail": true,               // read this link's href and open it in a new tab
  "returnsToList": true }            // in new-tab mode: close the tab instead of clicking

// scope: "page"   the listing page
//        "item"   relative to the current foreach entry
//        "detail" the record's own page (its own tab when the click target is a real link)

{ "kind": "repeat",
  "times": 5,                        // hard cap
  "untilGone": "<selector>",         // stop once this is missing/disabled
  "settle": { "selector": "...", "timeoutMs": 10000 }, // see "How a repeat knows the page turned"
  "allowNoopAdvance": false,         // true: the last page's control stays enabled and does nothing
  "body": [ ... ] }

{ "kind": "foreach",
  "parentSelectors": ["..."],        // must resolve to exactly one container; in a foreach inside
                                     // another foreach's entry it is looked for inside that entry only
  "itemSelectors": ["..."],          // ranked; candidates are verified by counting at record time
  "expectedCount": 20,               // what was seen while recording; a mismatch warns
  "statedCount": "ignore",           // optional: do not hold the list to a "1-20 of 90" on the page
  "scroll": false,                   // optional: read only what is on the page without scrolling
  "shortPages": "allow",             // optional: this site's pages differ in size
  "minCount": 20,                    // optional: fewer items (on the first page) fails the run
  "body": [ ... ] }

{ "kind": "wait", "ms": 2000 }       // a fixed pause (the toolbar's Wait, "a set time")

{ "kind": "scroll",                  // the toolbar's Scroll
  "to": "bottom" | "top" | "element",
  "selectors": ["#more"] }           // for "element"

{ "kind": "extract",                 // a value inside a foreach's entry, or of a page (see "scope")
  "key": "Title",                    // whatever label you typed into "+ Field"
  "relativeSelectors": ["..."] }     // relative to the current entry; "" means the entry itself

{ "kind": "extract",                 // a value of a page, not of an entry
  "key": "Shop",
  "scope": "page" | "detail",        // "detail": the page the entry's own click opened
  "selectors": ["..."] }             // looked up on the whole page
                                     // inside a foreach it is added to every row ("detail" only when
                                     // the entry's page was opened, else null with a warning);
                                     // outside a foreach the steps around it make one row of their own
                                     // (per iteration of a repeat); not watched by drift detection

{ "kind": "assert",                  // hand-authored only - not produced by the recorder
  "scope": "page" | "item" | "detail",
  "selectors": ["..."],              // page/detail scope; "count" checks use only [0]
  "relativeSelectors": ["..."],      // item scope
  "check": {
    "type": "text-equals" | "text-contains" | "count" | "attribute" | "url",
    "value": "...",                 // expected text / attribute value / URL (not for "count")
    "attribute": "href",            // "attribute" checks only
    "op": "eq",                     // "count": eq|gte|lte|gt|lt (default eq)
                                     // "url": equals|contains (default contains)
    "count": 1 },                   // "count" checks only
  "message": "optional label used in the failure report" }

{ "kind": "if",                      // hand-authored only - see "Conditions: if"
  "scope": "page" | "item" | "detail", // default "page"
  "condition": {
    "type": "exists" | "not-exists" | "visible" | "text-contains" | "url-contains",
    "selector": "...",              // not for "url-contains"; "" with scope "item" = the entry
    "relativeSelectors": ["..."],   // instead of "selector": item scope, ranked candidates
    "value": "...",                 // "text-contains" and "url-contains" only
    "timeoutMs": 3000 },
  "then": [ ... ],
  "else": [ ... ],                   // optional; at least one of the two needs a step
  "expect": "usually-true" }         // optional: "usually-true" or "may-be-false"

{ "kind": "call",                    // hand-authored only - see "Your own code: call"
  "scope": "page" | "item" | "detail", // what ctx.text()/ctx.count() are relative to
  "handler": "name",                // a name, never code
  "args": { },                       // passed to the handler as written
  "timeoutMs": 30000 }
```

Unlike `extract`, a failed `assert` **always** fails the run - see "Assertions" below.

### Waits, timing and optional fields

Any step may carry these keys. They override every config file, environment and
command-line setting:

```jsonc
{ "timeoutMs": 20000,        // wait for this step's own target (action, extract, foreach, assert);
                             // on an action it also bounds the wait for it to be clickable
  "pauseMs": 1000,           // fixed extra pause after the step
  "waitFor": {               // what must happen after the step - a timeout FAILS the step
    "selector": "ul#results", // looked up on the whole page (the detail tab for detail steps)
    "state": "visible",      // "visible" | "hidden" | "changed" (text differs from before the step)
    "timeoutMs": 30000 },    // default: timeouts.settleMs
  "comment": "..." }         // free text; "note" and "description" work too
```

The toolbar's **Wait** button adds a `visible` or `hidden` `waitFor` to the step recorded
just before it; "a set time" adds a `wait` step anywhere, and "at least N items" sets
`minCount` on the next list. `changed` is written by hand. An `extract` step accepts
`"optional": true` when the field may be empty in every row without making the data
suspect. An `action` step accepts `"optional": true` when its target may be absent: it
waits up to 2 seconds (or the step's `timeoutMs`) and is then skipped with an
`optional-skipped` warning (its `waitFor`/`pauseMs` are skipped too). It is ignored on
steps with `opensDetail` or `returnsToList`.

A misspelt or unknown step key (`timeoutMS`, `waitfor`) is an error, in `validate` and
before a run starts. So are a `timeoutMs` of `0`, a negative or non-numeric duration, and
`timeoutMs` on a `repeat` (use `settle.timeoutMs`) or on an `if` (use
`condition.timeoutMs`).

### Dialogs, downloads and new tabs

The recorder writes these on the `action` step that caused them; they can be edited by hand.

```jsonc
{ "dialogs": [{ "accept": true },                  // answers for confirm()/prompt(), in order
              { "accept": true, "text": "Ada" }],
  "download": true,                                // fail the step if no download starts
  "opensTab": true }                               // the click opens a new tab: open its address here
```

A `{ "kind": "action", "action": { "name": "goBack" } }` step goes back one page; the
recorder writes it when you return to an earlier tab. A confirm or prompt with no entry in
`dialogs` is cancelled and reported as a `dialog-dismissed` warning. A click on a hidden
menu item is preceded by hovering what encloses it (`revealed-by-hover` warning).

### Window size

`"viewport": { "width": 1440, "height": 900 }` at the top of the flow is the window it was
recorded in. Replay uses it unless `browser.viewport` is set; remove it to replay at the
default size.

### What replay waits for by itself

- **After an action**, until the requests it started have finished and the content has
  stopped changing. How long "stopped" is depends on what is happening: `timeouts.quietMs`
  (500) when the page is fetching data, 150ms for a change with no request behind it, and
  about 20ms inside one list item, where only that item is watched. An action with no
  visible effect costs 20-100ms. The wait is bounded by `timeouts.settleMs` and only warns
  (`quiet-timeout`); after the first such timeout, later iterations of that step barely
  wait.
- **Before reading a list**, until nothing says it is incomplete: its row count and values
  hold still (or the count alone, three times as long, for live data), it is not blank or
  "Loading..." rows, it is not marked `aria-busy`, no data request is pending, and it has at
  least as many rows as the page says it shows. A list with fewer rows than `expectedCount` -
  or, when that is absent, than the previous page - must hold for three times `quietMs`.
  Running out of time fails the run (`LIST_INCOMPLETE`). It is then scrolled, so rows that
  appear only on scrolling are read too.
- **Cells still filling in.** In a list that is only read, missing cells are waited for up to
  `timeouts.resolveWaitMs` and blank ones up to 2s, measured from the last cell that
  filled, so a table filling one cell at a time is waited out. In a list with actions per
  row, a field gets up to 2s to fill in the first time; later rows get up to 400ms (always
  after an action on that row, otherwise within a 2s budget per field per list).

A render started by a bare timer, with no request and no immediate change, cannot be seen
coming: put a `waitFor` on the step that triggers it.

The config keys behind this, settable in `omnihop.config.json`, the environment or a
site's `flow.config`: `timeouts.resolveWaitMs`, `timeouts.settleMs`, `timeouts.quietMs`,
and `delays.minMs` / `delays.maxMs` (the random pause after a real page load, 500-1500;
lowering only the maximum lowers the minimum with it).

### How a repeat knows the page turned

When a `repeat` body reads a list (`foreach`) and then advances, the next iteration starts
only once the list shows **new rows that hold still**. Rows are identified by the
extracted fields together: text fields first, numbers only if the text cannot tell rows
apart, and the whole row's text if no field can. Fields seen changing on their own (live
prices) are ignored, as are relative times such as "5m ago". Extract at least one stable
text value (name, ID, title) - a list whose only values are live numbers cannot be paged
reliably.

A list that grows ("Load More") resumes after the rows already read, recognising them even
if some have changed (warning `list-changed`) or new ones were inserted above. If the new
list repeats or outgrows the old one without continuing it, every row is read again and
`list-restart` warns of possible duplicates.

`settle.timeoutMs` bounds the wait for a turn; `settle.selector` is only consulted by a
repeat with no list to compare (including a list with no text, or one read after the
advance action). If no new rows appear in time:

| `untilGone` control | Outcome |
|---|---|
| gone or disabled | normal end of the loop |
| still enabled | step error `page-turn-failed` |
| still enabled, with `"allowNoopAdvance": true` on the repeat | warning `advance-no-op`; the loop ends |

The same table applies when the advance click sits inside an `if` that did not run it.

Set `allowNoopAdvance` only for a site whose "Next" or "Load More" stays enabled on the
last page and does nothing: from the outside that is the same as pagination breaking
part-way, which the flag would also hide. Hitting `times` while there are more rows to
read warns `truncated`.

### Checking a hand edit: `validate`

Since `flow.json` is meant to be hand-edited (selector reordering, adding a `tags`
array, swapping in a `{{env:...}}` secret placeholder), a typo or a moved brace is
easy to introduce. `omnihop validate --id=<id>` does a pure structural check of
the shape above - unknown step kind, an `extract` outside any `foreach`, an empty
selector array, a `repeat`/`foreach` with nothing in its body - with **no browser
and no network call**, so it's a fast sanity check to run right after an edit,
before spending a full `verify` cycle against the live site.

### Conditions: `if`

An `if` runs `then` or `else`. Both hold ordinary steps and may sit inside `repeat` and
`foreach`, or hold them; `if` steps nest at most 10 deep.

**False is not failure.** Replay answers only from what it could observe:

- `exists`, `visible`, `text-contains` (the first match's text) and `url-contains` answer
  true as soon as that is seen.
- Otherwise it waits until the page is quiet (no pending requests, element count steady for
  `timeouts.quietMs`), then `condition.timeoutMs` (3000) more, and answers false. A new
  request restarts that clock.
- `not-exists` is the opposite of `exists`: true after the element stayed absent for that
  whole time on a quiet page, or once it disappeared and stayed away.
- A page whose content never holds still is answered after `timeouts.settleMs` plus the
  timeout, with a `condition-unsettled` warning. A request older than `timeouts.settleMs`
  counts as a long poll and is ignored.
- An invalid selector (in any candidate), a closed or crashed page, an item that left the
  page, or a page that is still loading at the deadline is a step error
  (`CONDITION_FAILED`), never false.

`"scope": "detail"` looks at the record's own tab. A condition met only by a later
`relativeSelectors` candidate is reported as a fallback, so `verify` fails on it.

**Which branch ran** is logged (`branch-taken` in `--log=json`) and counted per step in the
run record's `branches`. `verify` lists every non-empty branch it never ran
(`branch never exercised: steps[0].then ...`) without failing for it - check those by hand.

**A branch that stops being taken** is data suspect in `play` (exit `15`, baseline held until
`accept`), compared with the last good run made with the same `--times`:

| Code | When |
|---|---|
| `branch-vanished` | a branch that ran then runs zero times |
| `branch-list-skipped` | a branch holding a `foreach`/`repeat` runs less often and the other side more often |
| `field-vanished` | a field that had data then has a step that never ran |
| `expect-never-true` | `usually-true` and false every time (also without a baseline, and in `verify`) |

`"expect": "may-be-false"` opts an `if` out: none of these judge it, and fields extracted only
under it may stop appearing. Use it for a truly occasional branch, such as a banner or a badge
that some days no entry has. `"expect": "usually-true"` adds an `expect-false` warning, once
per step per run, and leaves an unused `else` alone.

**Fields and gates.** A field extracted inside a branch keeps its column on every row (null
when the branch was not taken). Rows that did not take the branch are left out of that
field's empty rate, and a field whose branch never ran is not reported empty. A run where
no field has any value is still data suspect. In the drift check, a list or next-page
control that only appears inside a branch warns instead of reporting `BROKEN`.

An advance click may sit inside an `if` in a `repeat`; the loop then ends when `untilGone`
is gone or disabled. An `if` that skips the click while the control is still enabled is the step
error `page-turn-failed`, unless the repeat sets `allowNoopAdvance`. `verify` also fails when
such a click never ran.

### Your own code: `call`

The toolbar's **Function** button adds a `call` step by name (once per item while **For each
item** is on). `record --handlers=<file>` offers the names in that file, and runs them in
the check that follows recording.

`handler` is a name. The function comes only from `--handlers=<file>` (a CommonJS module,
`module.exports = { name: async (ctx, args) => {} }`) or the library option
`handlers: { name: fn }`. Nothing in `flow.json`, `omnihop.config.json`, the environment or
the site folder can supply code. **The file runs with your full user permissions.** All
names are checked before a browser opens; a missing one exits `1`.

| `ctx` | |
|---|---|
| `fields` | The current item's fields so far (a frozen copy; `{}` outside a `foreach`) |
| `args` | A copy of the step's `args`, also passed as the second argument |
| `path` | Where the step is, e.g. `0:foreach[2]/1:` |
| `url()` | The page's address |
| `text(selector)` | Trimmed text of the first match, or `null`. Does not wait |
| `count(selector)` | Number of matches. Does not wait |
| `page` | The Playwright page - only with `--handlers-allow-page` / `handlersAllowPage: true` |

Page content reaches a handler only as data (strings and numbers). Secrets the run knows
(every `{{env:NAME}}` in a flow with `call` steps) are redacted from `fields`, `url()` and
`text()`, and from the handler's return value and error message. With `page`, or through
`process.env`, a handler can read anything, and what it prints or sends itself is not
redacted. Navigation a handler makes through `page` is not checked against the security
policy.

The return value is logged and stored in the run record's `calls` as JSON, cut at 2000
characters; it does not change any row.

A rejection or exception the handler leaves uncaught (a promise nobody awaits, a throwing
timer) fails the run the same way as a thrown error, and in `run --all` only that site. One
arriving after the run has ended is logged and makes the process exit `17`.

A thrown error, a timeout (`timeoutMs`, default 30000) or going over the per-run limit
(`--max-handler-calls` / `maxHandlerCalls`, default 1000) ends the whole run, from inside
any loop: `play` exits `17` and publishes nothing. `verify` runs handlers too, so a handler
with side effects has them during `verify`. A timed-out handler cannot be stopped. A
synchronous handler that never returns blocks the process.

### Assertions

An `assert` step is the opposite of `extract`'s failure policy: where a missing field
just writes `null` and warns, a failed assertion always fails the run, distinctly - `play`
exits `14` (`src/constants.js#EXIT_CODE.ASSERT_FAILED`) when at least one `assert` step
failed, separate from `11` (an action's own selector vanished - the site changed) and `10`
(drift). This is the way to tell "the site rendered fine but the data looks wrong" apart
from "the site changed" in a scheduled job.

`assert` steps can be added at record time with the toolbar's **Check** button (choose the
check, then pick a target - "Element is there"/"is not there"/"More than one" are
friendlier names for `count` `gte 1`/`eq 0`/`gt 1`), or hand-authored directly into
`flow.json` the same way a `fill` step's secret placeholder is hand-edited in - both
produce the identical step shape. A `count` check is intentionally limited to a single
selector rather than a ranked/fallback list, because "0 matches" is often the whole point
of the check (e.g. asserting a banner is gone) - `candidates.resolve()`'s fallback logic
treats a zero-match candidate as something to fall back past, which would be wrong here.
`omnihop validate` checks an `assert` step's shape the same way it checks the other
other kinds.

**Checks on every item.** An element picked inside the current item while **For each item**
is on is checked on each item (`"scope": "item"`). "A saved field of this item" checks a
value instead, and needs no element:

```jsonc
{ "kind": "assert", "scope": "item",
  "check": { "type": "field", "field": "Price", "op": "gt", "value": "0" },
  "onFail": "skip",          // "fail" (default) | "warn" | "skip": leave the item out
  "call": "notify" }         // optional: a --handlers function to run when it fails
```

`op` is `not-empty`, `number`, `gt`, `gte`, `lt`, `lte`, `eq`, `contains` or `matches` (a
pattern, tried on the first 2000 characters, and given up on after 100 ms: a pattern that
takes longer fails the check). Numbers may carry a currency sign or `%`. When both `.` and
`,` appear the last one is the decimal mark (`1.234,50` and `1,234.50` are both 1234.5); a
lone comma is a decimal mark before 1-2 digits (`12,5`) and groups thousands before exactly 3
(`1,234`). Text with words in it is not a number.

`onFail` applies to any `assert` (`skip` only inside a `foreach`). A `warn` or `skip` leaves
the run passing; each is listed as a `check-failed` or `row-skipped` warning. A function
named by `call` gets the item's fields and `args.failure`, before `onFail` is applied.

Every `assert` outcome (pass or fail) is reported through two channels, so "run custom
code when an assert completes" never means embedding a sandboxed `eval` in the
interpreter itself:

- **In-process** (using `omnihop` as an npm dependency): `runFlow()`/`play()`/
  `verify()` all accept an `onAssert(result)` option
  (`{ path, passed, checkType, scope, message }`), called synchronously at the moment
  each assert resolves - a caller's own code runs directly, no indirection needed.
- **Out-of-process** (a CLI wrapper, a CI step, an n8n workflow): run with `--log=json`
  and read the `assert-passed` / `assert-failed` NDJSON lines `src/log.js` already emits
  for every other step kind - the "custom code" then lives in whatever is consuming that
  stream (an n8n Code node reacting to a parsed line), not inside omnihop.

`onAssert` fires **before** a failing assert's error is thrown. A failed step outside any
`repeat`/`foreach` ends the run and is reported like any other step error (in the run
record, with its exit code); `play()`/`verify()` do not reject for it.

### Secrets in `fill` steps

Recording a login flow captures whatever you actually type, **verbatim** - a
password ends up in `flow.json` (and `last-recording.actions.json`) in plain text.
Before that file is ever committed anywhere, hand-edit the `fill` step's `text` to
reference an environment variable instead:

```jsonc
{ "action": { "name": "fill", "text": "{{env:REPLAYRIGHT_SECRET_SITE_PASSWORD}}" } }
```

`play`/`verify` resolve `{{env:NAME}}` against `process.env` immediately before
typing it in; a literal value with no `{{env:...}}` in it is unaffected. A flow
whose referenced variable isn't set fails fast, before any browser is launched,
with an error naming the missing variable - rather than launching Xvfb/Chromium
and failing deep inside a login step. There is no automatic detection of "this was
a password field" at record time - swapping in the placeholder is a manual edit,
the same way reordering selector candidates by hand already is.

Selector candidates are ranked by **robustness, not specificity**. `li.card` is preferred
over `li.card.sc-9f8a1b`, because a build-generated hash changes on every deploy. Editing
the order by hand is a legitimate way to harden a flow.

An `extract` step never fails the run: if none of its candidates resolve on a given entry,
that field is written as `null` for that row rather than aborting. `play`/`verify` collect
one row per foreach iteration and write them to `sites/<id>/output.csv` by default
(`--out <path>` to choose the path/format; `.json` writes a JSON array instead) — only if
at least one field was tagged anywhere in the flow.

Each secret must also be approved in `~/.omnihop/security.json` (or `--security=<path>`)
before it is typed anywhere; see "Passwords and other secrets" in the main README. An
unapproved name, or a page or field the approval does not cover, exits `16`. Secrets are
typed only into `http`/`https` pages.

### Pages a flow may visit

`startUrl`, `navigate` steps, `opensDetail` links and redirects may lead to `http`,
`https` or `about:blank`. A `file:` `startUrl` needs `"allowFileUrls": true` in the
approvals file, and only a local page may lead to another local page. An `opensDetail`
target with no link address, or a `javascript:` one, is clicked in place. Anything else
ends the run with exit `16`, even inside a loop. `flow.json` may not contain a `security`
key.

### Accumulating rows across runs: `output.mode`

By default (`output.mode: "overwrite"`, unchanged from before) `output.csv`/`.json` is
replaced wholesale by each run's rows — a scheduled daily run only ever shows what the
*most recent* run scraped. Set `output.mode: "append"` in `omnihop.config.json` (or a
site's own `flow.config`) to accumulate instead: every run's rows are appended to
`sites/<id>/output.records.jsonl` (the durable source of truth, independent of wherever
`--out`/`output.path` points), and `output.csv`/`.json` is rewritten as the full
accumulated set on every run.

`output.dedupeKey` (an array of `extract` field names, e.g. `["Title", "URL"]`) tells
append mode which rows are "the same item" across runs — a later run's row with a
matching key **replaces** the earlier one (the freshest scrape wins), instead of piling
up near-duplicates for a listing that's simply still there. With no `dedupeKey`, dedupe
falls back to exact whole-row equality: identical rows collapse, anything that changed
is kept as an additional row.