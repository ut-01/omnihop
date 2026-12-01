// saved-profile.js
//
// The check that follows a recording replays on the profile as it was BEFORE it. The next
// real run uses the profile as it is AFTER: logged in, banner dismissed, so the steps that
// did that find nothing to act on. This looks at the start page with a copy of that profile
// and names all of them at once. It only loads the page; nothing is clicked or typed.
//
// Nothing is marked `optional` here. A skipped login step is only a warning, so a run that
// really was logged out could go on and read the wrong page: that is the user's call.
const { openBrowser, makeSnapshot } = require('./browser');
const { copyProfile } = require('./profile');
const { resolve } = require('./candidates');
const { gotoAllowed } = require('./security');
const { logWarn } = require('./log');
const { RESOLVE_WAIT_MS } = require('./constants');

// The targets replay would meet on the start page, in order, up to the first step that
// cannot be judged without acting (a navigation, a branch, a handler, a list).
function startPageTargets(steps, prefix = 'steps', out = []) {
  for (const [index, step] of (steps || []).entries()) {
    const where = `${prefix}[${index}]`;
    if (step.kind === 'assert' || step.kind === 'extract') continue;
    if (step.kind === 'action' && step.action?.name !== 'navigate' && step.selectors?.length) {
      out.push({ where, step, selectors: step.selectors });
      continue;
    }
    if (step.kind === 'repeat') startPageTargets(step.body, `${where}.body`, out);
    if (step.kind === 'foreach') out.push({ where, selectors: step.parentSelectors, list: true });
    break;
  }
  return out;
}

// Whether replay would find this target, by the same rules it resolves with.
async function present(page, target, waitMs) {
  try {
    await resolve(page, target.selectors, {
      what: target.where, waitMs, requireVisible: !target.list, preferUnique: !target.list,
    });
    return true;
  } catch {
    return false;
  }
}

const needsTarget = (target) => !target.list && target.step.optional !== true;

async function lookAtStartPage(flow, targets, {
  siteId, profileDir, browser, headless, security, resolveWaitMs = RESOLVE_WAIT_MS,
}) {
  const copy = makeSnapshot();
  try {
    copyProfile(profileDir, copy.dir);
    const session = await openBrowser({ siteId, userDataDir: copy.dir, browser, headless });
    try {
      await gotoAllowed(session.page, flow.startUrl, { security, startUrl: true });
      await session.page.waitForLoadState('networkidle', { timeout: resolveWaitMs }).catch(() => {});
      for (let i = 0; i < targets.length; i += 1) {
        // The first one gets the full wait; by then the page has had its time.
        if (await present(session.page, targets[i], i ? 0 : resolveWaitMs)) {
          return { absent: targets.slice(0, i).filter(needsTarget), found: true };
        }
      }
      return { absent: targets.filter(needsTarget), found: false };
    } finally {
      await session.close();
    }
  } finally {
    copy.remove();
  }
}

// -> [{ where, action, selector }] for the steps that will fail with the saved profile,
// after printing them; [] when there are none; null when that could not be checked.
async function reportSavedProfileSteps(flow, options) {
  const targets = startPageTargets(flow.steps);
  if (!options.profileDir || !targets.some(needsTarget)) return [];
  let result;
  try {
    result = await lookAtStartPage(flow, targets, options);
  } catch (err) {
    logWarn(`could not check which steps would fail with the saved login: ${err.message.split('\n')[0]}`);
    return null;
  }
  const steps = result.absent.map(({ where, step, selectors }) => ({
    where, action: step.action.name, selector: selectors[0],
  }));
  if (!steps.length) return steps;

  logWarn(`The next verify or play uses the saved login. With it, ${steps.length} step(s) find nothing to act on `
    + 'at the start page, so that run will fail on them:');
  for (const { where, action, selector } of steps) logWarn(`  ${where} ${action} ${selector}`);
  if (result.found) {
    logWarn('If they only log in or close a banner, add "optional": true to each of them in flow.json. Nothing '
      + 'was marked for you: an optional step is skipped with only a warning when the site really breaks too, '
      + 'so also keep a "Check" step that fails when the run is not logged in.');
  } else {
    logWarn('No recorded target at all was found on that page, so this may not be the page you recorded. Look '
      + 'before adding "optional": true, or set "profile": { "persist": false } in omnihop.config.json.');
  }
  logWarn('Only the steps before the first target present on the start page were checked.');
  return steps;
}

module.exports = { reportSavedProfileSteps, startPageTargets };
