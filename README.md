# omnihop

Record a browser task once, then replay it on a schedule.

You click through a website in a real browser window and mark which parts repeat. omnihop
saves what you did to a file called `flow.json`. Replaying that file needs no person and no
AI model: it does the same steps every time and writes the data you picked to CSV or JSON.

It is built mainly for list pages split over several pages, such as search results: go
through every page, visit every item on each page, and optionally open each item.

## Install

You need Node.js 20 or newer (running the tests needs Node.js 21 or newer).

```bash
npm install
npx playwright install chromium
npm link          # optional: makes the `omnihop` command available
```

Without `npm link`, use `node src/cli.js <command>` wherever this page says
`omnihop <command>`. `record`, `verify`, `play`, `emit`, `list` and `run` also have npm
scripts, for example `npm run play -- --id=example`.

## Quick start

```bash
omnihop record --id=example --url="https://example.com/search?category=electronics"
omnihop verify --id=example   # replay in a visible browser and report on every step
omnihop play   --id=example   # replay in the background; this is what you schedule
omnihop list                  # see everything you have recorded
```

`--id` is a name you choose. Everything for that recording is kept in `sites/<id>/`.

## Recording

`record` opens a browser with a small toolbar. Use the website as usual, press the toolbar
buttons where needed, and close the window when you are done. omnihop then replays the
recording once to check that it works.

| Button | What it does | How to use it |
|---|---|---|
| **Repeat pages** | Runs some steps once per page | Press it, do the steps for one page, end with the click that goes to the next page, press it again |
| **For each item** | Runs some steps once per item in a list | Press it, click the whole list, click one item in it, do the steps for one item, press it again |
| **Check** | Makes a replay fail if the page looks wrong | Choose what to check, press **Pick element**, click the element. A URL check has a **Use this URL** button instead |
| **Wait** | Pauses a replay until something appears or disappears | Do a step, press **Wait**, choose "appears" or "disappears" and a time limit (30 seconds unless you change it, at most 600), press **Pick element**, click the element |

The toolbar starts in the top-right corner. The gear button moves it to any corner and
switches it between vertical and horizontal. You can also drag it by its handle. All
buttons work from the keyboard (Tab, then Enter or Space), and key presses on the toolbar
are not recorded. Playwright's own recorder toolbar is hidden while you record.

In logs, code and `flow.json`, **Repeat pages** is called `R` or `repeat`, **For each item**
is `F` or `foreach`, **Check** is `assert`, and **Wait** is `waitFor`.

Tips:

- Clicks you make while picking an element are not sent to the website.
- Use the toolbar buttons, not keyboard letters. Typing `f` or `r` is recorded as an
  ordinary key press.
- Put **Repeat pages** around **For each item** to go through every item on every page.
- After picking one item, omnihop shows how many items it found. If the number is wrong,
  press **For each item** again straight away, before doing anything else, and start over.
- Do not write selectors by hand while recording. They come from what you click.

### Saving data

While **For each item** is on, a **+ Field** button appears. Press it, type a column name
(for example "Title" or "Price"), press Enter or **Add**, then click that value inside the
current item. Each item becomes one row.

**+ Field** also works for a value that belongs to the page rather than to one item:

- **On an item's own page:** inside **For each item**, open an item, press **+ Field** and click
  the value on that page. Replay reads it from that item's page, once per item.
- **Anywhere else on the page** (a shop name in the header): inside **For each item** the value
  is added to every row.
- **On a page with no list:** press **+ Field** without **For each item** and click the value.
  The page gives one row. With **Repeat pages** on, each page gives one row.

If a field cannot be found for some item, that cell is left empty. Rows that are empty in
every column are dropped. If some items normally lack a field, add `"optional": true` to
its `extract` step in `flow.json`, so that an empty column is not treated as suspect.

### Checks

You can check that an element is there, is not there, or appears more than once; that its
text is exactly or contains some value; that an attribute has a value; or that the page
address is or contains the current one. A failed check fails the run.

### Waits

A wait is attached to the action recorded just before you press **Wait**.

- Do a click or type something first. With no earlier step, the toolbar refuses the wait.
- The toolbar also refuses a wait right after you finish a block. Press it before
  finishing the block, or after your next step.
- A wait pressed at the start of a block, before any step in it, is attached to the step
  before the block and runs once. omnihop warns you.
- The element is looked up on the whole page. If you pick something inside one item,
  omnihop warns you.
- To wait for something to disappear, it must be on screen while you pick it.

### Picking something you cannot click

