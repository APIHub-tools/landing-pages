// Payments nobody reported: the buyer closed the tab before coming back, and SUMIT's own call never arrived.
// The service reads SUMIT's list of payments and finds the ones that name its waiting orders.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startFakeSumit } from './fake-sumit.mjs';
import { ADMIN_PASSWORD, DELIVERY_LINKS, buyer, checkout, cleanUp, csvRow, get, reconcile, refundRows, startWorker } from './helpers.mjs';

const LIST = '/billing/payments/list/';
const GET = '/billing/payments/get/';

// A live service with its own fake SUMIT. `order()` makes a waiting order the way a buyer does and answers its id.
async function withService(run, vars = {}) {
  const sumit = await startFakeSumit({ companyId: 123456, apiKey: 'fake-key' });
  const service = await startWorker({
    vars: { PAY_MODE: 'live', SUMIT_BASE_URL: sumit.url, ...vars },
    secrets: { SUMIT_COMPANY_ID: '123456', SUMIT_API_KEY: 'fake-key', ADMIN_PASSWORD, DELIVERY: JSON.stringify({ 'course-sites': DELIVERY_LINKS }) },
  });
  const W = service.url;
  const order = async () => {
    const body = buyer();
    assert.equal((await checkout(W, body)).status, 200);
    const begin = sumit.requests.findLast((r) => r.path === '/billing/payments/beginredirect/' && r.body.Customer.EmailAddress === body.email);
    return { id: begin.body.ExternalIdentifier, email: body.email, q: new URL(begin.body.RedirectURL).search.slice(1) };
  };
  const calls = (path) => sumit.requests.filter((r) => r.path === path);
  const state = async (o) => (await get(`${W}/order?${o.q}`)).json();
  try {
    await run({ W, sumit, order, calls, state, log: service.log });
  } finally {
    await service.stop();
    await sumit.close();
  }
}

test('a payment nobody reported is found in the list of SUMIT: the order is paid and the buyer gets the course', async () => {
  await withService(async ({ W, sumit, order, calls, state }) => {
    const before = Date.now();
    const o = await order();
    const payment = sumit.addPayment({ ExternalIdentifier: o.id });
    assert.equal((await state(o)).status, 'pending'); // nobody came back, nobody called

    assert.equal((await reconcile(W)).found, 1);
    const now = await state(o);
    assert.equal(now.status, 'paid');
    assert.deepEqual(now.links, DELIVERY_LINKS);
    assert.equal((await csvRow(W, o.email, 'paid'))?.[8], String(payment));

    // What SUMIT was asked: valid payments only, with our key, in a range that holds the order's time.
    const asked = calls(LIST).at(-1).body;
    assert.deepEqual(asked.Credentials, { CompanyID: 123456, APIKey: 'fake-key' });
    assert.equal(asked.Valid, true);
    assert.equal(asked.StartIndex, 0);
    assert.ok(Date.parse(asked.Date_From) <= before && Date.parse(asked.Date_To) >= Date.now(), JSON.stringify(asked));
    // The payment itself went through the same check as a reported one.
    assert.equal(calls(GET).at(-1).body.PaymentID, payment);
  });
});

test('payments that name no waiting order are left alone, and so is a declined one', async () => {
  await withService(async ({ W, sumit, order, calls, state }) => {
    const o = await order();
    sumit.addPayment({ ExternalIdentifier: 'another-system-17' }); // the company's other sales
    sumit.addPayment({ ExternalIdentifier: null });
    sumit.addPayment({ ExternalIdentifier: undefined });
    sumit.addPayment({ ExternalIdentifier: o.id, ValidPayment: false }); // the card was declined
    assert.equal((await reconcile(W)).found, 0);
    assert.equal((await state(o)).status, 'pending');
    assert.equal(calls(GET).length, 0);
  });
});

test('SUMIT is asked for its list only while there is an order of the last hours', async () => {
  await withService(async ({ W, order, calls }) => {
    await reconcile(W);
    assert.equal(calls(LIST).length, 0); // no order at all
    await order();
    await reconcile(W);
    assert.equal(calls(LIST).length, 1);
    await reconcile(W, { days: 1 }); // a day later the order is out of the frequent look
    assert.equal(calls(LIST).length, 1);
  });
});

