// A local HTTP server for fixtures that need real requests (a slow fetch, a poll), plus
// the fast runFlow() timings the if/call tests share.
require('./temp-home');
const http = require('node:http');

const FAST = Object.freeze({
  minDelayMs: 0, maxDelayMs: 0, quietMs: 100, settleTimeoutMs: 1500, resolveWaitMs: 500,
});

// routes: { '/path': 'html' | (req, res) => void }
async function serve(routes) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://h');
    hits.push(pathname);
    const route = routes[pathname];
    if (typeof route === 'function') return route(req, res);
    res.writeHead(route === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(route === undefined ? 'not found' : `<!doctype html><meta charset="utf-8">${route}`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    hits,
    url: (p) => `${base}${p}`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
}

const delayed = (ms, body = 'ok') => (req, res) => {
  setTimeout(() => {
    if (!res.destroyed) res.end(body);
  }, ms);
};

module.exports = { serve, delayed, FAST };
