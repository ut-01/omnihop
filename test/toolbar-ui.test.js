// Toolbar labels and layout: visible plain-language button text, unchanged markers, and a
// toolbar that stays usable in both orientations at every corner.
const { security } = require('./helpers/file-policy');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { recordSite } = require('../src/record');
const { MARKER_PREFIX } = require('../src/constants');

const PAGE_URL = pathToFileURL(path.join(__dirname, 'fixtures', 'wait', 'index.html')).href;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihop-toolbar-test-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function record(siteId, viewport, drive) {
  return recordSite({
    security,
    siteId,
    url: PAGE_URL,
    headless: true,
    viewport,
    sitesDir: path.join(tmp, 'sites'),
    userDataDir: fs.mkdtempSync(path.join(tmp, 'profile-')),
    drive,
  });
}

const BUTTONS = [
  ['r-btn', 'Repeat pages', 'R:start'],
  ['f-btn', 'For each item', 'F:arm'],
  ['a-btn', 'Check', 'ui:assert-toggle'],
  ['w-btn', 'Wait', 'ui:wait-toggle'],
];

const inspect = (page) => page.evaluate(() => {
  const root = document.getElementById('playright-overlay').shadowRoot;
  return Array.from(root.querySelectorAll('.pr-row button')).map((b) => ({
    id: b.dataset.pr,
    text: b.innerText.replace(/\s+/g, ' ').trim(),
    label: b.getAttribute('aria-label'),
    title: b.title,
  }));
});

test('buttons show plain-language text and keep their playright: markers', async () => {
  await record('toolbar_labels', { width: 1280, height: 900 }, async (page) => {
    const byId = Object.fromEntries((await inspect(page)).map((b) => [b.id, b]));
    for (const [id, text, meaning] of BUTTONS) {
      assert.ok(byId[id], `${id} missing`);
      assert.ok(byId[id].text.endsWith(text), `${id} shows "${byId[id].text}", wanted "${text}"`);
      assert.doesNotMatch(byId[id].text, /(^| )[RFAW]( |$)/);
      assert.strictEqual(byId[id].label, MARKER_PREFIX + meaning);
      assert.doesNotMatch(byId[id].title, /\bArm\b|\([RFA]\)|assert/i);
    }
    const settings = byId['settings-btn'];
    assert.strictEqual(settings.text, '⚙', `gear should appear exactly once, got "${settings.text}"`);
    assert.strictEqual(settings.label, MARKER_PREFIX + 'ui:settings');
  });
});

// Every visible toolbar control is inside the viewport, big enough to press, not
// clipping its own text, and actually the thing under its own centre point.
const audit = (page) => page.evaluate(() => {
  const root = document.getElementById('playright-overlay').shadowRoot;
  const problems = [];
  const controls = Array.from(root.querySelectorAll('button, select, input'))
    .filter((el) => el.getClientRects().length);
  for (const el of controls) {
    const r = el.getBoundingClientRect();
    const name = el.dataset.pr;
    if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) problems.push(`${name} off screen`);
    if (r.width < 14 || r.height < 14) problems.push(`${name} too small`);
    if (el.tagName === 'BUTTON' && el.scrollWidth > el.clientWidth + 1) problems.push(`${name} text clipped`);
    const hit = root.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (hit !== el && !el.contains(hit)) problems.push(`${name} covered`);
  }
  return problems;
});

for (const viewport of [{ width: 1280, height: 800 }, { width: 420, height: 640 }]) {
  test(`toolbar is usable in both orientations at all corners (${viewport.width}x${viewport.height})`, async () => {
    await record(`toolbar_layout_${viewport.width}`, viewport, async (page) => {
      // Playwright's own recorder draws a highlight tooltip over whatever the mouse rests
      // on. It is not part of this toolbar, so rest the mouse on empty page first.
      const rest = async () => {
        await page.mouse.move(viewport.width / 2, viewport.height / 2);
        await page.waitForTimeout(100);
      };
      const press = async (locator) => { await rest(); await locator.click(); };
      const radio = (value) => page.locator(`[data-pr="settings-panel"] input[value="${value}"]`);
      const button = (m) => page.getByRole('button', { name: MARKER_PREFIX + m });
      const problems = [];
      for (const orientation of ['vertical', 'horizontal']) {
        for (const corner of ['top-right', 'top-left', 'bottom-left', 'bottom-right']) {
          await press(button('ui:settings'));
          await press(radio(orientation));
          await press(radio(corner));
          await press(button('ui:settings'));
          for (const panel of [null, 'ui:assert-toggle', 'ui:wait-toggle']) {
            if (panel) await press(button(panel));
            await rest();
            for (const p of await audit(page)) problems.push(`${orientation}/${corner}/${panel || 'closed'}: ${p}`);
            if (panel) await press(button(panel));
          }
        }
      }
      assert.deepStrictEqual(problems, []);
    });
  });
}

test('status messages appear clear of the toolbar, whichever corner it is in', async () => {
  await record('toolbar_toast', { width: 760, height: 520 }, async (page) => {
    const gear = page.getByRole('button', { name: MARKER_PREFIX + 'ui:settings' });
    const rest = async () => { await page.mouse.move(380, 260); await page.waitForTimeout(100); };
    const press = async (locator) => { await rest(); await locator.click(); };
    for (const corner of ['top-left', 'top-right', 'bottom-left', 'bottom-right']) {
      await press(gear);
      await press(page.locator(`[data-pr="settings-panel"] input[value="${corner}"]`));
      await press(gear);
      await press(page.getByRole('button', { name: /playright:R:/ }));
      await page.waitForTimeout(250); // the enter transition
      const overlap = await page.evaluate(() => {
        const a = document.getElementById('playright-overlay').getBoundingClientRect();
        const b = document.querySelector('.pr-toast-layer').shadowRoot.querySelector('.pr-toast').getBoundingClientRect();
        return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      });
      assert.strictEqual(overlap, false, `message hidden behind the toolbar at ${corner}`);
    }
  });
});
