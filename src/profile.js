// profile.js
//
// Where a site's browser profile lives (~/.omnihop/profiles/<id>), moving one left in the
// old temp-dir location there, and wiping the identity-carrying parts of one.
//
// clearTrackingData() wipes cookies, local/session storage, IndexedDB and the
// profile-level Preferences files, leaving everything else (the disk/media Cache,
// extension state if any) untouched. Opt-in and for recording only (see browser.js):
// the default is to let cookie banners and login state persist, because clearing on every
// run would break any flow that depends on being logged in. Paths verified against a
// modern (Network Service era, M80+) Chromium profile layout; a major Chromium upgrade
// bundled with Playwright could in principle move one of these, in which case this
// silently becomes a no-op for that one path (each removal is existence-guarded) rather
// than an error - worth re-checking after upgrading playwright-core if tracking data
// turns up persisting again.
const fs = require('fs');
const os = require('os');
const path = require('path');

const { logInfo, logWarn } = require('./log');

const TRACKING_DIRS = [
  'Default/Network', // cookies (modern Chromium) + network/HSTS state
  'Default/Local Storage',
  'Default/Session Storage',
  'Default/IndexedDB',
];

const TRACKING_FILES = [
  'Default/Preferences',
  'Default/Secure Preferences',
  'Default/TransportSecurity',
  'Default/Cookies', // legacy location, pre-Network-Service Chromium
];

function clearTrackingData(profileDir) {
  if (!fs.existsSync(profileDir)) return;

  for (const dir of TRACKING_DIRS) {
    const full = path.join(profileDir, dir);
    if (fs.existsSync(full)) fs.rmSync(full, { recursive: true, force: true });
  }
  for (const file of TRACKING_FILES) {
    const full = path.join(profileDir, file);
    if (fs.existsSync(full)) fs.rmSync(full, { force: true });
  }
}

// The id becomes a directory name holding somebody's logins, so it must stay one segment.
function assertProfileId(siteId) {
  if (typeof siteId !== 'string' || ['', '.', '..'].includes(siteId) || /[/\\\0]/.test(siteId)) {
    throw new Error(`site id ${JSON.stringify(siteId)} cannot name a browser profile: `
      + 'use a plain name without slashes, or set profile.dir');
  }
}

function defaultProfileDir(siteId) {
  assertProfileId(siteId);
  return path.join(os.homedir(), '.omnihop', 'profiles', siteId);
}

// Where profiles were kept before: the OS temp dir, which gets cleaned and, on Linux, is
// shared between users.
function legacyProfileDir(siteId) {
  assertProfileId(siteId);
  return path.join(os.tmpdir(), `playright-profile-${siteId}`);
}

// Chromium marks an open profile with a `SingletonLock` symlink to "<host>-<pid>".
// -> that pid while it is alive, else null.
function browserHolding(profileDir) {
  let target;
  try {
    target = fs.readlinkSync(path.join(profileDir, 'SingletonLock'));
  } catch {
    return null;
  }
  const pid = Number(target.slice(target.lastIndexOf('-') + 1));
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err.code !== 'EPERM') return null;
  }
  return pid;
}

const isSingletonFile = (file) => path.basename(file).startsWith('Singleton');

// Moves the old temp-dir profile to `target` when there is nothing at `target` yet. The
// caller holds the lock on `target`.
function migrateLegacyProfile(siteId, target) {
  const legacy = legacyProfileDir(siteId);
  if (fs.existsSync(target)) return;
  let found;
  try {
    found = fs.lstatSync(legacy);
  } catch {
    return;
  }
  // Somebody else's directory, or a link to one, in a shared temp dir is not our profile.
  if (!found.isDirectory() || (process.getuid && found.uid !== process.getuid())) {
    logWarn(`not moving ${legacy}: it is not a directory owned by you`);
    return;
  }
  const pid = browserHolding(legacy);
  if (pid) {
    throw new Error(`the old browser profile ${legacy} is still open in a browser (pid ${pid}). `
      + `Close that browser and run again, so it can be moved to ${target}.`);
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.renameSync(legacy, target);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    // The temp dir is on another filesystem: copy beside the target, then rename, so an
    // interrupted copy is never mistaken for a profile.
    const staging = `${target}.migrating`;
    fs.rmSync(staging, { recursive: true, force: true });
    fs.cpSync(legacy, staging, { recursive: true, filter: (file) => !isSingletonFile(file) });
    fs.renameSync(staging, target);
    fs.rmSync(legacy, { recursive: true, force: true });
  }
  // Left by a browser that did not shut down cleanly.
  for (const name of fs.readdirSync(target)) {
    if (isSingletonFile(name)) fs.rmSync(path.join(target, name), { force: true });
  }
  logInfo(`moved the browser profile of "${siteId}" from ${legacy} to ${target}`);
}

module.exports = {
  clearTrackingData,
  defaultProfileDir,
  legacyProfileDir,
  browserHolding,
  migrateLegacyProfile,
};
