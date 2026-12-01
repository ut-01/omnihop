// recordSite()/sitePaths() bound to a throwaway sites directory, so no test ever writes
// into the repo's own sites/ folder (which holds a user's real recordings). `node --test`
// runs each file in its own process, so each gets its own directory, removed on exit.
require('./temp-home');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const record = require('../../src/record');
const { security } = require('./file-policy');

const sitesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihop-test-sites-'));
process.on('exit', () => fs.rmSync(sitesDir, { recursive: true, force: true }));

module.exports = {
  sitesDir,
  sitePaths: (siteId) => record.sitePaths(siteId, sitesDir),
  recordSite: (options) => record.recordSite({ sitesDir, security, ...options }),
};
