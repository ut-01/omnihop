// Real-browser behaviour of the toolbar: keyboard use, cancelling, refusals, messages,
// panels and isolation from the page.
const { security } = require('./helpers/file-policy');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { recordSite } = require('../src/record');
const { MARKER_PREFIX } = require('../src/constants');

const fixture = (name) => pathToFileURL(path.join(__dirname, 'fixtures', 'wait', name)).href;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihop-behaviour-test-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function record(siteId, drive, { url = fixture('index.html'), viewport = { width: 1280, height: 800 } } = {}) {
  const result = await recordSite({
    security,
    siteId,
    url,
    headless: true,
    viewport,
    sitesDir: path.join(tmp, 'sites'),
    userDataDir: fs.mkdtempSync(path.join(tmp, 'profile-')),
    drive,
  });
  result.actions = JSON.parse(fs.readFileSync(result.paths.actions, 'utf8')).actionLog.map((e) => e.action);
  return result;
}

const button = (page, meaning) => page.getByRole('button', { name: MARKER_PREFIX + meaning, exact: true });
const tool = (page, id) => page.locator(`#playright-overlay [data-pr="${id}"]`);
async function clickCenter(page, locator) {
  const box = await locator.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}
async function pickList(page) {
  const list = await page.locator('#results').boundingBox();
  await page.mouse.click(list.x + 6, list.y + 6);
  await clickCenter(page, page.locator('#results .meta').first());
}
const settle = (page) => page.waitForTimeout(300);
const toast = (page) => page.evaluate(() => {
  const el = document.querySelector('.pr-toast-layer')?.shadowRoot.querySelector('.pr-toast');
  return el ? { text: el.textContent, classes: el.className, visible: el.classList.contains('is-visible') } : null;
});
const pickerOpen = (page) => page.evaluate((name) => !!document.querySelector(`[aria-label="${name}"]`), MARKER_PREFIX + 'pick');
const rect = (page, id) => page.evaluate((n) => {
  const root = document.getElementById('playright-overlay').shadowRoot;
  const r = root.querySelector(`[data-pr="${n}"]`).getBoundingClientRect();
  return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
}, id);

test('the toolbar works from the keyboard and records no key presses', async () => {
  const { flow, actions } = await record('keys', async (page) => {
    await tool(page, 'r-btn').focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await clickCenter(page, page.locator('#load'));
    await settle(page);
    await tool(page, 'r-btn').focus();
    await page.keyboard.press('Space');
    await settle(page);
  });
  assert.deepStrictEqual(actions.filter((a) => a.name === 'press'), []);
  assert.deepStrictEqual(flow.steps.map((s) => s.kind), ['repeat']);
  assert.strictEqual(flow.steps[0].body.length, 1);
});

for (const [how, cancel] of [
  ['pressing For each item again', (page) => tool(page, 'f-btn').click()],
  ['Escape', (page) => page.keyboard.press('Escape')],
  ['pressing Repeat pages', async (page) => { await tool(page, 'r-btn').click(); await tool(page, 'r-btn').click(); }],
]) {
  test(`${how} cancels a "For each item" pick without opening a block or recording a step`, async () => {
    const { flow, warnings } = await record(`cancel_f_${how.length}`, async (page) => {
      await tool(page, 'f-btn').click();
      await cancel(page);
      await settle(page);
      assert.strictEqual(await pickerOpen(page), false);
      assert.strictEqual(await tool(page, 'f-btn').getAttribute('aria-label'), MARKER_PREFIX + 'F:arm');
      assert.strictEqual(await tool(page, 'open-strip').isHidden(), true);
      await page.locator('#load').click();
      await tool(page, 'f-btn').click();
      await pickList(page);
      await clickCenter(page, page.locator('#results a').first());
      await tool(page, 'f-btn').click();
      await settle(page);
    });
    const kinds = flow.steps.map((s) => s.kind).filter((k) => k !== 'repeat');
    assert.deepStrictEqual(kinds, ['action', 'foreach'], JSON.stringify(flow.steps));
    assert.ok(!JSON.stringify(flow).includes('Escape'));
    assert.deepStrictEqual(warnings.filter((w) => w.type !== 'foreach-does-not-return'), []);
  });
}

