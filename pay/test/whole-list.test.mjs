// The owner's file holds every order, however many there are; only the page shows the newest 2,000.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADMIN_PASSWORD, adminPage, buyer, checkout, startWorker } from './helpers.mjs';

test('admin.csv lists every order, past the 2,000 rows the page shows', async () => {
  const worker = await startWorker({ vars: { PAY_MODE: 'test', ORDERS_PER_10_MIN: '100000' }, secrets: { ADMIN_PASSWORD } });
  try {
    const TOTAL = 2003;
    for (let done = 0; done < TOTAL; done += 50) {
      const batch = Array.from({ length: Math.min(50, TOTAL - done) }, () => checkout(worker.url, buyer()));
      for (const res of await Promise.all(batch)) assert.equal(res.status, 200);
    }
    const csv = (await adminPage(worker.url, 'all', 'admin.csv')).text;
    assert.equal(csv.split('\r\n').filter((line) => line.includes('@example.com')).length, TOTAL);
    const page = (await adminPage(worker.url, 'all')).text;
    assert.equal(page.split('<tr>').length - 1 <= 2001, true); // the page itself stays short
  } finally {
    await worker.stop();
  }
});
