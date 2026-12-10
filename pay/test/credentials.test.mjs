// A payment reported while the service's own SUMIT settings were wrong is not forgotten: SUMIT's
// "Invalid Credentials" says nothing about the payment.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startFakeSumit } from './fake-sumit.mjs';
import { ADMIN_PASSWORD, buyer, checkout, cleanUp, csvRow, get, startWorker } from './helpers.mjs';

test('a payment that arrives while the SUMIT key is wrong is confirmed once the key is right again', async () => {
  const sumit = await startFakeSumit({ companyId: 123456, apiKey: 'fake-key' });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lp-pay-keys-'));
  const start = (apiKey) =>
    startWorker({ dir, vars: { PAY_MODE: 'live', SUMIT_BASE_URL: sumit.url }, secrets: { SUMIT_COMPANY_ID: '123456', SUMIT_API_KEY: apiKey, ADMIN_PASSWORD } });
  let worker;
  try {
    worker = await start('fake-key');
    const body = buyer();
    assert.equal((await checkout(worker.url, body)).status, 200);
    const begin = sumit.requests.findLast((r) => r.path === '/billing/payments/beginredirect/');
    const q = new URL(begin.body.RedirectURL).search.slice(1);
    const payment = sumit.addPayment({ ExternalIdentifier: begin.body.ExternalIdentifier });
    await worker.stop();

    worker = await start('a-key-that-was-replaced'); // the buyer was still on SUMIT's page
    await get(`${worker.url}/return?${q}&OG-PaymentID=${payment}`);
    assert.equal(await csvRow(worker.url, body.email, 'paid'), null);
    await worker.stop();

    worker = await start('fake-key');
    await cleanUp(worker.url, 0); // the daily run
    assert.equal((await csvRow(worker.url, body.email, 'paid'))?.[8], String(payment));
  } finally {
    await worker?.stop();
    await sumit.close();
    await rm(dir, { recursive: true, force: true });
  }
});