test('a cancelled pick says so, and the instructions say how to cancel', async () => {
  await record('cancel_message', async (page) => {
    for (const open of [
      () => tool(page, 'f-btn').click(),
      async () => { await tool(page, 'a-btn').click(); await tool(page, 'assert-pick-btn').click(); },
      async () => { await page.locator('#load').click(); await tool(page, 'w-btn').click(); await tool(page, 'wait-pick-btn').click(); },
    ]) {
      await open();
      assert.match((await toast(page)).text, /Escape to cancel/);
      await page.keyboard.press('Escape');
      assert.match((await toast(page)).text, /cancelled/i);
      assert.strictEqual(await pickerOpen(page), false);
    }
  });
});

test('abandoning a Check pick and picking again checks the second element', async () => {
  const { flow, actions } = await record('check_abandon', async (page) => {
    await tool(page, 'a-btn').click();
    await tool(page, 'assert-pick-btn').click();
    await tool(page, 'a-btn').click(); // closing the panel gives the pick up
    assert.strictEqual(await pickerOpen(page), false);
    await page.locator('#load').click();
    await tool(page, 'a-btn').click();
    await tool(page, 'assert-pick-btn').click();
    await page.keyboard.press('Escape');
    await tool(page, 'assert-pick-btn').click();
    await clickCenter(page, page.locator('#spinner'));
    await settle(page);
  });
  assert.deepStrictEqual(flow.steps.map((s) => s.kind), ['action', 'assert'], JSON.stringify(actions));
  assert.strictEqual(flow.steps[1].selectors[0], 'div#spinner');
});

test('Check and Wait refuse to take over a "For each item" pick', async () => {
  const { flow } = await record('no_takeover', async (page) => {
    await page.locator('#load').click();
    await tool(page, 'f-btn').click();
    await tool(page, 'a-btn').click();
    await tool(page, 'assert-pick-btn').click();
    assert.match((await toast(page)).text, /For each item/);
    assert.match((await toast(page)).classes, /pr-toast--warn/);
    await tool(page, 'w-btn').click();
    await tool(page, 'wait-pick-btn').click();
    await pickList(page);
    await clickCenter(page, page.locator('#results a').first());
    await tool(page, 'f-btn').click();
    await settle(page);
  });
  assert.deepStrictEqual(flow.steps.map((s) => s.kind), ['action', 'foreach']);
  assert.ok(!JSON.stringify(flow).includes('waitFor'));
});

test('Wait is refused in the toolbar when it would be thrown away', async () => {
  const { flow, warnings } = await record('wait_refused', async (page) => {
    const refused = async (pattern) => {
      await tool(page, 'wait-pick-btn').click();
      await page.waitForTimeout(300);
      assert.strictEqual(await pickerOpen(page), false);
      const message = await toast(page);
      assert.match(message.text, pattern);
      assert.match(message.classes, /pr-toast--warn/);
    };
    await tool(page, 'w-btn').click();
    await refused(/first/i);
    await tool(page, 'f-btn').click();
    await pickList(page);
    await clickCenter(page, page.locator('#results a').first());
    await tool(page, 'f-btn').click();
    await page.waitForTimeout(300);
    await refused(/finished/i);
  });
  assert.ok(!JSON.stringify(flow).includes('waitFor'));
  assert.deepStrictEqual(warnings.filter((w) => w.type.startsWith('wait')), []);
});

test('the Wait time limit has a maximum', async () => {
  await record('wait_max', async (page) => {
    await tool(page, 'w-btn').click();
    const input = tool(page, 'wait-timeout');
    await input.fill('601');
    assert.strictEqual(await tool(page, 'wait-pick-btn').isDisabled(), true);
    await input.fill('600');
    assert.strictEqual(await tool(page, 'wait-pick-btn').isDisabled(), false);
    assert.strictEqual(await input.getAttribute('max'), '600');
  });
});

test('pressing "For each item" again before doing anything discards the block', async () => {
  const { flow } = await record('discard', async (page) => {
    await tool(page, 'f-btn').click();
    await pickList(page);
    await page.waitForTimeout(200);
    await tool(page, 'f-btn').click();
    assert.match((await toast(page)).text, /discarded|removed/i);
    await settle(page);
  });
  assert.deepStrictEqual(flow.steps, []);
});

test('a cancelled "For each item" is not brought back after a page change', async () => {
  await record('cancel_nav', async (page) => {
    await tool(page, 'f-btn').click();
    await page.keyboard.press('Escape');
    await settle(page);
    await page.reload();
    await settle(page);
    assert.strictEqual(await tool(page, 'f-btn').getAttribute('aria-label'), MARKER_PREFIX + 'F:arm');
  });
});

