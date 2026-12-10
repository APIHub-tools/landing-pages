// What a buyer gets after paying (DELIVERY): only well-formed links are handed out, whatever the setting holds.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startFakeSumit } from './fake-sumit.mjs';
import { buyer, checkout, get, startWorker } from './helpers.mjs';

// The links /order hands a paid live order when the service runs with this DELIVERY value.
async function linksWith(delivery) {
  const sumit = await startFakeSumit({ companyId: 123456, apiKey: 'fake-key' });
  const worker = await startWorker({
    vars: { PAY_MODE: 'live', SUMIT_BASE_URL: sumit.url },
    secrets: { SUMIT_COMPANY_ID: '123456', SUMIT_API_KEY: 'fake-key', DELIVERY: delivery },
  });
  try {
    assert.equal((await checkout(worker.url, buyer())).status, 200);
    const begin = sumit.requests.findLast((r) => r.path === '/billing/payments/beginredirect/');
    const q = new URL(begin.body.RedirectURL).search.slice(1);
    const payment = sumit.addPayment({ ExternalIdentifier: begin.body.ExternalIdentifier });
    await get(`${worker.url}/return?${q}&OG-PaymentID=${payment}`);
    const state = await (await get(`${worker.url}/order?${q}`)).json();
    assert.equal(state.status, 'paid');
    return state.links;
  } finally {
    await worker.stop();
    await sumit.close();
  }
}

test('entries that are not a label with an https address are left out', async () => {
  const good = { label: 'כניסה לקורס', url: 'https://example.com/course' };
  const links = await linksWith(JSON.stringify({
    'course-sites': [good, null, 'text', { label: 'no address' }, { label: 'not https', url: 'http://example.com/x' }, { label: 5, url: 'https://example.com/y' }, { url: 'https://example.com/z' }],
  }));
  assert.deepEqual(links, [good]);
});

test('a DELIVERY value of the wrong shape hands out no links, and the buyer still sees a paid order', async () => {
  assert.deepEqual(await linksWith(JSON.stringify({ 'course-sites': { label: 'x', url: 'https://example.com/a' } })), []);
});
