// browser.js
//
// The one place a browser is launched: record, verify, play, the library API and
// runFlow's own launch all come through openBrowser(), so config.js's `browser.*` and
// `profile.*` settings mean the same thing everywhere.
//
// THE PROFILE. Recording and replay open the same persistent profile by default, so a
// login or a dismissed cookie banner carries over:
//
//   userDataDir (a caller's own)  >  profile.dir  >  profile.persist (default true):
//   ~/.omnihop/profiles/<siteId>.  persist false, or no siteId: no profile at all.
//
// A flow recorded with a saved profile is stamped `profileVersion`. A flow without the
// stamp was written for a fresh browser, so it replays without saved state unless the user
// opts in (profile.reuseForUnstamped, --use-saved-profile). The check that follows a
// recording runs on a throwaway copy of the profile as it was BEFORE the recording, so
// the steps that logged in or closed a banner still have something to act on.
//
// One run per profile: a `<profile>.lock` file (files.js) is held while it is open, and
// the marker inside it (profile.js) says which project and browser it belongs to.
//
// HEADLESS AND HEADED. Playwright's default headless browser is a separate, smaller build
// (chromium-headless-shell) that does not lock the profile it opens, so a second browser
// can open the same one and corrupt it. A saved profile is therefore always opened with
// the full Chromium build (channel 'chromium', its new headless mode), the same one that
// recorded it. Without a profile nothing is shared and the default build is used. The
// user agent still says "HeadlessChrome" when headless; set browser.userAgent if a site
// ties a login to it.
//
// clearTracking wipes the profile before and after the session, and only the recorder asks
// for it. Replay never wipes: a scheduled job must not silently log itself out. For a
// logged-out replay, set profile.persist to false.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');

const { CHROMIUM_ARGS } = require('./constants');
const { ensureDisplay } = require('./display');
const { acquireLock } = require('./files');
const { logInfo, logWarn } = require('./log');
const {
  clearTrackingData, expandHome, defaultProfileDir, assertNoCaseVariant, claimProfile,
  copyProfile, browserHolding, migrateLegacyProfile, findLegacyProfiles,
} = require('./profile');
const { walkSteps } = require('./steps');

const PROFILE_VERSION = 1;
const PROFILE_IN_USE = /ProcessSingleton|SingletonLock|profile (appears to be|is already) in use|existing browser session/i;
const SAVED_PROFILE_HINT = 'a step failed while replaying with the saved browser profile: a step that logged '
  + 'in or closed a banner may find nothing to act on now. Add "optional": true to that step in flow.json. '
  + 'Or set profile.persist=false to replay without saved state: put "profile": { "persist": false } in '
  + 'omnihop.config.json (this project) or in ~/.omnihop/config.json (every project); flow.json cannot set it.';

const absolute = (value) => path.resolve(expandHome(value));

// The profile directory a run would use, or null for none.
function profileFor({ siteId, userDataDir, profile = {} }) {
  if (userDataDir) return absolute(userDataDir);
  if (profile.dir) return absolute(profile.dir);
  if (profile.persist === false || !siteId) return null;
  return defaultProfileDir(siteId);
}

function fillsAnything(steps) {
  let fills = false;
  walkSteps(steps, (step) => { fills ||= step.action?.name === 'fill'; });
  return fills;
}

// The profile settings a replay of `flow` may use (see THE PROFILE above).
function replayProfile(flow, { siteId, userDataDir, profile = {} }) {
  if (userDataDir || profile.reuseForUnstamped || flow.profileVersion >= PROFILE_VERSION) return profile;
  const saved = profileFor({ siteId, profile });
  // Worth saying only if there is state this run is leaving unused, or a form it fills.
  if (saved && (fillsAnything(flow.steps) || fs.existsSync(saved)
    || (!profile.dir && findLegacyProfiles(siteId).length))) {
    logWarn('this flow has no profileVersion (it was recorded for a fresh browser), so it replays without '
      + 'saved logins. Record it again, or pass --use-saved-profile '
      + '(profile.reuseForUnstamped in ~/.omnihop/config.json).');
  }
  return { persist: false, dir: null };
}

