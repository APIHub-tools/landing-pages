// How long orders and buyers' details are kept. Live mode with the fake SUMIT, its own service.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startFakeSumit } from './fake-sumit.mjs';
import { ADMIN_PASSWORD, adminPage, adminTotals, buyer, checkout, cleanUp, csvRow, get, pressRefunded, refundRows, startWorker } from './helpers.mjs';

let sumit, worker, W;

before(async () => {
  sumit = await startFakeSumit({ companyId: 123456, apiKey: 'fake-key' });
  worker = await startWorker({
    vars: { PAY_MODE: 'live', SUMIT_BASE_URL: sumit.url },
    secrets: { SUMIT_COMPANY_ID: '123456', SUMIT_API_KEY: 'fake-key', ADMIN_PASSWORD },
  });
  W = worker.url;
});
after(async () => {
  await worker?.stop();
  await sumit?.close();
});

async function liveOrder() {
  const body = buyer();
  assert.equal((await checkout(W, body)).status, 200);
  const begin = sumit.requests.findLast((r) => r.path === '/billing/payments/beginredirect/' && r.body.Customer.EmailAddress === body.email);
  const back = new URL(begin.body.RedirectURL);
  const id = back.searchParams.get('o');
  return { id, q: `o=${id}&t=${back.searchParams.get('t')}`, email: body.email };
}
const report = (order, payment = {}) => get(`${W}/return?${order.q}&OG-PaymentID=${sumit.addPayment({ ExternalIdentifier: order.id, ...payment })}`);
const status = async (order) => (await get(`${W}/order?${order.q}`)).status;

const comeBack = (order, paymentId) => get(`${W}/return?${order.q}&OG-PaymentID=${paymentId}`);
const asked = (id) => sumit.requests.filter((r) => r.path === '/billing/payments/get/' && r.body.PaymentID === id).length;

test('after 30 days unpaid orders are deleted; a paid order stays, and so does an order with a refund waiting', async () => {
  const open = await liveOrder();
  const declined = await liveOrder();
  await report(declined, { ValidPayment: false });
  const unknown = await liveOrder();
  await comeBack(unknown, 999990); // SUMIT says it knows no such payment
  const paid = await liveOrder();
  await report(paid);
  const overcharged = await liveOrder(); // SUMIT took the wrong amount
  const wrong = sumit.addPayment({ ExternalIdentifier: overcharged.id, Amount: 99 });
  await comeBack(overcharged, wrong);

  await cleanUp(W, 29);
  for (const order of [open, declined, unknown, paid, overcharged]) assert.ok(await csvRow(W, order.email), order.email);

  await cleanUp(W, 31);
  for (const order of [open, declined, unknown]) assert.equal(await csvRow(W, order.email), null);
  assert.equal(await status(open), 404);
  assert.deepEqual((await csvRow(W, paid.email, 'paid')).slice(1, 4), ['דנה כהן', paid.email, '0501234567']);
  // The owner still sees whom to pay back.
  assert.deepEqual((await refundRows(W, wrong))[0].slice(1, 4), ['דנה כהן', overcharged.email, '0501234567']);

  assert.equal((await pressRefunded(W, wrong)).status, 303);
  await cleanUp(W, 31);
  assert.equal(await csvRow(W, overcharged.email), null); // sorted out, so the order goes too
});

test('the daily run confirms a payment that SUMIT could not be asked about when the buyer came back', async () => {
  const order = await liveOrder();
  sumit.setGetDown(true);
  try {
    await report(order); // the buyer closed the tab and never asks again
  } finally {
    sumit.setGetDown(false);
  }
  assert.ok(await csvRow(W, order.email, 'open'));
  await cleanUp(W, 0);
  assert.ok(await csvRow(W, order.email, 'paid'));
});

test('a payment SUMIT cannot be asked about for 30 days goes to the owner\'s list, and is put right when SUMIT answers after all', async () => {
  const unpaid = await liveOrder();
  const lone = sumit.addPayment({ ExternalIdentifier: unpaid.id });
  const twice = await liveOrder();
  await report(twice);
  const extra = sumit.addPayment({ ExternalIdentifier: twice.id });
  sumit.setGetDown(true);
  try {
    await comeBack(unpaid, lone);
    await comeBack(twice, extra);
    await cleanUp(W, 29);
    assert.deepEqual(await refundRows(W, lone), []);
    await cleanUp(W, 31);
    const row = (await refundRows(W, lone))[0];
    assert.deepEqual(row.slice(1, 4), ['דנה כהן', unpaid.email, '0501234567']); // the order is kept, with whose it is
    assert.match(row[8], /לא אישר/);
    assert.equal((await refundRows(W, extra)).length, 1);
    const before = asked(lone);
    await cleanUp(W, 31);
    assert.equal(asked(lone), before); // given up: a person looks it up now
  } finally {
    sumit.setGetDown(false);
  }
  // SUMIT answers again and the buyers open their return links once more.
  await comeBack(unpaid, lone);
  await comeBack(twice, extra);
  assert.ok(await csvRow(W, unpaid.email, 'paid'));
  assert.deepEqual(await refundRows(W, lone), []); // it is the order's own payment: nothing to refund
  const double = (await refundRows(W, extra))[0];
  assert.deepEqual([...double.slice(4, 6), double[8]], ['9.99', '₪', 'תשלום כפול']);
});

test('every unconfirmed payment gets its turn in the daily run, also while the others keep failing', async () => {
  const ids = [];
  sumit.setGetDown(true);
  try {
    for (let i = 0; i < 11; i++) {
      const order = await liveOrder();
      ids.push(sumit.addPayment({ ExternalIdentifier: order.id }));
      await comeBack(order, ids.at(-1));
    }
    await cleanUp(W, 0); // ten at a time
    await cleanUp(W, 0);
  } finally {
    sumit.setGetDown(false);
  }
  for (const id of ids) assert.ok(asked(id) >= 2, `payment ${id} was asked about ${asked(id)} time(s)`);
  await cleanUp(W, 0);
  await cleanUp(W, 0); // SUMIT is back: all eleven settle
  assert.equal((await adminPage(W, 'open', 'admin.csv')).text.split('\r\n').filter(Boolean).length, 1); // the header only
});

test('after 7 years the buyer\'s name, email and phone are blanked; the payment stays in the list and in the total', async () => {
  const order = await liveOrder();
  await report(order);
  const totals = await adminTotals(W);
  const row = async () => {
    const { text } = await adminPage(W, 'paid', 'admin.csv');
    return text.split('\r\n').find((l) => l.includes(`"${order.id}"`)).slice(1, -1).split('","');
  };
  const before = await row();

  await cleanUp(W, 7 * 365 - 1);
  assert.deepEqual(await row(), before);
  await cleanUp(W, 7 * 365 + 1);
  const after = await row();
  assert.deepEqual(after.slice(1, 4), ['', '', '']);
  assert.deepEqual([after[0], ...after.slice(4)], [before[0], ...before.slice(4)]);
  assert.deepEqual(await adminTotals(W), totals);
});