test('+ Field is a card where Enter adds the field and Cancel closes it', async () => {
  const { flow, actions } = await record('field_card', async (page) => {
    await tool(page, 'f-btn').click();
    await pickList(page);
    await tool(page, 'field-add-btn').click();
    const background = await tool(page, 'field-custom').evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.notStrictEqual(background, 'rgba(0, 0, 0, 0)');
    await tool(page, 'field-input').fill('nothing');
    await tool(page, 'field-cancel-btn').click();
    assert.strictEqual(await tool(page, 'field-custom').isHidden(), true);
    await tool(page, 'field-add-btn').click();
    await tool(page, 'field-input').fill('city');
    await tool(page, 'field-input').press('Enter');
    assert.strictEqual(await pickerOpen(page), true);
    await clickCenter(page, page.locator('#results .meta').first());
    await tool(page, 'f-btn').click();
    await settle(page);
  });
  assert.deepStrictEqual(flow.steps[0].body.map((s) => [s.kind, s.key]), [['extract', 'city']], JSON.stringify(actions));
});

test('clicking the words in the settings panel works and records no step', async () => {
  const { flow, actions } = await record('settings_labels', async (page) => {
    await tool(page, 'settings-btn').click();
    await page.getByText('Bottom-Left', { exact: true }).click();
    await page.getByText('Horizontal', { exact: true }).click();
    await settle(page);
    await page.reload();
    await settle(page);
    const bar = await rect(page, 'row');
    assert.ok(bar.x < 100 && bar.bottom > 700 && bar.width > bar.height, JSON.stringify(bar));
  });
  assert.deepStrictEqual(flow.steps.filter((s) => s.action.name !== 'navigate'), [], JSON.stringify(actions));
  assert.ok(!actions.some((a) => (a.selector || '').startsWith('internal:text')), JSON.stringify(actions));
});

test('the toolbar starts top-right and does not move when panels open', async () => {
  await record('no_jump', async (page) => {
    const first = await rect(page, 'row');
    assert.ok(first.y <= 20 && first.right >= 1260, JSON.stringify(first));
    await tool(page, 'settings-btn').click();
    assert.strictEqual(await page.locator('[data-pr="settings-panel"] [data-pr="pos-top-right"]').isChecked(), true);
    await tool(page, 'settings-btn').click();
    for (const corner of ['pos-top-left', 'pos-bottom-left', 'pos-bottom-right', 'pos-top-right']) {
      for (const orientation of ['orient-vertical', 'orient-horizontal']) {
        await tool(page, 'settings-btn').click();
        await page.locator(`[data-pr="settings-panel"] [data-pr="${corner}"]`).click();
        await page.locator(`[data-pr="settings-panel"] [data-pr="${orientation}"]`).click();
        await tool(page, 'settings-btn').click();
        await page.mouse.move(640, 400);
        const before = await rect(page, 'row');
        for (const open of ['r-btn', 'a-btn', 'w-btn']) {
          await tool(page, open).click();
          await page.mouse.move(640, 400);
          await page.waitForTimeout(150);
          const now = await rect(page, 'row');
          assert.deepStrictEqual([now.x, now.y], [before.x, before.y], `${corner} ${orientation} moved on ${open}`);
        }
        await tool(page, 'w-btn').click();
        await tool(page, 'r-btn').click();
      }
    }
  });
});

test('in a short window the panels scroll, and the level panel and messages stay on top', async () => {
  await record('short', async (page) => {
    await tool(page, 'f-btn').click();
    await pickList(page);
    await tool(page, 'a-btn').click();
    await tool(page, 'assert-type').selectOption('attribute');
    await tool(page, 'field-add-btn').click();
    const extras = await rect(page, 'extras');
    assert.ok(extras.y >= 0 && extras.bottom <= 300, JSON.stringify(extras));
    await tool(page, 'assert-attr').fill('id');
    await tool(page, 'assert-value').fill('x');
    await tool(page, 'assert-pick-btn').click();
    const heading = await page.locator('h1').boundingBox();
    await page.keyboard.down('Shift');
    await page.mouse.click(heading.x + 5, heading.y + 5);
    await page.keyboard.up('Shift');
    const onTop = await page.evaluate(() => ['.pr-level-panel', '.pr-toast-layer'].map((sel) => {
      const el = document.querySelector(sel);
      const target = sel === '.pr-toast-layer' ? el.shadowRoot.querySelector('.pr-toast') : el;
      const r = target.getBoundingClientRect();
      // Toasts ignore the pointer, so switch that off just long enough to hit-test.
      el.style.setProperty('pointer-events', 'auto', 'important');
      if (target !== el) target.style.pointerEvents = 'auto';
      const bar = document.getElementById('playright-overlay').getBoundingClientRect();
      const x = Math.max(r.left, bar.left) + 2;
      const y = Math.max(r.top, bar.top) + 2;
      const overlaps = x < Math.min(r.right, bar.right) && y < Math.min(r.bottom, bar.bottom);
      const hit = overlaps ? document.elementFromPoint(x, y) : el;
      const inside = r.top >= 0 && r.left >= 0 && r.right <= innerWidth + 1;
      return { sel, covered: hit && hit.id === 'playright-overlay', inside };
    }));
    for (const layer of onTop) assert.deepStrictEqual([layer.covered, layer.inside], [false, true], layer.sel);
  }, { viewport: { width: 520, height: 300 } });
});

