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

Five step kinds, nestable:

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
  "parentSelectors": ["..."],        // must resolve to exactly one container
  "itemSelectors": ["..."],          // ranked; candidates are verified by counting at record time
  "expectedCount": 20,               // what was seen while recording; a mismatch warns
  "body": [ ... ] }

{ "kind": "extract",                 // only ever appears directly inside a foreach's body
  "key": "Title",                    // whatever label you typed into "+ Field"
  "relativeSelectors": ["..."] }     // relative to the current entry; "" means the entry itself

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

The toolbar's **Wait** button adds a `visible` or `hidden` `waitFor` to the action step
recorded just before it; `changed` is written by hand. An `extract` step accepts
`"optional": true` when the field may be empty in every row without making the data
suspect. An `action` step accepts `"optional": true` when its target may be absent: it
waits up to 2 seconds (or the step's `timeoutMs`) and is then skipped with an
`optional-skipped` warning (its `waitFor`/`pauseMs` are skipped too). It is ignored on
steps with `opensDetail` or `returnsToList`.

A misspelt or unknown step key (`timeoutMS`, `waitfor`) is an error, in `validate` and
before a run starts. So are a `timeoutMs` of `0`, a negative or non-numeric duration, and
`timeoutMs` on a `repeat` (use `settle.timeoutMs`).

### What replay waits for by itself

- **After an action**, until the requests it started have finished and the content has
  stopped changing. How long "stopped" is depends on what is happening: `timeouts.quietMs`
  (500) when the page is fetching data, 150ms for a change with no request behind it, and
  about 20ms inside one list item, where only that item is watched. An action with no
  visible effect costs 20-100ms. The wait is bounded by `timeouts.settleMs` and only warns
  (`quiet-timeout`); after the first such timeout, later iterations of that step barely
  wait.
- **Before reading a list**, until its row count and values hold still (or the count alone,
  three times as long, for live data) and it is not blank or "Loading..." rows. A list
  with fewer rows than `expectedCount` - or, when that is absent, than the previous page -
  must hold for three times `quietMs`, so set `expectedCount` for lists that fill in
  slowly. Running out of time warns (`list-unsteady`).
- **Before reading a field**, up to 2s for blank text to fill in the first time; later
  rows get up to 400ms (always after an action on that row, otherwise within a 2s budget
  per field per list), so a legitimately empty column stays cheap.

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

### Assertions

An `assert` step is the opposite of `extract`'s failure policy: where a missing field
just writes `null` and warns, a failed assertion always fails the run, distinctly - `play`
exits `14` (`src/constants.js#EXIT_CODE.ASSERT_FAILED`) when at least one `assert` step
failed, separate from `11` (an action's own selector vanished - the site changed) and `10`
(drift). This is the way to tell "the site rendered fine but the data looks wrong" apart
from "the site changed" in a scheduled job.

`assert` steps can be added at record time via the overlay's **A** button (pick a target,
then choose the check from the dropdown - "found"/"not found"/"multiple found" are just
friendlier names for `count` `gte 1`/`eq 0`/`gt 1`), or hand-authored directly into
`flow.json` the same way a `fill` step's secret placeholder is hand-edited in - both
produce the identical step shape. A `count` check is intentionally limited to a single
selector rather than a ranked/fallback list, because "0 matches" is often the whole point
of the check (e.g. asserting a banner is gone) - `candidates.resolve()`'s fallback logic
treats a zero-match candidate as something to fall back past, which would be wrong here.
`omnihop validate` checks an `assert` step's shape the same way it checks the other
four kinds.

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