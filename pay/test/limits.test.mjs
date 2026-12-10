// The order cap for everyone together, and the clean-up of test orders. Test mode, its own service.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ADMIN_PASSWORD, buyer, checkout, cleanUp, csvRow, startWorker } from './helpers.mjs';

let worker, W;

before(async () => {
  worker = await startWorker({ vars: { PAY_MODE: 'test', ORDERS_PER_10_MIN: '4' }, secrets: { ADMIN_PASSWORD } });
  W = worker.url;
});
after(() => worker?.stop());

async function testOrder(from) {
  const body = buyer();
  const res = await checkout(W, body, from);
  assert.equal(res.status, 200);
  return { email: body.email, payUrl: (await res.json()).url };
}
const pay = (order) => fetch(order.payUrl, { method: 'POST', redirect: 'manual' });

test('test orders are deleted 30 days after they were made, paid ones too', async () => {
  const paid = await testOrder();
  assert.equal((await pay(paid)).status, 302);
  const open = await testOrder();

  await cleanUp(W, 29);
  assert.ok(await csvRow(W, paid.email, 'test'));
  assert.ok(await csvRow(W, open.email, 'test'));
  await cleanUp(W, 31);
  assert.equal(await csvRow(W, paid.email), null);
  assert.equal(await csvRow(W, open.email), null);
});

test('everyone together may hold ORDERS_PER_10_MIN unpaid orders within ten minutes; one address counts for three at most', async () => {
  // One address with many open orders must not use up everyone's room.
  for (let i = 0; i < 6; i++) await testOrder({ ip: '203.0.113.5' });
  const fourth = await testOrder(); // 3 + 1 = the cap of 4
  const refused = buyer();
  const res = await checkout(W, refused);
  assert.equal(res.status, 429);
  assert.deepEqual(await res.json(), { ok: false, error: 'busy' });
  assert.equal(await csvRow(W, refused.email), null);

  await pay(fourth);
  assert.equal((await checkout(W, buyer())).status, 200); // room again once an order is paid
});