Some elements are completely covered by what is inside them, such as a table row covered by
its cells. In that case, or when a pick looks doubtful, a small panel opens. Use
**Parent** and **Child** (or the up and down arrow keys) to choose the right level, then
**Use** (or Enter). Escape closes the panel so you can click again. Shift-click opens the
panel for any element.

### Dialogs, downloads, new tabs and menus

These need nothing from you; record as you normally would.

- **Confirm and prompt boxes:** answer them yourself while recording. Replay gives the same
  answer, including in the check that runs right after recording, so a delete you confirmed
  happens again. A box that was not answered during recording is cancelled, with a warning.
- **Downloads:** files downloaded by a replay are saved in `sites/<id>/downloads/`. Like the
  data, they replace the previous ones only when the run passes; otherwise they go to
  `downloads/rejected.<time>/` (`downloads/verify/` for `verify`). A step that downloaded a
  file when recorded fails if nothing downloads. `record` does not keep its test download.
- **Links that open a new tab:** replay opens the address in the same tab. Going back to the
  first tab replays as the browser's Back.
- **Menus that open on hover:** hovering is not recorded, so replay hovers the menu itself
  when the item it has to click is hidden.

- **Window size:** replay uses the size you recorded at, so a page that rearranges itself on
  narrow windows looks the same. A `browser.viewport` setting overrides it.
- **Search boxes with suggestions:** if a suggestion does not appear, replay types the text
  again one key at a time.
- **Boxes, dropdowns and pictures:** picked as a field, they give the typed value, the
  chosen option, or the picture's description. Password boxes are never read.
- **Expired logins:** if an element is missing and the page shows a sign-in form, the error
  says so.
- **Banners and pop-ups:** if something covers a button, the error names it. Record the click
  that closes it and mark that step `"optional": true` if it only sometimes appears.

Recording a site again keeps its tags and settings and saves the earlier flow as
`flow.previous.json`. A recording with no steps changes nothing.

Choosing a file to upload cannot be replayed. The recorder says so as soon as you do it.

### Cancelling

While the toolbar is waiting for you to click an element, press **Escape** to cancel
(twice if the small panel above is open). Pressing another toolbar button or closing the
panel also cancels. The one exception: **Check** and **Wait** will not interrupt an
unfinished **For each item** pick; finish or cancel it first. Pressing **For each item**
again while picking cancels it. The **+ Field** box has its own **Cancel** button.

### Undoing mistakes

There is no undo button.

- A wrong list or item: press **For each item** again before doing anything else. A block
  with no steps is left out.
- **Repeat pages** pressed by mistake: press it again, then delete the empty `repeat` block
  from `flow.json`.
- Any other wrong step: close the window and delete the step from `flow.json`, then run
  `omnihop validate --id=<id>`. Or record again with the same `--id`, which replaces the
  recording.

### If the check after recording fails

`record` replays the new flow once. If a step fails, or only works with a backup selector,
the command exits with `1` and the flow is marked as not verified. Read the report to find
the step. Then edit `flow.json` (for example, move the selector that works to the top of
its list, or delete a stray step) or record again, and run `omnihop verify --id=<id>` until
it passes. `play` still runs an unverified flow, with a warning.

## Commands

| Command | What it does |
|---|---|
| `record --id <id> --url <url>` | Record a new flow, then check it |
| `verify --id <id>` | Replay in a visible browser and report on each step. Does not change the saved site fingerprint |
| `play --id <id>` | Replay for real: write output, check for site changes, set the exit code |
| `accept --id <id>` | Approve the latest data as the new normal after a "data suspect" result |
| `run --all` | Play every recorded site. `--tag <name>` limits it, `--concurrency <n>` runs several at once |
| `list` | List sites with their status and last run. `--porcelain` gives plain tab-separated lines |
| `tag --id <id> --add <name>` | Add a tag (`--remove <name>` removes one) |
| `validate --id <id>` | Check the structure of `flow.json` without opening a browser |
| `emit --id <id>` | Write `flow.js`, a readable copy of the flow. It is never run |
| `init` | Create `omnihop.config.json` plus a commented reference file. `--force` overwrites |
| `config --id <id>` | Show the settings that apply to a site and where they came from |

Common options:

