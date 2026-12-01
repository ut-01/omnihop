// profile.js
//
// Everything about a browser profile on disk: where a site's lives
// (~/.omnihop/profiles/<id>), moving one left in an old temp-dir location there, the
// marker saying who a profile belongs to, and wiping its identity-carrying parts.
//
// THE MARKER, <profile>/omnihop-profile.json, is written into directories omnihop created
// (its own profiles, and a new or empty directory a user pointed it at). It records
// { siteId, sitesDir } for the per-site profiles, so one project cannot replay with
// another's logins, and { browser }, because a profile opened by a different browser can
// lose its cookies or be damaged. Only a marked directory may be wiped.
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
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { logInfo, logWarn } = require('./log');

const MARKER_FILE = 'omnihop-profile.json';
const BUNDLED_BROWSER = 'bundled Chromium';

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

// -> the entries that were there and got removed.
function clearTrackingData(profileDir) {
  return [...TRACKING_DIRS, ...TRACKING_FILES].filter((entry) => {
    const full = path.join(profileDir, entry);
    if (!fs.existsSync(full)) return false;
    fs.rmSync(full, { recursive: true, force: true });
    return true;
  });
}

// `~` and `~/...` mean the user's home directory; nothing else is expanded.
function expandHome(value) {
  return value === '~' || /^~[/\\]/.test(value) ? path.join(os.homedir(), value.slice(2)) : value;
}

// --- per-site locations -------------------------------------------------------------

// The id becomes a directory name holding somebody's logins, so it must stay one segment,
// and must not look like the files omnihop keeps beside it.
function assertProfileId(siteId) {
  if (typeof siteId !== 'string' || ['', '.', '..'].includes(siteId) || /[/\\\0]/.test(siteId)
    || /\.(lock|migrating|break)$/i.test(siteId)) {
    throw new Error(`site id ${JSON.stringify(siteId)} cannot name a browser profile: use a plain name `
      + 'without slashes that does not end in .lock, .migrating or .break, or set profile.dir');
  }
}

function defaultProfileDir(siteId) {
  assertProfileId(siteId);
  return path.join(os.homedir(), '.omnihop', 'profiles', siteId);
}

// On a case-insensitive filesystem "Shop" and "shop" are one directory.
function assertNoCaseVariant(siteId) {
  const target = defaultProfileDir(siteId);
  let names;
  try {
    names = fs.readdirSync(path.dirname(target));
  } catch {
    return;
  }
  const fold = (name) => name.normalize('NFC').toLowerCase();
  const other = names.find((name) => name !== siteId && fold(name) === fold(siteId));
  if (other) {
    throw new Error(`site id "${siteId}" differs only by case from "${other}", which already has a browser `
      + `profile (${path.join(path.dirname(target), other)}). Use that spelling or a different id.`);
  }
}

// --- the marker ---------------------------------------------------------------------

function readMarker(profileDir) {
  const file = path.join(profileDir, MARKER_FILE);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const marker = JSON.parse(text);
    if (marker && typeof marker === 'object') return marker;
  } catch { /* reported below */ }
  throw new Error(`${file} is not readable as a profile marker. Delete the profile directory to start over.`);
}

function writeMarker(profileDir, marker) {
  fs.writeFileSync(path.join(profileDir, MARKER_FILE), `${JSON.stringify(marker, null, 2)}\n`);
}

// Which browser a run uses, as recorded in the marker.
function browserIdentity({ executablePath, channel } = {}) {
  if (executablePath) {
    let real = path.resolve(executablePath);
    try { real = fs.realpathSync(real); } catch { /* reported by the launch */ }
    return `executable ${real}`;
  }
  return channel && channel !== 'chromium' ? `channel ${channel}` : BUNDLED_BROWSER;
}

const canonicalDir = (dir) => {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
};

const isEmptyOrMissing = (dir) => {
  try {
    return fs.readdirSync(dir).length === 0;
  } catch (err) {
    if (err.code === 'ENOENT') return true;
    throw err;
  }
};