test('a second payment nobody reported, on an order that is already paid, goes to the refund list', async () => {
  await withService(async ({ W, sumit, order, calls, state }) => {
    const o = await order();
    const first = sumit.addPayment({ ExternalIdentifier: o.id });
    await get(`${W}/return?${o.q}&OG-PaymentID=${first}`); // the buyer came back with the first
    assert.equal((await state(o)).status, 'paid');
    const asked = calls(GET).length;
    await reconcile(W);
    assert.equal(calls(GET).length, asked); // the payment the order was paid with needs no second look
    assert.equal((await refundRows(W, first)).length, 0);

    const second = sumit.addPayment({ ExternalIdentifier: o.id }); // paid again from another tab; nobody told us
    assert.equal((await reconcile(W)).found, 1);
    assert.equal((await refundRows(W, second)).length, 1);
    assert.equal((await csvRow(W, o.email, 'paid'))?.[8], String(first)); // the order keeps its own payment
    await reconcile(W);
    assert.equal((await refundRows(W, second)).length, 1);
  });
});

test('a list longer than one look reads is said, not passed over in silence', async () => {
  await withService(async ({ W, sumit, order, state, log }) => {
    sumit.setListPageSize(1);
    const o = await order();
    for (let i = 0; i < 25; i++) sumit.addPayment({ ExternalIdentifier: `other-${i}` });
    sumit.addPayment({ ExternalIdentifier: o.id }); // beyond what one look reads
    const result = await reconcile(W);
    assert.ok(result.error, JSON.stringify(result));
    assert.equal((await state(o)).status, 'pending');
    assert.match(log(), /list .*longer|more payments than/i);
  });
});

test('a found payment of the wrong amount fails the order and goes to the refund list, once', async () => {
  await withService(async ({ W, sumit, order, calls, state }) => {
    const o = await order();
    const payment = sumit.addPayment({ ExternalIdentifier: o.id, Amount: 5 });
    await reconcile(W);
    const now = await state(o);
    assert.equal(now.status, 'failed');
    assert.equal(now.charged, true);
    assert.equal((await refundRows(W, payment)).length, 1);
    const asked = calls(GET).length;
    await reconcile(W); // the same payment is still in SUMIT's list
    await reconcile(W);
    assert.equal(calls(GET).length, asked); // it is not asked about again
    assert.equal((await refundRows(W, payment)).length, 1);
  });
});

test('while the list of SUMIT is down nothing changes; the next look finds the payment', async () => {
  await withService(async ({ W, sumit, order, state }) => {
    const o = await order();
    sumit.addPayment({ ExternalIdentifier: o.id });
    sumit.setListDown(true);
    const down = await reconcile(W);
    assert.equal(down.found, 0);
    assert.ok(down.error);
    assert.equal((await state(o)).status, 'pending');
    sumit.setListDown(false);
    assert.equal((await reconcile(W)).found, 1);
    assert.equal((await state(o)).status, 'paid');
  });
});

test('a long list is read page by page', async () => {
  await withService(async ({ W, sumit, order, calls, state }) => {
    sumit.setListPageSize(2);
    const o = await order();
    for (let i = 0; i < 5; i++) sumit.addPayment({ ExternalIdentifier: `other-${i}` });
    sumit.addPayment({ ExternalIdentifier: o.id }); // the sixth: on the third page
    assert.equal((await reconcile(W)).found, 1);
    assert.equal((await state(o)).status, 'paid');
    assert.deepEqual(calls(LIST).map((r) => r.body.StartIndex), [0, 1000, 2000]);
  });
});

test('the frequent look covers the last hours; the daily run looks back a week', async () => {
  await withService(async ({ W, sumit, order, calls, state }) => {
    const o = await order();
    sumit.addPayment({ ExternalIdentifier: o.id });
    await reconcile(W, { days: 2 }); // two days later: the order is too old for the frequent look
    assert.equal(calls(LIST).length, 0);
    assert.equal((await state(o)).status, 'pending');
    await cleanUp(W, 2); // the daily run of that day
    assert.equal((await state(o)).status, 'paid');
  });
});

test('the server looks by itself, with no request from anyone', async () => {
  await withService(
    async ({ W, sumit, order }) => {
      const o = await order();
      const payment = sumit.addPayment({ ExternalIdentifier: o.id });
      let row = null;
      for (let i = 0; i < 50 && !row; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        row = await csvRow(W, o.email, 'paid');
      }
      assert.equal(row?.[8], String(payment));
    },
    { RECONCILE_EVERY_MS: '200' },
  );
});