| Option | Meaning |
|---|---|
| `--headless[=true\|false]` | Hide the browser. Default is off for `record` and `verify`, on for `play` unless the site needs a visible browser |
| `--requires-headed[=true\|false]` | `record` and `verify`: say whether the site needs a visible browser instead of testing for it. The choice is remembered |
| `--times <n>` | Override how many times every **Repeat pages** block runs. Values above `repeat.maxTimes` (50) are rejected |
| `--out <path>` | `play` and `verify`: where to write data. A `.json` ending gives JSON, otherwise CSV |
| `--sites-dir <path>` | Where recordings are kept (default `./sites`) |
| `--security=<path>` | Approvals file for secrets and local pages (default `~/.omnihop/security.json`) |
| `--handlers=<file>` | `play`, `verify`, `run`: the file with the functions that `call` steps name. It is code and runs with your full user permissions |
| `--handlers-allow-page` | Give those functions the raw browser page as well |
| `--max-handler-calls <n>` | How many `call` steps one run may execute (default 1000) |
| `--clear-tracking` | `record`: delete cookies and site storage before and after recording. Replay never deletes them |
| `--use-saved-profile` | Use the saved logins for a flow that has no `profileVersion` |
| `--display <auto\|off\|:N>`, `--screen <WxHxD>` | Linux machines without a screen: control the virtual display (Xvfb) |
| `--disable-dev-shm-usage`, `--disable-gpu`, `--no-sandbox` | Extra browser switches for containers. Use `--no-sandbox` only if you must |
| `--log <text\|json>` | Plain log lines, or one JSON object per line |

`omnihop --help` lists everything.

## The flow file

`sites/<id>/flow.json` is the only file that controls a replay. You can edit it by hand;
run `omnihop validate --id=<id>` afterwards. The full format is described in
[sites/_template/README.md](sites/_template/README.md).

Steps can be nested:

- `action`: one click, key press, typed value and so on
- `repeat`: run the steps inside once per page
- `foreach`: run the steps inside once per list item
- `extract`: save one field of the current item
- `assert`: check something on the page
- `if`: run one list of steps or another, depending on the page (written by hand)
- `call`: run one of your own functions (written by hand)

These optional keys control timing on a step:

| Key | Meaning |
|---|---|
| `waitFor` | `{ "selector": "...", "state": "visible", "timeoutMs": 30000 }`. `state` is `visible`, `hidden` or `changed`. The **Wait** button writes `visible` or `hidden`; add `changed` by hand |
| `timeoutMs` | How long to wait for this step's own element, in milliseconds. Must be above 0. Not used on `repeat` |
| `pauseMs` | A fixed pause after this step, in milliseconds |
| `allowNoopAdvance` | On a `repeat`: `true` if the next-page button stays enabled on the last page and does nothing, or is left enabled by an `if` that does not click it |

A misspelt or unknown step key stops `validate` and `play` with a message.

A field step (`extract`) also accepts `"optional": true`: the field may be empty in every
row without making the data suspect.

An `action` step accepts `"optional": true` too, for something that is not always there,
such as a cookie banner: if its element does not appear within 2 seconds (or the step's
`timeoutMs`), the step is skipped with a note. It has no effect on the click that opens or
leaves an item's own page.

### Conditions: `if`

```json
{ "kind": "if",
  "expect": "may-be-false",
  "condition": { "type": "exists", "selector": ".cookie-banner", "timeoutMs": 3000 },
  "then": [ { "kind": "action", "selectors": [".cookie-banner button"], "action": { "name": "click" } } ],
  "else": [] }
```

`type` is `exists`, `not-exists`, `visible`, `text-contains` (needs `value`) or
`url-contains` (needs `value`, no selector). Inside a `foreach`, use `relativeSelectors`, or
`"scope": "item"` with a `selector`, to look at the current item.

A false condition is not an error. A condition that cannot be evaluated is: a bad selector,
a closed or crashed page, or a page that never stops loading fails the step. Replay waits
until the page is quiet, then up to `timeoutMs` (3000) before answering false, so each false
answer costs that long; lower it for a check made on every item.

Run records list how often each branch ran, and `verify` names the branches it never went
down.

A branch that stops being taken loses data without any step failing, so `play` compares each
`if` with the last good run and marks the data suspect (exit `15`) when:

- a branch that ran then runs zero times now;
- a branch that holds a list (`foreach` or `repeat`) is skipped more often than it was;
- a field that had data then never appears now.

If a condition is really only true now and then, add `"expect": "may-be-false"` to that `if`:
it is not judged, and fields only it extracts may stop appearing. `"expect": "usually-true"`
warns on each false answer, fails a run (in `verify` too) where it was false every time, and
does not mind an unused `else`.

