// The DEFAULT output.path follows the resolved sites directory, so `--sites-dir X` never
// splits one run's artifacts between X and <cwd>/sites. An explicit output.path keeps
// resolving against the config rootDir.
require('./helpers/file-policy').allowFileUrls();
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { play, verify } = require('..');
const { loadConfig, resolveOutputPath } = require('../src/config');
const { makeListSite, goodRows } = require('./helpers/list-site');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const CWD = path.resolve('/tmp/omnihop-no-such-project');
const load = (opts = {}) => loadConfig({ cwd: CWD, searchUp: false, env: {}, ...opts });

test('resolveOutputPath: the default follows sitesDir', () => {
  const config = load({ cliOverrides: { sitesDir: '/data/elsewhere' } });
  assert.strictEqual(resolveOutputPath(config, 'a'), path.resolve('/data/elsewhere', 'a', 'output.csv'));
});

test('resolveOutputPath: with no overrides the default is still <cwd>/sites/<id>/output.csv', () => {
  assert.strictEqual(resolveOutputPath(load(), 'a'), path.join(CWD, 'sites', 'a', 'output.csv'));
});

test('resolveOutputPath: an explicit output.path resolves against rootDir, not sitesDir', () => {
  // The second one is spelled the same as the default but stated on the command line.
  for (const template of ['exports/{id}.csv', 'sites/{id}/output.csv']) {
    const config = load({ cliOverrides: { sitesDir: '/data/elsewhere', output: { path: template } } });
    assert.strictEqual(resolveOutputPath(config, 'a'), path.resolve(CWD, template.replace('{id}', 'a')));
  }
});

test('resolveOutputPath: the default string `init` scaffolds into a config file still follows sitesDir', () => {
  const site = makeListSite();
  try {
    fs.writeFileSync(
      path.join(site.root, 'omnihop.config.json'),
      JSON.stringify({ sitesDir: './custom-sites', output: { path: 'sites/{id}/output.csv' } })
    );
    const config = loadConfig({ cwd: site.root, env: {} });
    assert.strictEqual(resolveOutputPath(config, 'a'), path.join(site.sitesDir, 'a', 'output.csv'));
  } finally {
    site.cleanup();
  }
});

test('CLI play --sites-dir writes output.csv beside flow.json and creates nothing under cwd/sites', () => {
  const site = makeListSite();
  try {
    site.setRows(goodRows(3));
    execFileSync('node', [CLI, 'play', `--id=${site.id}`, `--sites-dir=${site.sitesDir}`, '--headless=true'], {
      cwd: site.root, stdio: 'pipe',
    });
    assert.match(site.read('output.csv'), /Item 3/);
    assert.ok(site.exists('fingerprint.json'));
    assert.ok(!fs.existsSync(path.join(site.root, 'sites')));
  } finally {
    site.cleanup();
  }
});

test('library play()/verify() with sitesDir keep every output under that directory', async () => {
  const site = makeListSite();
  try {
    site.setRows(goodRows(3));
    const played = await play({ siteId: site.id, sitesDir: site.sitesDir, headless: true });
    assert.strictEqual(played.outputPath, site.file('output.csv'));
    const verified = await verify({ siteId: site.id, sitesDir: site.sitesDir, headless: true, requiresHeaded: false });
    assert.strictEqual(verified.outputPath, site.file('output.verify.csv'));
    assert.ok(!fs.existsSync(path.join(process.cwd(), 'sites', site.id)));
  } finally {
    site.cleanup();
  }
});
