require('./helpers/temp-home');
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const { settleHeadedness } = require('../src/headless-probe');

test('an explicit headed choice survives later automatic checks', async () => {
  const server = http.createServer((request, response) => response.end('ok'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const flow = { startUrl: `http://127.0.0.1:${server.address().port}/` };
    await settleHeadedness(flow, undefined);
    assert.strictEqual(flow.requiresHeaded, false);
    await settleHeadedness(flow, true);
    await settleHeadedness(flow, undefined);
    assert.strictEqual(flow.requiresHeaded, true);
    await settleHeadedness(flow, false);
    assert.strictEqual(flow.requiresHeaded, false);
  } finally {
    server.close();
  }
});