A next-page click inside an `if` must run while the next-page button is enabled. If the `if`
skips it then, the run fails (the page did not turn) unless the `repeat` says
`"allowNoopAdvance": true`. `verify` also fails when such a click never ran at all.

### Your own code: `call`

```json
{ "kind": "call", "handler": "notify", "args": { "channel": "jobs" }, "timeoutMs": 30000 }
```

```js
// handlers.js - run with: omnihop play --id=example --handlers=./handlers.js
module.exports = {
  async notify(ctx, args) {
    const title = await ctx.text('h1');
    return { channel: args.channel, title, row: ctx.fields };
  },
};
```

`flow.json` only names a handler. The code comes from `--handlers=<file>` (or the `handlers`
library option) and from nowhere else: not from the flow, a settings file or the
environment. **A handlers file runs with your full user permissions**, so use only one you
trust. Every name a flow calls is checked before the browser opens.

A handler receives `(ctx, args)`. `ctx` has `fields` (the current item's fields so far),
`args`, `path`, `url()`, `text(selector)` and `count(selector)`. The selectors are relative
to the page, or to the item with `"scope": "item"`. `ctx.page`, the raw Playwright page, is
there only with `--handlers-allow-page`. `args` is passed as written; `{{env:NAME}}` is not
substituted, so read `process.env` in the handler.

A handler that throws or takes longer than `timeoutMs` (30000) ends the run with exit code
`17`, and nothing is published. So does going over the limit of 1000 calls per run. A
handler that timed out cannot be stopped, only abandoned: the command ends the process a
few seconds after the run. Secrets that omnihop knows about are redacted from what the
helpers return and from the handler's return value and errors, but not from anything the
handler prints or sends itself.

### Passwords and other secrets

Everything you type while recording, passwords included, is saved in `flow.json` and in
`last-recording.actions.json` as plain text. For a typed value you want to keep out of the
file, replace it in `flow.json` with `{{env:NAME}}`. At replay time the value is read from
the environment variable `NAME`, and the run stops early if it is missing. The raw
recording file still holds the original text: delete it once you no longer need it, or keep
it private. `record` lists the steps that typed a password.

`flow.js`, the readable copy, shows `********` instead of a literal password, and is
rewritten by `verify`, `play` and `emit`. A password field is recognised when it is
recorded; for older recordings and hand-written steps, by its selector.

A flow file alone cannot decide where a secret is sent. Each secret must also be approved,
in `~/.omnihop/security.json` or in a file given with `--security=<path>`:

```json
{
  "env": {
    "NAME": [
      "https://example.com",
      { "origin": "https://login.example.org", "anyField": true }
    ]
  },
  "allowFileUrls": false
}
```

- A plain address allows the secret to be typed only into password fields on that site.
- `{ "origin": ..., "anyField": true }` allows any field on that site.
- When a flow uses a secret that is not approved for any site, the refusal prints one
  complete object to paste, keeping the approvals you already have. Its site is a guess
  taken from `startUrl`, so check it.
- Local `file:` pages work only if `allowFileUrls` is `true` and the flow's `startUrl` is
  also a `file:` address.

- An address is exactly scheme, host and optional port. A subdomain, or `http` instead of
  `https`, is a different address. A field inside a frame needs the frame's address and the
  address of every page around it.
- The approvals file is the only source. `omnihop.config.json` and `flow.json` may not set
  `security`. `--security=<path>` replaces `~/.omnihop/security.json`; the two are not
  merged.

`record`, `verify` and `play` check a flow before opening a browser, and `validate`
reports the same problems. Replay also checks every page it is sent to (`startUrl`,
`navigate` steps, links that open an item's page, and where redirects end): only `http`,
`https`, `about:blank` and, with the opt-in, `file:`. Anything refused ends the run with
exit code `16` and writes no data.

Once a secret has been typed, omnihop replaces it with `[redacted:NAME]` in saved rows,
reports, messages and logs, in the usual encodings and in any letter case, and no longer
saves failure screenshots or HTML. The run says how many cells were replaced, and warns
about a secret shorter than 6 characters, which also matches ordinary text. A flow that uses secrets and replays with a saved browser profile is
treated that way from the start. This cannot catch every form a website might turn a value
into, so only approve sites you trust.

### Upgrading an older setup

- **`{{env:NAME}}` placeholders** need an approval before the next scheduled run; without
  one, `play` exits `16`. Add each name with the sites that may receive it. A field that is
  not a password field (a user name, for example) needs the `anyField` form.
- **Flows that open `file:` pages** need `"allowFileUrls": true`. This also applies to
  `record --url=file://...`.
- **`data:` and other non-web addresses** are no longer opened.
- Secrets are no longer typed into `file:` pages at all; serve such a page over `http`.
- A refused `flow.json` or `omnihop.config.json` setting now exits `16` instead of `1`.

Flows that only visit `http` and `https` pages and use no placeholders need no change.

## How replay stays reliable

- Each step keeps several ways to find its element, best first. If the first fails, the
  next is tried and a warning is logged. That warning is often the first sign that the
  website changed.
- A saved field prefers a selector that matches exactly one element. One that goes by
  position (such as `span:nth-child(2)` or a bare `span`) is used as a fallback only when
  nothing else matched, and makes the data suspect (see below).
- Elements that are clicked or typed into must be visible.
- After each action, replay waits until the page has stopped loading and changing. Lists are
  read once they stop changing and are not just "Loading..." rows, and a blank field is
  given a moment to fill in.
- A new page is recognised by new rows in the list, judged by the fields you extract, so a
  price that keeps updating is not mistaken for a new page. Extract at least one value that
  stays put, such as a name.
- A link that opens an item's own page is opened in a new tab, so the list is not lost.
  Items that change the page without a real link are clicked in the same tab; if the list
  then comes back shorter, the loop stops and the run fails.
- If the next-page button is still enabled but no new rows appear, the run fails. For a
  site whose last button does nothing, add `"allowNoopAdvance": true` to the `repeat`.
  Reaching `times` with more rows available logs a `truncated` warning.
- **Repeat pages** runs 5 times unless you change `times`. It stops sooner when the
  next-page button is missing or disabled, or when a page brings no new items.
- A short random pause follows each real page load.
- Three failed steps in a row stop the run.
- When a step fails inside a loop, a screenshot and the page's HTML are saved in
  `sites/<id>/failures/`.

### Every row, or a failed run

A list is read when it is complete: no loading placeholder or "busy" marker, no data still
being fetched, its row count holding still, and at least as many rows as the page says it
shows ("Showing 1-50 of 200"). If that does not happen in time, the run fails
(`LIST_INCOMPLETE`) with the reason, and the previous good output is kept.

- Rows that appear only when you scroll are scrolled to and read, down or sideways. This
  includes lists that keep just the visible rows on the page: each is collected, and
  scrolled back to before it is clicked. Such a list is gone through twice and both passes
  must agree, so it is slow (a few seconds per hundred rows, more with clicks). If its rows
  look alike and their order cannot be proven, the run fails.
- A list that only collects fields is captured in one step, so a table that re-sorts while
  being read cannot lose rows or mix up their values. With clicks for each item, each item
  is found again by its text before every step; if it is gone, the run fails.
- A paginated list with a page, other than the last, smaller than its biggest page fails
  (`short-page`).

If one of these checks does not suit a site, switch it off on that `foreach` in
`flow.json`: `"statedCount": "ignore"`, `"scroll": false` or `"shortPages": "allow"`.

**What cannot be detected:** rows a page adds later by a timer alone, with nothing being
fetched, no stated count and no "busy" marker. For such a page, use the toolbar's **Wait**:
a set time, or "at least N items", which fails the run if they never arrive. A data request still open after
`timeouts.settleMs` is treated as a long poll and no longer waited for.

A page that fails to load because of the network, or answers 429, 502, 503 or 504, is tried
up to three times, with a `page-retry` warning.

## What it does not do yet

- Read lists or fields inside embedded frames, or upload files.

`test/use-cases.test.js` lists the site patterns that are tested.

## Checking data and calling your code

- **Check** makes a replay fail when the page, or a saved value, is not as expected. While
  **For each item** is on, it applies to every item: pick an element inside the item, or
  choose "A saved field of this item" (is not empty, is a number, more than, matches...).
  "If it fails" can also be **only warn** or **leave this item out**.
- **Function** calls your own function at that point, and a check can call one when it
  fails. Only the name is saved in the flow; the code comes from `--handlers=<file>`:

```js
module.exports = {
  notify: async (ctx, args) => console.log(ctx.fields, args.failure),
};
```

```bash
omnihop record --id=shop --url="<url>" --handlers=my-functions.js
omnihop play --id=shop --handlers=my-functions.js
```

## Output files

By default, data goes to `sites/<id>/output.csv`. Nothing is written if the flow saves no
fields or finds no rows.

| File | When it is written |
|---|---|
| `<name>.<ext>` | The good output of a `play` run |
| `<name>.rejected.<ext>` | Data from a failed run, kept for inspection. The previous good output stays as it was |
| `<name>.verify.<ext>` | Data from `verify`, so that checking a flow never replaces real output |

With `output.mode` set to `append`, rows from every run are collected in
`output.records.jsonl` and the output file shows all of them. Set `output.dedupeKey` to the
field names that identify a row, so a newer copy replaces the older one. A row with a
redacted secret in one of those fields is only replaced by an identical row.

## Detecting problems

**Site changes ("drift").** After each `play`, omnihop counts how many elements the loops
and the next-page button match, and compares that with the last good run. If something that
matched before now matches nothing, or no items were processed, the run is `BROKEN`. A drop
of more than half is a warning. A broken run does not replace the saved counts, so it keeps
failing until fixed. Every run is also logged in `history.jsonl`.

**Suspect data.** A run is marked "data suspect" (exit `15`) when:

- a field that is not marked optional is empty in every row, or empty far more often than
  before;
- the number of rows drops by more than `quality.maxRowDropRatio` (default `0.5`, so more
  than half) against the last accepted run or the recent ones. Any smaller drop is a
  warning;
- the number of pages (repeat iterations) drops by more than
  `quality.maxIterationDropRatio` (default `0.25`; `1` turns this off);
- a field was read by a fallback that goes by position, by a fallback on some rows while
  not found on others, or from a selector matching several elements that read differently;
- an `if` stopped taking a branch (see [Conditions](#conditions-if)).

Pages and branches are compared only between runs with the same `--times`. The previous good
output is kept. If the new result is correct, run `omnihop accept --id=<id>` to approve it as
the new baseline.

## Exit codes

Scheduled jobs can act on the exit code of `play` without reading the log.

| Code | Meaning |
|-----:|---|
| `0` | Success |
| `1` | The command could not run or stopped on an error (for example, no flow, bad settings, an unset secret variable) |
| `10` | The drift check says `BROKEN` |
| `11` | A step could not find its element |
| `12` | The run did nothing |
| `13` | A step failed (for example a `waitFor` timeout or a page that did not turn), or the run was stopped early |
| `14` | A check (`assert`) failed |
| `15` | Data suspect: missing or doubtful data (see [Detecting problems](#detecting-problems)). The previous good output is kept; `omnihop accept --id=<id>` approves a new baseline |
| `16` | The security policy refused a page, a secret or a setting, or the approvals file is invalid. Nothing is published. Every command can exit with this |
| `17` | A `call` step's handler failed or timed out, left an error nothing caught, or the call limit was reached. The run stops and nothing is published (an error arriving after the run ended only sets the exit code) |

`16` comes before all others: it ends the run at once. `run --all` shows it per site and
itself exits `1`.

When several of `10` to `15` and `17` apply, the first in this order is used: `10`, `11`,
`14`, `17`, `15`, `13`, `12`. A step that fails outside every loop ends the run and is reported with
the same codes.

`verify` exits with `0` (passed) or `1` (not passed). It passes only if every step works
using its first choice of selector. `play` warns when a flow has never passed.

## Settings

Settings are applied in this order, and later ones win:

1. Built-in defaults, then your `~/.omnihop/config.json`
2. `omnihop.config.json` (searched for in the current folder, then the folders above it)
3. Environment variables
4. The `config` object inside a site's `flow.json`
5. Command-line options
6. Keys on an individual step

A `flow.json` or a project's `omnihop.config.json` may come from someone else, so some
settings are refused there:

| Setting | `flow.json` | `omnihop.config.json` |
|---|---|---|
| `browser.executablePath`, `browser.channel`, `browser.args`, `browser.proxy`, `profile.dir`, `profile.reuseForUnstamped` | refused | refused |
| `sitesDir`, `output.path`, `profile.clearTracking` | refused | allowed |
| `profile.persist` | only `false` | allowed |

Put the refused ones in your own `~/.omnihop/config.json` (it holds `browser` and
`profile` settings, and applies under the project file), in an environment variable, on
the command line where an option exists, or in library options. This also applies to a
config file named with `REPLAYRIGHT_CONFIG_PATH`. A path may start with `~`; a relative
one is resolved against `~/.omnihop` in the user file and against the current folder
elsewhere.

Each setting has one environment variable, made from its name: `timeouts.settleMs` becomes
`REPLAYRIGHT_TIMEOUTS_SETTLE_MS`. `REPLAYRIGHT_CONFIG_PATH` points to a specific config
file.

| Setting | Default | Meaning |
|---|---|---|
| `sitesDir` | `./sites` | Where recordings are kept |
| `timeouts.resolveWaitMs` | `8000` | How long to wait for an element to be found |
| `timeouts.settleMs` | `10000` | How long to wait for a list to change or stop changing |
| `timeouts.quietMs` | `500` | How long a page that is loading data must stay quiet to count as settled (changes without loading need less) |
| `timeouts.runMs` | `3600000` | The longest one replay may take before it is stopped (exit `13`, nothing published); `0` for no limit |
| `timeouts.probeMs` | `10000` | Time limit for the test of whether a site needs a visible browser |
| `delays.minMs`, `delays.maxMs` | `500`, `1500` | Range of the random pause between page loads |
| `repeat.defaultTimes` | `5` | Repeat count for blocks that do not set `times` |
| `repeat.maxTimes` | `50` | Highest repeat count allowed |
| `output.path` | `sites/{id}/output.csv` | Where data goes; `{id}` is the site name |
| `output.format` | `auto` | `auto` (from the file ending), `csv` or `json` |
| `output.mode` | `overwrite` | `overwrite` or `append` |
| `output.dedupeKey` | none | Field names that identify a row in `append` mode |
| `quality.strict` | `true` | Strict data quality checking |
| `quality.maxRowDropRatio` | `0.5` | Row drop that makes data suspect |
| `quality.maxIterationDropRatio` | `0.25` | Drop in pages read that makes data suspect |
| `browser.executablePath` | none | Run another Chromium-based browser, such as Brave |
| `browser.channel` | none | A Playwright browser channel, such as `msedge` |
| `browser.args` | `[]` | Extra browser switches |
| `browser.viewport` | none | `{ "width": 1280, "height": 720 }` |
| `browser.userAgent`, `browser.locale`, `browser.timezoneId` | none | What the browser tells the website |
| `browser.proxy` | none | `{ "server": "http://host:port", "username": "...", "password": "..." }` |
| `display.mode`, `display.screen` | `auto`, `1920x1080x24` | Virtual display on Linux |
| `profile.persist` | `true` | Keep logins and cookies between runs |
| `profile.clearTracking` | `false` | Recording only: delete cookies and storage before and after |
| `profile.dir` | none | Folder to use as the browser profile |
| `profile.reuseForUnstamped` | `false` | Use the saved profile for flows recorded without one |
| `log.format` | `text` | `text` or `json` |

## Browser and logins

`record`, `verify` and `play` open the same saved browser profile for a site, kept in
`~/.omnihop/profiles/<id>`. Log in or close a cookie banner while recording, and the
replay starts that way. The folder holds your session cookies, so treat it like a
password. Profiles from older versions (in the system's temporary folder) are moved there
the first time they are used.

- A newly recorded flow is marked with `profileVersion`, which lets replay use the saved
  profile. A flow without it (recorded before this, or with `profile.persist` off)
  replays in a fresh browser. omnihop says so when there is a saved profile, or the flow
  types into a form. To use the saved profile anyway, record it again, pass
  `--use-saved-profile`, or set `profile.reuseForUnstamped`.
- The check right after recording runs on a temporary copy of the profile as it was
  before you started, so the steps that log in or close a banner still work there.
- On later replays you are already logged in, so those steps may find nothing. After that
  check, `record` opens the start page with a copy of the saved profile and lists the steps
  that will fail there (only those before the first step it still finds). Add
  `"optional": true` to them in `flow.json`; omnihop does not do it for you, because a
  skipped login step is only a warning. Or set `"profile": { "persist": false }` in
  `omnihop.config.json` or `~/.omnihop/config.json`.
- Cookies that a website sets to expire when the browser closes are not kept.
- `--clear-tracking` and `profile.clearTracking` apply to recording only. A replay never
  deletes your logins. Only a folder omnihop created (or an empty one) is ever wiped, and
  the log says what was removed.
- Only one run can use a profile at a time. A second one stops with a message saying which
  process holds it. A run that was killed on another machine or container keeps its lock
  for 24 hours unless you delete the lock file.
- A site's profile belongs to one recordings folder. Another folder using the same id is
  refused; after moving a project, delete `omnihop-profile.json` in the profile to hand it
  over. Ids that differ only by upper and lower case cannot both have a profile.
- To use Brave, set `browser.executablePath` (on macOS,
  `/Applications/Brave Browser.app/Contents/MacOS/Brave Browser`) in
  `~/.omnihop/config.json`. A profile can only be reopened by the browser that created it.
- Runs with a saved profile use the full Chromium that `npx playwright install chromium`
  installs, hidden or visible. A hidden browser still calls itself `HeadlessChrome`; if a
  website drops the login because of that, set `browser.userAgent`.

## Not supported yet

- **File uploads** cannot be replayed.
- **New tabs** are followed by opening their address in place, so a tab that only works when
  opened by the page itself (a form sent into a new tab, a pop-up written by script) does not
  replay. Tabs you open yourself, and new tabs opened by a click inside "For each item" other
  than the item's own page, are not supported.
- **Pop-up dialogs that block the page** (an HTML `<dialog>` opened as modal) also block the
  omnihop toolbar. Close the dialog to use the toolbar again; you cannot pick elements
  inside an open modal dialog.
- Playwright's own recording inspector and toolbar are not shown; the omnihop toolbar
  gives the feedback instead.

## Running on a schedule

Stopping a `play` (Ctrl+C or `kill`) ends it at once with exit code 130 or 143 and leaves the
previous output as it was.

Run `play` from cron or any job runner and act on the exit code:

```bash
0 3 * * * cd /path/to/omnihop && node src/cli.js play --id=example
```

A `Dockerfile` based on Playwright's image is included. It runs as a non-root user and
copies the program and `sites/` into the image:

```bash
docker build -t omnihop:latest .
docker run --rm -v "$PWD/sites:/app/sites" omnihop:latest play --id=example
```

The mounted folder must be writable by the container's user, so that output and history
survive the container. Saved logins live in `~/.omnihop/profiles` inside the container;
mount that folder too if replays need them.

## Using it from Node

`require('omnihop')` provides `record`, `verify`, `play`, `list` and `loadFlow` as async
functions that return data. `record`, `verify` and `play` read approvals from
`~/.omnihop/security.json`, from `securityFile: '<path>'`, or from a `security` object with
the same shape (not both). A refusal rejects with an error named `PolicyError`.

For flows with `call` steps, `verify` and `play` take `handlers: { name: fn }`,
`handlersAllowPage` and `maxHandlerCalls`. A handler that is still running after its
timeout is not stopped; ending the process is up to your program.

## How it works

```
record.js  ->  ir.js  ->  flow.json  ->  interpret.js
```

Recording uses Playwright's built-in recorder (started with `recorderMode: 'api'`), which
reports each action together with a selector based on what the element is, such as its
role and name. Selectors based on an element's position on the page are mainly backups.

Information reaches omnihop in three ways:

1. **Actions**, in the order they happened.
2. **Toolbar presses.** A press is itself a recorded action, labelled with a hidden name
   starting `playright:`, so its place in the order is exact. These names must never
   change, because old recordings contain them.
3. **Picked elements** (list, item, field, check, wait), sent separately by the page and
   matched to the actions.

| Path | Contents |
|---|---|
| `src/record.js` | Runs the recording session |
| `src/browser.js`, `src/profile.js` | Starts the browser and manages saved profiles |
| `src/ui/`, `src/ui-bundle.js` | The toolbar and element picker that run inside the page |
| `src/ir.js` | Turns the recording into `flow.json` |
| `src/interpret.js` | Replays `flow.json` |
| `src/candidates.js` | Finds elements from the ranked selector lists |
| `src/condition.js`, `src/handlers.js` | `if` conditions and `call` handlers |
| `src/steps.js` | Walks nested steps |
| `src/generalize.js` | Turns one item's selector into one that matches all items |
| `src/verify.js` | Decides whether a flow is safe to schedule |
| `src/drift.js` | Detects site changes |
| `src/output.js` | Writes CSV and JSON |
| `src/config.js` | Settings |
| `src/security.js`, `src/policy.js`, `src/secrets.js` | What replay may visit and type, and redaction |
| `src/emit.js` | Writes the readable `flow.js` |
| `src/saved-profile.js` | After recording, finds the steps a saved login would break |

Files kept for each site in `sites/<id>/`: `flow.json`, `flow.js`,
`last-recording.actions.json` (the raw recording), `fingerprint.json` and `history.jsonl`
(drift), `runs/` (one report per run), `failures/`, and the output files.

## Development

```bash
npm test
```

The tests use local pages in `test/fixtures/`. omnihop depends on an internal Playwright
function (`context._enableRecorder`), checked against Playwright 1.62.1. After upgrading
Playwright, run the tests before trusting new recordings.
