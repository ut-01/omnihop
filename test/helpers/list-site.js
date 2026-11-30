// A throwaway "listing page" site in a temp directory: a local HTML file whose rows a test
// can rewrite between runs, plus a hand-built flow.json that extracts two fields per row.
// Nothing here touches the repo's own sites/ folder.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ID = 'listing';

function makeListSite({ flowExtra = {}, extraSteps = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihop-list-'));
  const sitesDir = path.join(root, 'custom-sites');
  const siteDir = path.join(sitesDir, ID);
  fs.mkdirSync(siteDir, { recursive: true });
  const page = path.join(root, 'page.html');

  const flow = {
    siteId: ID,
    startUrl: pathToFileURL(page).href,
    verified: true,
    requiresHeaded: false,
    config: { timeouts: { resolveWaitMs: 300 } },
    steps: [
      ...extraSteps,
      {
        kind: 'foreach',
        parentSelectors: ['#list'],
        itemSelectors: ['li'],
        body: [
          { kind: 'extract', key: 'name', relativeSelectors: ['.name'] },
          { kind: 'extract', key: 'price', relativeSelectors: ['.price'] },
        ],
      },
    ],
    ...flowExtra,
  };
  fs.writeFileSync(path.join(siteDir, 'flow.json'), JSON.stringify(flow, null, 2));

  // rows: [[name, price], ...]
  const setRows = (rows) => {
    const items = rows
      .map(([name, price]) => `<li><span class="name">${name}</span> | <span class="price">${price}</span></li>`)
      .join('\n');
    fs.writeFileSync(page, `<!doctype html><meta charset="utf-8"><ul id="list">${items}</ul>`);
  };

  const file = (name) => path.join(siteDir, name);
  return {
    id: ID,
    root,
    sitesDir,
    siteDir,
    setRows,
    file,
    exists: (name) => fs.existsSync(file(name)),
    read: (name) => fs.readFileSync(file(name), 'utf8'),
    json: (name) => JSON.parse(fs.readFileSync(file(name), 'utf8')),
    // Names in the site directory matching `pattern`, e.g. /rejected/ or /partial/.
    matching: (pattern) => fs.readdirSync(siteDir).filter((f) => pattern.test(f)).sort(),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

// n distinct rows with a text name and a numeric price.
const goodRows = (n) => Array.from({ length: n }, (_, i) => [`Item ${i + 1}`, `$${i + 10}.00`]);

module.exports = { makeListSite, goodRows };
