// The "Wait" button in a real browser: button -> panel -> pick -> waitFor in flow.json,
// with none of the toolbar's own clicks leaking into the flow.
const { security } = require('./helpers/file-policy');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

const { recordSite } = require('../src/record');
const { MARKER_PREFIX } = require('../src/constants');

const PAGE_URL = pathToFileURL(path.join(__dirname, 'fixtures', 'wait', 'index.html')).href;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihop-wait-test-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function record(siteId, drive) {
  return recordSite({
    security,
    siteId,
    url: PAGE_URL,
    headless: true,
    viewport: { width: 1280, height: 900 },
    sitesDir: path.join(tmp, 'sites'),
    userDataDir: fs.mkdtempSync(path.join(tmp, 'profile-')),
    drive,
  });
}

const marker = (page, meaning) => page.getByRole('button', { name: MARKER_PREFIX + meaning, exact: true });
async function clickCenter(page, locator) {
  const box = await locator.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}
// The recorder reports actions asynchronously; give it a beat after the last one.
const settle = (page) => page.waitForTimeout(300);

async function matches(selector) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(PAGE_URL);
    return await page.locator(selector).count();
  } finally {
    await browser.close();
  }
}

test('Wait defaults to "appears" with 30 seconds and a selector page.locator can use', async () => {
  const { flow } = await record('wait_default', async (page) => {
    await page.locator('#load').click();
    await marker(page, 'ui:wait-toggle').click();
    await marker(page, 'wait:pick').click();
    await clickCenter(page, page.locator('#results li.card').nth(1));
    await settle(page);
  });

  assert.strictEqual(flow.steps.length, 1, JSON.stringify(flow.steps));
  const { waitFor } = flow.steps[0];
  assert.strictEqual(waitFor.state, 'visible');
  assert.strictEqual(waitFor.timeoutMs, 30000);
  assert.strictEqual(await matches(waitFor.selector), 1, waitFor.selector);
  assert.ok(!JSON.stringify(flow).includes(MARKER_PREFIX));
});

test('"disappears" with a typed timeout; panel clicks and typing never become steps', async () => {
  const { flow } = await record('wait_hidden', async (page) => {
    await page.locator('#load').click();
    await marker(page, 'ui:wait-toggle').click();
    await page.locator(`select[aria-label="${MARKER_PREFIX}ui:wait-state"]`).selectOption('hidden');
    const input = page.locator(`input[aria-label="${MARKER_PREFIX}ui:wait-timeout"]`);
    await input.click();
    await input.fill('5');
    await input.press('Tab');
    // Clicks on the panel's own text and padding - not on any control.
    await page.locator('[data-pr="wait-label"]').click();
    await page.locator('[data-pr="wait"]').click({ position: { x: 2, y: 2 } });
    await marker(page, 'wait:pick').click();
    await clickCenter(page, page.locator('#spinner'));
    await settle(page);
  });

  assert.strictEqual(flow.steps.length, 1, JSON.stringify(flow.steps));
  assert.deepStrictEqual(flow.steps[0].waitFor, { selector: 'div#spinner', state: 'hidden', timeoutMs: 5000 });
});

test('an invalid timeout disables "Pick element"', async () => {
  await record('wait_invalid', async (page) => {
    await marker(page, 'ui:wait-toggle').click();
    const input = page.locator(`input[aria-label="${MARKER_PREFIX}ui:wait-timeout"]`);
    for (const value of ['', '0', '-3']) {
      await input.fill(value);
      assert.strictEqual(await marker(page, 'wait:pick').isDisabled(), true, `"${value}" should be rejected`);
    }
    await input.fill('2.5');
    assert.strictEqual(await marker(page, 'wait:pick').isDisabled(), false);
  });
});

test('Wait with nothing recorded before it does not crash or leave anything behind', async () => {
  const { flow, warnings } = await record('wait_first', async (page) => {
    await marker(page, 'ui:wait-toggle').click();
    await marker(page, 'wait:pick').click();
    await settle(page);
  });
  assert.strictEqual(flow.steps.length, 0);
  assert.deepStrictEqual(warnings, []);
});

test('closing the panel abandons the pick, so a later wait lands on the right step', async () => {
  const { flow, warnings } = await record('wait_abandon', async (page) => {
    await page.locator('#load').click();
    await marker(page, 'ui:wait-toggle').click();
    await marker(page, 'wait:pick').click();
    await marker(page, 'ui:wait-toggle').click(); // close: the page is clickable again
    await page.locator('#results a').first().click();
    await marker(page, 'ui:wait-toggle').click();
    await marker(page, 'wait:pick').click();
    await clickCenter(page, page.locator('h1'));
    await settle(page);
  });
  assert.strictEqual(flow.steps.length, 2, JSON.stringify(flow.steps));
  assert.strictEqual(flow.steps[0].waitFor, undefined);
  assert.ok(flow.steps[1].waitFor);
  assert.deepStrictEqual(warnings, []);
});

test('only one of the Check and Wait panels is open at a time', async () => {
  await record('wait_panels', async (page) => {
    const hidden = (name) => page.evaluate((n) => document.getElementById('playright-overlay')
      .shadowRoot.querySelector(`[data-pr="${n}"]`).hidden, name);
    await marker(page, 'ui:assert-toggle').click();
    await marker(page, 'ui:wait-toggle').click();
    assert.deepStrictEqual([await hidden('assert'), await hidden('wait')], [true, false]);
    await marker(page, 'ui:assert-toggle').click();
    assert.deepStrictEqual([await hidden('assert'), await hidden('wait')], [false, true]);
  });
});

test('"a set time" and Scroll are saved from the toolbar without picking anything', async () => {
  const { flow } = await record('wait_pause', async (page) => {
    await marker(page, 'ui:wait-toggle').click();
    await page.locator(`select[aria-label="${MARKER_PREFIX}ui:wait-state"]`).selectOption('pause');
    await page.locator(`input[aria-label="${MARKER_PREFIX}ui:wait-amount"]`).fill('1.5');
    await marker(page, 'wait:pick').click();
    await marker(page, 'ui:scroll-toggle').click();
    await marker(page, 'scroll:pick').click();
    await settle(page);
    await page.locator('#load').click();
    // The panel is still open from above.
    await page.locator(`select[aria-label="${MARKER_PREFIX}ui:scroll-to"]`).selectOption('element');
    await marker(page, 'scroll:pick').click();
    await clickCenter(page, page.locator('#load'));
    await settle(page);
  });

  assert.deepStrictEqual(flow.steps.map((s) => s.kind), ['wait', 'scroll', 'action', 'scroll'], JSON.stringify(flow.steps));
  assert.strictEqual(flow.steps[0].ms, 1500);
  assert.strictEqual(flow.steps[1].to, 'bottom');
  assert.strictEqual(flow.steps[3].to, 'element');
  assert.strictEqual(await matches(flow.steps[3].selectors[0]), 1);
  assert.ok(!JSON.stringify(flow).includes(MARKER_PREFIX));
});
