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
// One run per profile: a `<profile>.lock` file (files.js) is held while it is open.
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
const path = require('path');
const { chromium } = require('playwright');

const { CHROMIUM_ARGS } = require('./constants');
const { ensureDisplay } = require('./display');
const { acquireLock } = require('./files');
const { logWarn } = require('./log');
const {
  clearTrackingData, defaultProfileDir, browserHolding, migrateLegacyProfile,
} = require('./profile');

const PROFILE_IN_USE = /ProcessSingleton|SingletonLock|profile (appears to be|is already) in use|existing browser session/i;

// The profile directory a run would use, or null for none.
function profileFor({ siteId, userDataDir, profile = {} }) {
  if (userDataDir) return path.resolve(userDataDir);
  if (profile.dir) return path.resolve(profile.dir);
  if (profile.persist === false || !siteId) return null;
  return defaultProfileDir(siteId);
}

// The profile for the replay that follows a recording. After a clearTracking recording it
// must be throwaway, or that replay would log the saved profile straight back in.
function selfVerifyLaunch({ siteId, userDataDir, profile }) {
  if (profile.clearTracking) return { siteId, profile: { persist: false } };
  return { siteId, userDataDir, profile };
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

// Opens a browser ready to drive. -> { context, page, profileDir, close() }
//
// `viewport` is the default when browser.viewport is unset. `clearTracking` is the
// recorder's (see the header); a replay that merely has profile.clearTracking configured
// is told it does nothing.
async function openBrowser({
  siteId, userDataDir, browser = {}, profile = {}, headless = true, viewport, extraArgs = [],
  clearTracking = false,
} = {}) {
  const { executablePath } = browser;
  if (executablePath && !fs.existsSync(executablePath)) {
    throw new Error(`browser.executablePath "${executablePath}" does not exist`);
  }
  if (profile.clearTracking && !clearTracking) {
    logWarn('profile.clearTracking applies to recording only; this replay keeps the saved logins '
      + '(set profile.persist to false for a logged-out replay)');
  }

  const profileDir = profileFor({ siteId, userDataDir, profile });
  // Ours to create, protect and migrate into - as opposed to a directory the user named.
  const ownProfile = !!profileDir && !userDataDir && !profile.dir;
  // Cookies live here: readable by this user only.
  if (ownProfile) fs.mkdirSync(path.dirname(profileDir), { recursive: true, mode: 0o700 });
  const release = profileDir ? lockProfile(profileDir, siteId) : () => {};
  const launch = launchSettings(browser, { headless, persistent: !!profileDir, extraArgs });
  const options = contextSettings(browser, viewport);

  let instance = null;
  let context;
  try {
    if (profileDir) {
      if (ownProfile) {
        migrateLegacyProfile(siteId, profileDir);
        fs.mkdirSync(profileDir, { recursive: true });
        fs.chmodSync(profileDir, 0o700);
      }
      if (clearTracking) {
        // Never wipe under a browser that has the profile open.
        if (browserHolding(profileDir)) throw new Error('the profile is already in use');
        clearTrackingData(profileDir);
      }
      context = await chromium.launchPersistentContext(profileDir, { ...launch, ...options });
    } else {
      instance = await chromium.launch(launch);
      context = await instance.newContext(options);
    }
  } catch (err) {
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
        if (clearTracking && profileDir) clearTrackingData(profileDir);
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

// Runs `fn(page)` in a browser and always closes it. A headed launch needs a real X
// display: on a desktop ensureDisplay() is a no-op, on a headless Linux box it starts a
// scoped Xvfb, which must be reaped on every exit path.
async function withBrowser(options, display, fn) {
  const handle = options.headless
    ? { dispose: () => {} }
    : await ensureDisplay({ mode: display?.mode, screen: display?.screen });
  try {
    const session = await openBrowser(options);
    try {
      return await fn(session.page);
    } finally {
      await session.close();
    }
  } finally {
    handle.dispose();
  }
}

module.exports = {
  openBrowser,
  withBrowser,
  profileFor,
  selfVerifyLaunch,
  launchSettings,
  contextSettings,
};