// A temp directory for the copy of a profile; it holds cookies, so it never outlives the run.
function makeSnapshot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihop-verify-'));
  const remove = () => {
    process.removeListener('exit', remove);
    fs.rmSync(dir, { recursive: true, force: true });
  };
  process.on('exit', remove);
  return { dir, remove };
}

// The launch for the replay that follows a recording: the pre-recording copy, or no
// profile when the recording had none.
function selfVerifyLaunch({ siteId, savedProfile, snapshotDir }) {
  return savedProfile
    ? { siteId, userDataDir: snapshotDir, profile: {} }
    : { siteId, userDataDir: undefined, profile: { persist: false, dir: null } };
}

// config.js's browser.* as Playwright launch options.
function launchSettings(browser = {}, { headless, persistent, extraArgs = [] }) {
  const { channel, executablePath, proxy, args = [] } = browser;
  const settings = { headless, args: [...new Set([...CHROMIUM_ARGS, ...args, ...extraArgs])] };
  if (executablePath) settings.executablePath = executablePath;
  if (channel) settings.channel = channel;
  else if (persistent && headless && !executablePath) settings.channel = 'chromium';
  if (proxy) settings.proxy = proxy;
  return settings;
}

// flow.viewport, if it is a plausible window size.
function recordedViewport(flow) {
  const { width, height } = flow?.viewport ?? {};
  const plausible = (n) => Number.isInteger(n) && n >= 200 && n <= 10000;
  return plausible(width) && plausible(height) ? { width, height } : undefined;
}

// config.js's browser.* as Playwright context options. `viewport` undefined leaves
// Playwright's own default; null means "the real window size".
function contextSettings(browser = {}, defaultViewport) {
  const settings = {};
  const viewport = browser.viewport ?? defaultViewport;
  if (viewport !== undefined) settings.viewport = viewport;
  for (const key of ['userAgent', 'locale', 'timezoneId']) {
    if (browser[key]) settings[key] = browser[key];
  }
  return settings;
}

function lockProfile(profileDir, siteId) {
  const who = siteId ? ` of site "${siteId}"` : '';
  try {
    return acquireLock(`${profileDir}.lock`, `browser profile ${profileDir}${who}`);
  } catch (err) {
    throw new Error(`${err.message} Wait for that run to finish, give this one its own profile.dir, `
      + 'or set profile.persist to false to run without saved logins.');
  }
}

function explainLaunchError(err, profileDir) {
  if (!profileDir || !(PROFILE_IN_USE.test(err.message) || browserHolding(profileDir))) return err;
  const pid = browserHolding(profileDir);
  return new Error(`browser profile ${profileDir} is already open in another browser${pid ? ` (pid ${pid})` : ''}. `
    + 'Close that window or process and run again, give this run its own profile.dir, '
    + 'or set profile.persist to false.', { cause: err });
}

function wipe(profileDir) {
  const removed = clearTrackingData(profileDir);
  if (removed.length) logInfo(`clearTracking removed ${removed.join(', ')} from ${profileDir}`);
}

