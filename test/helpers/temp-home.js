// Points HOME and TMPDIR at throwaway directories, so no test ever reads, writes or
// migrates a real browser profile (~/.omnihop/profiles, <tmp>/playright-profile-<id>).
// Loaded for every test process by `npm test` (--require) and by the shared helpers, so
// running a single file directly is covered too. Child processes inherit both variables.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Playwright finds its downloaded browsers under HOME: pin that before moving HOME.
if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
  const cache = {
    darwin: path.join(os.homedir(), 'Library', 'Caches'),
    win32: process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  }[process.platform] || process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(cache, 'ms-playwright');
}

// Every process hangs its directory off the real temp dir, not off a parent test process's
// TMPDIR: nesting would push Chromium's profile socket past the unix socket path limit.
process.env.OMNIHOP_TEST_REAL_TMP ||= os.tmpdir();
const root = fs.mkdtempSync(path.join(process.env.OMNIHOP_TEST_REAL_TMP, 'oh-'));
process.env.HOME = path.join(root, 'home');
process.env.TMPDIR = path.join(root, 'tmp');
process.env.USERPROFILE = process.env.HOME;
fs.mkdirSync(process.env.HOME);
fs.mkdirSync(process.env.TMPDIR);
// Old profiles are also searched for in /tmp and the per-user temp dir: keep that here.
process.env.OMNIHOP_LEGACY_TEMP_DIRS = process.env.TMPDIR;
process.on('exit', () => {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch { /* a browser still shutting down may hold a file; the OS temp dir is swept later */ }
});
