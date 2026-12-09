// Live mode with no secrets at all: everything that needs one fails closed.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ADMIN_PASSWORD, basicAuth, buyer, checkout, get, startWorker } from './helpers.mjs';

let worker, W;

before(async () => {
  // Port 9 (discard) is closed: nothing here can reach a payment provider.
  worker = await startWorker({ vars: { PAY_MODE: 'live', SUMIT_BASE_URL: 'http://127.0.0.1:9' } });
  W = worker.url;
});
after(() => worker?.stop());

test('live mode without the SUMIT secrets → 503 "not_configured"', async () => {
  const res = await checkout(W, buyer());
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { ok: false, error: 'not_configured' });
});

test('admin without ADMIN_PASSWORD → 503, whatever password is sent', async () => {
  for (const path of ['/admin', '/admin.csv']) {
    for (const headers of [{}, basicAuth(''), basicAuth('undefined'), basicAuth(ADMIN_PASSWORD)]) {
      const res = await get(W + path, headers);
      assert.equal(res.status, 503, `${path} ${JSON.stringify(headers)}`);
      assert.ok(!(await res.text()).includes('@example.com'));
    }
  }
});