// Opens a browser ready to drive. -> { context, page, profileDir, close() }
//
// `flow` is given by a replay, and decides whether it may use a saved profile. `sitesDir`
// says which project the per-site profile belongs to. `viewport` is the default when
// browser.viewport is unset. `clearTracking` is the recorder's (see the header); a replay
// that merely has profile.clearTracking configured is told it does nothing. `snapshotTo`
// receives a copy of the profile as it is just before the browser opens it.
async function openBrowser({
  flow, siteId, sitesDir, userDataDir, browser = {}, profile: requested = {}, headless = true,
  viewport, extraArgs = [], clearTracking = false, snapshotTo,
} = {}) {
  if (browser.executablePath) browser = { ...browser, executablePath: absolute(browser.executablePath) };
  const { executablePath, channel } = browser;
  if (executablePath && !fs.existsSync(executablePath)) {
    throw new Error(`browser.executablePath "${executablePath}" does not exist`);
  }
  if (requested.clearTracking && !clearTracking) {
    logWarn('profile.clearTracking applies to recording only; this replay keeps the saved logins '
      + '(set profile.persist to false for a logged-out replay)');
  }
  const profile = flow ? replayProfile(flow, { siteId, userDataDir, profile: requested }) : requested;
  if (executablePath || channel) {
    logInfo(`browser: ${executablePath ?? `channel ${channel}`} (not the default bundled Chromium)`);
  }

  const profileDir = profileFor({ siteId, userDataDir, profile });
  // Ours to create, protect and migrate into - as opposed to a directory the user named.
  const ownProfile = !!profileDir && !userDataDir && !profile.dir;
  if (ownProfile) {
    assertNoCaseVariant(siteId);
    // Cookies live here: readable by this user only.
    fs.mkdirSync(path.dirname(profileDir), { recursive: true, mode: 0o700 });
  }
  const release = profileDir ? lockProfile(profileDir, siteId) : () => {};
  const launch = launchSettings(browser, { headless, persistent: !!profileDir, extraArgs });
  // The size the flow was recorded at, unless browser.viewport or the caller says otherwise.
  const options = contextSettings(browser, viewport === undefined ? recordedViewport(flow) : viewport);

  let instance = null;
  let context;
  try {
    if (profileDir) {
      if (ownProfile) migrateLegacyProfile(siteId, profileDir);
      const claim = claimProfile(profileDir, { own: ownProfile, siteId, sitesDir, browser });
      if (clearTracking && !claim.marked) {
        throw new Error(`clearTracking refuses to wipe ${profileDir}: omnihop did not create it. `
          + 'Point profile.dir at a new or empty directory, or turn clearTracking off.');
      }
      if (ownProfile) {
        fs.mkdirSync(profileDir, { recursive: true });
        fs.chmodSync(profileDir, 0o700);
      }
      // Never wipe or copy under a browser that has the profile open.
      if ((clearTracking || snapshotTo) && browserHolding(profileDir)) {
        throw new Error('the profile is already in use');
      }
      if (clearTracking) wipe(profileDir);
      if (snapshotTo && fs.existsSync(profileDir)) copyProfile(profileDir, snapshotTo);
      context = await chromium.launchPersistentContext(profileDir, { ...launch, ...options });
      claim.commit();
    } else {
      instance = await chromium.launch(launch);
      context = await instance.newContext(options);
    }
  } catch (err) {
    if (context) await context.close().catch(() => {});
    if (instance) await instance.close().catch(() => {});
    const explained = explainLaunchError(err, profileDir);
    release();
    throw explained;
  }

  let closing = null;
  const close = () => {
    closing ??= (async () => {
      try {
        await context.close().catch(() => {});
        if (instance) await instance.close().catch(() => {});
        // Again on the way out, so nothing this session collected is left behind.
        if (clearTracking && profileDir) wipe(profileDir);
      } finally {
        release();
      }
    })();
    return closing;
  };

  try {
    // A persistent context comes with a page already open.
    const page = context.pages()[0] ?? await context.newPage();
    return { context, page, profileDir, close };
  } catch (err) {
    await close();
    throw err;
  }
}

// Runs `fn(page, { profileDir })` in a browser and always closes it. A headed launch needs
// a real X display: on a desktop ensureDisplay() is a no-op, on a headless Linux box it
// starts a scoped Xvfb, which must be reaped on every exit path.
async function withBrowser(options, display, fn) {
  const handle = options.headless
    ? { dispose: () => {} }
    : await ensureDisplay({ mode: display?.mode, screen: display?.screen });
  try {
    const session = await openBrowser(options);
    try {
      return await fn(session.page, { profileDir: session.profileDir });
    } finally {
      await session.close();
    }
  } finally {
    handle.dispose();
  }
}

module.exports = {
  PROFILE_VERSION,
  SAVED_PROFILE_HINT,
  openBrowser,
  withBrowser,
  profileFor,
  replayProfile,
  makeSnapshot,
  selfVerifyLaunch,
  launchSettings,
  contextSettings,
};