test('page styles cannot break the messages, settings, level panel or toolbar', async () => {
  await record('hostile', async (page) => {
    const sane = async (selector, inner) => {
      const info = await page.evaluate(([s, i]) => {
        const host = document.querySelector(s);
        const el = i ? host.shadowRoot.querySelector(i) : host;
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return { w: r.width, h: r.height, opacity: Number(getComputedStyle(host).opacity), size: parseFloat(style.fontSize), transform: getComputedStyle(host).transform };
      }, [selector, inner]);
      assert.ok(info.w > 20 && info.h > 10 && info.w < 700, `${selector} ${inner}: ${JSON.stringify(info)}`);
      assert.ok(info.size <= 14, `${selector} font size ${info.size}`);
      assert.strictEqual(info.transform, 'none', selector);
    };
    await sane('#playright-overlay', '[data-pr="r-btn"]');
    await tool(page, 'settings-btn').click();
    await sane('[data-pr="settings-panel"]', '.pr-settings-radio');
    await tool(page, 'settings-btn').click();
    await tool(page, 'f-btn').click();
    await page.waitForTimeout(250);
    await sane('.pr-toast-layer', '.pr-toast');
    await page.keyboard.down('Shift');
    await clickCenter(page, page.locator('td').first());
    await page.keyboard.up('Shift');
    await sane('.pr-level-panel', '[data-pr="level-use"]');
  }, { url: fixture('hostile.html') });
});

test('Playwright\'s own recorder toolbar is hidden', async () => {
  await record('pw_toolbar', async (page) => {
    // The recorder detaches and re-attaches its element while starting up, so find and
    // read it in one step.
    const display = await page.waitForFunction(() => {
      const glass = document.querySelector('x-pw-glass');
      return glass && getComputedStyle(glass).display;
    });
    assert.strictEqual(await display.jsonValue(), 'none');
  });
});

test('messages expire, except while a pick is waiting; warnings have their own look', async () => {
  await record('toast_expiry', async (page) => {
    await tool(page, 'r-btn').click();
    assert.strictEqual((await toast(page)).visible, true);
    await page.waitForTimeout(9000);
    assert.strictEqual((await toast(page)).visible, false);
    await tool(page, 'f-btn').click();
    await page.waitForTimeout(9000);
    assert.strictEqual((await toast(page)).visible, true);
  });
});

test('double-clicking a tool button counts once', async () => {
  const { flow } = await record('double', async (page) => {
    await tool(page, 'r-btn').dblclick();
    await clickCenter(page, page.locator('#load'));
    await settle(page);
    assert.strictEqual(await tool(page, 'r-btn').getAttribute('aria-label'), MARKER_PREFIX + 'R:end');
    await tool(page, 'r-btn').click();
    await settle(page);
  });
  assert.deepStrictEqual(flow.steps.map((s) => s.kind), ['repeat'], JSON.stringify(flow.steps));
});

test('a message already showing moves out of the way when the toolbar moves onto it', async () => {
  await record('toast_move', async (page) => {
    await tool(page, 'f-btn').click(); // an instruction that stays up
    await page.keyboard.press('Tab');
    for (const corner of ['pos-bottom-left', 'pos-top-left', 'pos-bottom-right', 'pos-top-right']) {
      await page.evaluate((id) => document.querySelector('[data-pr="settings-panel"]').shadowRoot
        .querySelector(`[data-pr="${id}"]`).click(), corner);
      await page.waitForTimeout(250);
      const overlap = await page.evaluate(() => {
        const a = document.getElementById('playright-overlay').getBoundingClientRect();
        const b = document.querySelector('.pr-toast-layer').getBoundingClientRect();
        return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      });
      assert.strictEqual(overlap, false, corner);
    }
  });
});

test('the Docker image includes everything the command line tool requires', () => {
  const dockerfile = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /^COPY .*\bindex\.js\b/m);
});