// Checks that this run may use `profileDir`. `own`: the per-site directory omnihop chose,
// which belongs to one { siteId, sitesDir }.
// -> { marked: omnihop made it (so may wipe it), commit(): write the marker }
function claimProfile(profileDir, { own, siteId, sitesDir, browser }) {
  const marker = readMarker(profileDir);
  const marked = !!marker || own || isEmptyOrMissing(profileDir);
  const identity = browserIdentity(browser);
  const owner = own && sitesDir ? canonicalDir(sitesDir) : null;

  if (own && marker) {
    if ((marker.siteId && marker.siteId !== siteId) || (marker.sitesDir && marker.sitesDir !== owner)) {
      throw new Error(`browser profile ${profileDir} belongs to site "${marker.siteId}" in ${marker.sitesDir}, `
        + `not to "${siteId}" in ${owner ?? 'an unstated sites directory'}. Use a different id, set `
        + 'profile.persist=false, or, if this project should take the profile over (for example after moving '
        + `it), delete ${path.join(profileDir, MARKER_FILE)}.`);
    }
  }
  if (marker?.browser && marker.browser !== identity) {
    throw new Error(`browser profile ${profileDir} was created with ${marker.browser}, but this run uses `
      + `${identity}. A different browser can lose its logins or damage it. Use the same browser.executablePath `
      + 'or browser.channel as when recording, or delete the profile directory and record again.');
  }

  return {
    marked,
    commit() {
      if (!marked) return;
      writeMarker(profileDir, {
        ...(own ? { siteId, ...(owner ? { sitesDir: owner } : {}) } : {}),
        ...marker,
        browser: identity,
      });
    },
  };
}

// --- old profiles -------------------------------------------------------------------

// Every temp directory an earlier run may have used: TMPDIR differs between a terminal and
// cron, which falls back to /tmp, while macOS gives each user a private one.
// OMNIHOP_LEGACY_TEMP_DIRS replaces the list (the tests use it).
function legacyTempDirs() {
  const stated = process.env.OMNIHOP_LEGACY_TEMP_DIRS;
  let dirs = stated ? stated.split(path.delimiter) : [os.tmpdir()];
  if (!stated && process.platform !== 'win32') dirs.push('/tmp');
  if (!stated && process.platform === 'darwin') {
    try {
      dirs.push(execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim());
    } catch { /* the other two still apply */ }
  }
  const seen = new Set();
  return dirs.filter((dir) => {
    if (!dir) return false;
    const real = canonicalDir(dir);
    return seen.has(real) ? false : seen.add(real);
  });
}

// Where profiles were kept before: the OS temp dir.
function legacyProfileDir(siteId, tempDir = os.tmpdir()) {
  assertProfileId(siteId);
  return path.join(tempDir, `playright-profile-${siteId}`);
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

// A copy of a closed profile, without the files that mark it as open.
function copyProfile(from, to) {
  fs.cpSync(from, to, { recursive: true, filter: (file) => !isSingletonFile(file) });
}

// The old profiles of a site that are really ours, newest first.
function findLegacyProfiles(siteId) {
  const found = [];
  for (const tempDir of legacyTempDirs()) {
    const dir = legacyProfileDir(siteId, tempDir);
    let stat;
    try {
      // The listing, not the path, so that another id's spelling never matches.
      if (!fs.readdirSync(tempDir).includes(path.basename(dir))) continue;
      stat = fs.lstatSync(dir);
    } catch {
      continue;
    }
    // Somebody else's directory, or a link to one, in a shared temp dir is not our profile.
    if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) {
      logWarn(`not moving ${dir}: it is not a directory owned by you`);
      continue;
    }
    found.push({ dir, time: stat.mtimeMs });
  }
  return found.sort((a, b) => b.time - a.time).map((entry) => entry.dir);
}

// Moves the newest old temp-dir profile to `target` when there is nothing at `target` yet.
// The caller holds the lock on `target`.
function migrateLegacyProfile(siteId, target) {
  const found = findLegacyProfiles(siteId);
  if (!found.length) return;
  if (fs.existsSync(target)) {
    for (const dir of found) {
      logWarn(`the old browser profile ${dir} was not moved because ${target} already exists. `
        + 'Delete whichever you do not need.');
    }
    return;
  }
  const [legacy, ...others] = found;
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
    copyProfile(legacy, staging);
    fs.renameSync(staging, target);
    fs.rmSync(legacy, { recursive: true, force: true });
  }
  // Left by a browser that did not shut down cleanly.
  for (const name of fs.readdirSync(target)) {
    if (isSingletonFile(name)) fs.rmSync(path.join(target, name), { force: true });
  }
  // Earlier versions recorded with the bundled browser only. The sites directory is not
  // known, so the first run to use the profile claims it.
  if (!readMarker(target)) writeMarker(target, { siteId, browser: BUNDLED_BROWSER });
  logInfo(`moved the browser profile of "${siteId}" from ${legacy} to ${target}`);
  for (const dir of others) logWarn(`another old browser profile of "${siteId}" was left at ${dir}`);
}

module.exports = {
  MARKER_FILE,
  clearTrackingData,
  expandHome,
  defaultProfileDir,
  assertNoCaseVariant,
  claimProfile,
  copyProfile,
  legacyTempDirs,
  legacyProfileDir,
  findLegacyProfiles,
  browserHolding,
  migrateLegacyProfile,
};
