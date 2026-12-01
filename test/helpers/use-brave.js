// Preloaded by `npm test`: every Playwright launch that does not name its own binary
// uses Brave when it is installed, so a test run never opens Playwright's bundled
// "Google Chrome for Testing". OMNIHOP_TEST_BROWSER=<path> picks another binary;
// OMNIHOP_TEST_BROWSER=bundled opts out. Without Brave (CI, Linux) nothing changes.
const fs = require('fs');
const { chromium } = require('playwright');

const BRAVE = '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
const wanted = process.env.OMNIHOP_TEST_BROWSER || BRAVE;

if (wanted !== 'bundled' && fs.existsSync(wanted)) {
  const withBrave = (options = {}) => (
    options.executablePath && options.executablePath !== chromium.executablePath()
      ? options : { ...options, channel: undefined, executablePath: wanted }
  );
  const launch = chromium.launch.bind(chromium);
  const persistent = chromium.launchPersistentContext.bind(chromium);
  chromium.launch = (options) => launch(withBrave(options));
  chromium.launchPersistentContext = (dir, options) => persistent(dir, withBrave(options));

  // Tests that spawn the CLI must inherit the same rule.
  const flag = `--require ${JSON.stringify(__filename)}`;
  if (!(process.env.NODE_OPTIONS || '').includes(__filename)) {
    process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} ${flag}`.trim();
  }
}
