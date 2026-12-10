// Live mode end to end: the Worker under wrangler dev, SUMIT replaced by the local fake.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startFakeSumit } from './fake-sumit.mjs';
import {
  ADMIN_PASSWORD, BACK, DELIVERY_LINKS, ORIGIN, PRODUCT_NAME,
  adminPage, adminTotals, basicAuth, buyer, checkout, cleanUp, csvRow, get, pressRefunded, refundRows, refundsWaiting, startWorker,
} from './helpers.mjs';

const CREDENTIALS = { CompanyID: 123456, APIKey: 'fake-key' };
const PRODUCT = { id: 'course-sites', name: PRODUCT_NAME };
let sumit, worker, W;

before(async () => {
  sumit = await startFakeSumit({ companyId: CREDENTIALS.CompanyID, apiKey: CREDENTIALS.APIKey });
  worker = await startWorker({
    vars: { PAY_MODE: 'live', SUMIT_BASE_URL: sumit.url },
    secrets: {
      SUMIT_COMPANY_ID: '123456',
      SUMIT_API_KEY: 'fake-key',
      ADMIN_PASSWORD,
      DELIVERY: JSON.stringify({ 'course-sites': DELIVERY_LINKS }),
    },
  });
  W = worker.url;
});
after(async () => {
  await worker?.stop();
  await sumit?.close();
});

// Creates a live order and learns its id and token the way SUMIT does: from the beginredirect body.
async function liveOrder(over, from) {
  const body = buyer(over);
  const res = await checkout(W, body, from);
  assert.equal(res.status, 200);
  const begin = sumit.requests.findLast(
    (r) => r.path === '/billing/payments/beginredirect/' && r.body.Customer.EmailAddress === body.email,
  );
  const back = new URL(begin.body.RedirectURL);
  const id = back.searchParams.get('o');
  const token = back.searchParams.get('t');
  return { id, token, q: `o=${id}&t=${token}`, email: body.email, begin, answer: await res.json() };
}

const orderState = async (q) => (await get(`${W}/order?${q}`)).json();
const sumitReturn = (order, paymentId) => get(`${W}/return?${order.q}&OG-CustomerID=550001&OG-PaymentID=${paymentId}&OG-ExternalIdentifier=${order.id}`);
const payFor = (order, payment = {}) => sumitReturn(order, sumit.addPayment({ ExternalIdentifier: order.id, ...payment }));

test('GET / reports the mode', async () => {
  assert.deepEqual(await (await get(W)).json(), { ok: true, mode: 'live' });
});

test('checkout refuses an origin that is not allowed', async () => {
  for (const origin of ['https://evil.example', `${ORIGIN}.evil.example`, null]) {
    const calls = sumit.requests.length;
    const res = await checkout(W, buyer(), { origin });
    assert.equal(res.status, 403, String(origin));
    assert.deepEqual(await res.json(), { ok: false, error: 'origin' });
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    assert.equal(sumit.requests.length, calls);
  }
});

test('CORS: the preflight and the answers echo the allowed origin, never *', async () => {
  const preflight = (origin) => fetch(`${W}/checkout`, {
    method: 'OPTIONS',
    headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
  });
  const pre = await preflight(ORIGIN);
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);
  assert.match(pre.headers.get('access-control-allow-methods'), /POST/);
  assert.match(pre.headers.get('access-control-allow-headers'), /content-type/i);
  assert.equal((await preflight('https://evil.example')).headers.get('access-control-allow-origin'), null);

  // An error answer carries the header too, so the page can read the error code.
  const refused = await checkout(W, buyer({ name: '' }));
  assert.equal(refused.headers.get('access-control-allow-origin'), ORIGIN);

  const local = 'http://127.0.0.1:8787';
  const ok = await checkout(W, buyer({ back: `${local}/course/` }), { origin: local });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('access-control-allow-origin'), local);
});

test('checkout answers 400 with the code of the first invalid field and never reaches SUMIT', async () => {
  const invalid = [
    ['product', { product: 'no-such-product' }],
    ['product', { product: 'constructor' }],
    ['product', { product: undefined }],
    ['name', { name: ' א ' }],
    ['name', { name: 'א'.repeat(81) }],
    ['name', { name: 12345 }],
    ['email', { email: 'dana@example' }],
    ['email', { email: 'dana example@example.com' }],
    ['email', { email: `${'a'.repeat(109)}@example.com` }], // 121 chars
    ['phone', { phone: '12345' }],
    ['phone', { phone: '050-123456' }], // one digit short
    ['phone', { phone: '050-12345678' }], // one digit too many
    ['phone', { phone: '+1 212 555 0100' }],
    ['terms', { terms: false }],
    ['terms', { terms: 'true' }],
    ['back', { back: 'https://evil.example/landing-pages/course/' }],
    ['back', { back: `${ORIGIN}/landing-pages/course` }],
    ['back', { back: `${BACK}?x=1` }],
    ['back', { back: `${BACK}#x` }],
    ['back', { back: '/landing-pages/course/' }],
    ['back', { back: undefined }],
  ];
  const calls = sumit.requests.length;
  for (const [error, over] of invalid) {
    const res = await checkout(W, buyer(over));
    const label = `${error} ${JSON.stringify(over)}`;
    assert.equal(res.status, 400, label);
    assert.deepEqual(await res.json(), { ok: false, error }, label);
  }
  assert.equal((await checkout(W, 'this is not JSON')).status, 400);
  assert.equal(sumit.requests.length, calls);
});

test('name and email at their length limits are accepted', async () => {
  const email = `${'a'.repeat(108)}@example.com`; // 120 chars
  const order = await liveOrder({ name: `  ${'א'.repeat(80)}  `, email });
  assert.equal(order.begin.body.Customer.Name, 'א'.repeat(80));
  assert.equal(order.begin.body.Customer.EmailAddress, email);
});

test('phone numbers are normalised to local digits', async () => {
  const phones = [
    ['050-1234567', '0501234567'],
    ['+972 50-123 4567', '0501234567'],
    ['+972501234567', '0501234567'],
    ['03-1234567', '031234567'],
    ['077 123 4567', '0771234567'],
    ['(050) 123-4567', '0501234567'],
    ['050.123.4567', '0501234567'],
    ['\u200e050-1234567\u200f', '0501234567'], // direction marks from a contact book
  ];
  for (const [typed, stored] of phones) {
    const order = await liveOrder({ phone: typed });
    assert.equal(order.begin.body.Customer.Phone, stored, typed);
  }
});

test('a displayed price equal to the catalogue price is accepted; the charge comes from the catalogue', async () => {
  for (const price of [9.99, '9.99']) {
    const order = await liveOrder({ price });
    assert.equal(order.begin.body.Items[0].UnitPrice, 9.99);
    assert.equal((await orderState(order.q)).amount, 9.99);
  }
});

test('a displayed price that differs from the catalogue → 409 "price" and no order', async () => {
  for (const price of [1, 9.9, '8.99', 'abc']) {
    const body = buyer({ price });
    const calls = sumit.requests.length;
    const res = await checkout(W, body);
    assert.equal(res.status, 409, String(price));
    assert.deepEqual(await res.json(), { ok: false, error: 'price' });
    assert.equal(sumit.requests.length, calls);
    assert.equal(await csvRow(W, body.email), null);
  }
});

test('an extra amount field is ignored', async () => {
  const order = await liveOrder({ amount: 0.01 });
  assert.equal(order.begin.body.Items[0].UnitPrice, 9.99);
  assert.equal((await orderState(order.q)).amount, 9.99);
  assert.equal((await csvRow(W, order.email))[5], '9.99');
});

test('beginredirect carries exactly the agreed body, bound to the new order', async () => {
  const order = await liveOrder({ name: '  דנה כהן ', phone: '+972 50-123 4567' });
  assert.match(order.id, /^[0-9a-f]{24}$/);
  assert.match(order.token, /^[0-9a-f]{32}$/);
  assert.deepEqual(order.begin.body, {
    Credentials: CREDENTIALS,
    Customer: { Name: 'דנה כהן', EmailAddress: order.email, Phone: '0501234567', SearchMode: 1 },
    Items: [
      {
        Item: { Name: PRODUCT_NAME, Description: null, ExternalIdentifier: 'course-sites' },
        Quantity: 1,
        UnitPrice: 9.99,
        Currency: 0,
        Description: null,
      },
    ],
    VATIncluded: true,
    DocumentType: 1,
    DraftDocument: false,
    MaximumPayments: 1,
    RedirectURL: `${W}/return?o=${order.id}&t=${order.token}`,
    CancelRedirectURL: `${BACK}?pay=cancel`,
    IPNURL: `${W}/ipn?o=${order.id}&t=${order.token}`,
    ExternalIdentifier: order.id,
    ExpirationHours: 2,
    Language: 0,
    DocumentDescription: `${PRODUCT_NAME} · ${order.id}`,
    UpdateCustomerOnSuccess: true,
    PreventSavingPaymentMethod: true,
  });
  assert.equal(order.begin.headers['content-type'], 'application/json');
  assert.equal(order.begin.headers.accept, 'application/json');
  // The page gets SUMIT's hosted payment page, and nothing that marks a test.
  assert.deepEqual(order.answer, { ok: true, url: `https://pay.sumit.example/hosted/${order.id}` });
});

test('live happy path: /return verifies the payment with SUMIT and /order hands out the links', async () => {
  const order = await liveOrder();
  assert.deepEqual(await orderState(order.q), { ok: true, status: 'pending', test: false, product: PRODUCT, amount: 9.99, links: [] });

  const paymentId = sumit.addPayment({ ExternalIdentifier: order.id });
  const res = await sumitReturn(order, paymentId);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), `${BACK}thanks/?o=${order.id}&t=${order.token}`);
  assert.deepEqual(sumit.requests.at(-1).body, { Credentials: CREDENTIALS, PaymentID: paymentId });
  assert.equal(sumit.requests.at(-1).path, '/billing/payments/get/');

  assert.deepEqual(await orderState(order.q), { ok: true, status: 'paid', test: false, product: PRODUCT, amount: 9.99, links: DELIVERY_LINKS });
});

test('/order answers allowed origins with CORS', async () => {
  const order = await liveOrder();
  const allowed = await get(`${W}/order?${order.q}`, { origin: ORIGIN });
  assert.equal(allowed.headers.get('access-control-allow-origin'), ORIGIN);
  const other = await get(`${W}/order?${order.q}`, { origin: 'https://evil.example' });
  assert.equal(other.headers.get('access-control-allow-origin'), null);
});

test('the IPN and the redirect together make one paid order, and paid_at is written once', async () => {
  const order = await liveOrder();
  const paymentId = sumit.addPayment({ ExternalIdentifier: order.id, DocumentID: 880777 });
  const totals = await adminTotals(W);

  const ipn = await fetch(`${W}/ipn?${order.q}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ PaymentID: paymentId }),
  });
  assert.equal(ipn.status, 200);
  assert.deepEqual(await ipn.json(), { ok: true, status: 'paid' });
  const paidAt = (await csvRow(W, order.email, 'paid')).at(-1);
  assert.match(paidAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

  await new Promise((resolve) => setTimeout(resolve, 30)); // a second write would get a later time
  const calls = sumit.requests.length;
  assert.equal((await sumitReturn(order, paymentId)).status, 302);
  assert.equal(sumit.requests.length, calls); // already paid: nothing to verify again

  const row = await csvRow(W, order.email, 'paid');
  assert.equal(row.at(-1), paidAt);
  assert.ok(row.includes(String(paymentId)) && row.includes('880777'));
  const after = await adminTotals(W);
  assert.equal(after.count, totals.count + 1);
  assert.equal(after.sum.toFixed(2), (totals.sum + 9.99).toFixed(2));
});

test('/ipn finds the payment id in every shape SUMIT may send', async () => {
  const shapes = [
    ['JSON', { 'content-type': 'application/json' }, (id) => JSON.stringify({ PaymentID: id })],
    ['nested JSON sent as text/plain', { 'content-type': 'text/plain' }, (id) => JSON.stringify({ Data: { Payment: { ID: id } } })],
    ['JSON with a Payment object', { 'content-type': 'application/json' }, (id) => JSON.stringify({ Payment: { ID: id } })],
    ['form-encoded', { 'content-type': 'application/x-www-form-urlencoded' }, (id) => `OG-CustomerID=550001&OG-PaymentID=${id}`],
    ['form-encoded with dotted keys', { 'content-type': 'application/x-www-form-urlencoded' }, (id) => `Payment.ID=${id}`],
  ];
  for (const [label, headers, body] of shapes) {
    const order = await liveOrder();
    const paymentId = sumit.addPayment({ ExternalIdentifier: order.id });
    const res = await fetch(`${W}/ipn?${order.q}`, { method: 'POST', headers, body: body(paymentId) });
    assert.equal(res.status, 200, label);
    assert.deepEqual(await res.json(), { ok: true, status: 'paid' }, label);
    assert.equal((await orderState(order.q)).status, 'paid', label);
  }
  const order = await liveOrder();
  const viaQuery = await get(`${W}/ipn?${order.q}&PaymentID=${sumit.addPayment({ ExternalIdentifier: order.id })}`);
  assert.deepEqual(await viaQuery.json(), { ok: true, status: 'paid' });
});

test('/ipn answers 202 when the payment cannot be verified, and the order stays pending', async () => {
  const order = await liveOrder();
  const unknownToSumit = 999999;
  for (const init of [{ method: 'POST' }, { method: 'POST', body: `OG-PaymentID=${unknownToSumit}` }, { method: 'POST', body: 'PaymentID=abc' }]) {
    const res = await fetch(`${W}/ipn?${order.q}`, init);
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { ok: false, status: 'pending' });
  }
  assert.equal((await orderState(order.q)).status, 'pending');
});

test('a payment SUMIT could not confirm at the redirect is checked again when the thanks page asks', async () => {
  const order = await liveOrder();
  const paymentId = sumit.addPayment({ ExternalIdentifier: order.id });
  sumit.setGetDown(true);
  try {
    assert.equal((await sumitReturn(order, paymentId)).status, 302);
    assert.equal((await orderState(order.q)).status, 'pending'); // SUMIT is still down
  } finally {
    sumit.setGetDown(false);
  }
  const state = await orderState(order.q);
  assert.equal(state.status, 'paid');
  assert.deepEqual(state.links, DELIVERY_LINKS);
  assert.equal((await csvRow(W, order.email))[8], String(paymentId));
});

test('an order with no payment reported never makes /order call SUMIT, and another order\'s payment is not asked about twice', async () => {
  const gets = () => sumit.requests.filter((r) => r.path === '/billing/payments/get/').length;
  const order = await liveOrder();
  let before = gets();
  assert.equal((await orderState(order.q)).status, 'pending');
  assert.equal(gets(), before);

  const other = await liveOrder();
  const foreign = sumit.addPayment({ ExternalIdentifier: other.id });
  sumit.setGetDown(true);
  try {
    await sumitReturn(order, foreign); // remembered: SUMIT could not be asked
  } finally {
    sumit.setGetDown(false);
  }
  assert.equal((await orderState(order.q)).status, 'pending'); // asked now: it is the other order's payment
  before = gets();
  assert.equal((await orderState(order.q)).status, 'pending');
  assert.equal(gets(), before); // dropped, not asked again
  assert.equal((await orderState(other.q)).status, 'pending');
});

test('a payment that belongs to another order does not pay this one', async () => {
  const mine = await liveOrder();
  const theirs = await liveOrder();
  const theirPayment = sumit.addPayment({ ExternalIdentifier: theirs.id });

  assert.equal((await sumitReturn(mine, theirPayment)).status, 302);
  const ipn = await fetch(`${W}/ipn?${mine.q}&OG-PaymentID=${theirPayment}`, { method: 'POST' });
  assert.deepEqual(await ipn.json(), { ok: true, status: 'pending' });

  assert.deepEqual(await orderState(mine.q), { ok: true, status: 'pending', test: false, product: PRODUCT, amount: 9.99, links: [] });
  assert.equal((await orderState(theirs.q)).status, 'pending');
});

test('a wrong payment marks the order failed with its reason; a later valid payment still pays it', async () => {
  const wrongPayments = [
    [{ Amount: 1 }, 'amount 1'],
    [{ Amount: 10.05 }, 'amount 10.05'],
    [{ Amount: undefined }, 'amount'],
    [{ ValidPayment: false }, 'not valid'],
    [{ Currency: 1 }, 'currency 1'],
    [{ Currency: 'USD' }, 'currency USD'],
  ];
  for (const [wrong, reason] of wrongPayments) {
    const order = await liveOrder();
    const paymentId = sumit.addPayment({ ExternalIdentifier: order.id, ...wrong });
    await sumitReturn(order, paymentId);
    const failed = { ok: true, status: 'failed', test: false, product: PRODUCT, amount: 9.99, links: [] };
    // A valid payment took the buyer's money even though it did not fit the order: the page is told so.
    assert.deepEqual(await orderState(order.q), wrong.ValidPayment === false ? failed : { ...failed, charged: true }, reason);
    // The owner can see which SUMIT payment was refused and why.
    const row = await csvRow(W, order.email, 'open');
    assert.ok(row[12].includes(String(paymentId)) && row[12].includes(reason), row[12]);
    await payFor(order);
    assert.equal((await orderState(order.q)).status, 'paid');
    assert.equal((await csvRow(W, order.email, 'paid'))[12], ''); // a paid order shows no old failure
  }
});

test('shekel payments within five agorot are accepted, and a paid order stays paid', async () => {
  for (const fine of [{ Amount: 9.95 }, { Currency: 'ILS' }, { Currency: '0' }, { Currency: undefined }]) {
    const order = await liveOrder();
    await payFor(order, fine);
    assert.equal((await orderState(order.q)).status, 'paid', JSON.stringify(fine));
    await payFor(order, { ValidPayment: false });
    assert.equal((await orderState(order.q)).status, 'paid');
  }
});

test('a second valid payment on a paid order is listed once for a manual refund; the order keeps its first payment', async () => {
  const order = await liveOrder();
  const first = sumit.addPayment({ ExternalIdentifier: order.id });
  await sumitReturn(order, first);
  await sumitReturn(order, first); // the same payment reported again is not a second payment
  assert.deepEqual(await refundRows(W, first), []);
  const waiting = await refundsWaiting(W);
  const totals = await adminTotals(W);

  const second = sumit.addPayment({ ExternalIdentifier: order.id, DocumentID: 880902 }); // paid again from another tab
  assert.equal((await sumitReturn(order, second)).status, 302);
  const ipn = await fetch(`${W}/ipn?${order.q}`, { method: 'POST', body: `OG-PaymentID=${second}` });
  assert.deepEqual(await ipn.json(), { ok: true, status: 'paid' });

  const rows = await refundRows(W, second);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].slice(1), ['דנה כהן', order.email, '0501234567', '9.99', '₪', String(second), '880902', 'תשלום כפול', String(first), 'מחכה לטיפול', order.id]);
  assert.equal(await refundsWaiting(W), waiting + 1);
  assert.equal((await csvRow(W, order.email, 'paid'))[8], String(first));
  assert.deepEqual(await adminTotals(W), totals); // one order, counted once
});

test('on a paid order only its own valid payment is listed: not a declined one, another order\'s or an unknown id', async () => {
  const order = await liveOrder();
  await payFor(order);
  const other = await liveOrder();
  const waiting = await refundsWaiting(W);
  const notOurs = [
    sumit.addPayment({ ExternalIdentifier: order.id, ValidPayment: false }),
    sumit.addPayment({ ExternalIdentifier: other.id }),
    999998,
  ];
  for (const id of notOurs) {
    await sumitReturn(order, id);
    assert.deepEqual(await refundRows(W, id), [], String(id));
  }
  assert.equal(await refundsWaiting(W), waiting);
  assert.equal((await orderState(other.q)).status, 'pending');
});

test('two payments confirmed at the same moment: one pays the order, the other is listed for a refund', async () => {
  const order = await liveOrder();
  const ids = [sumit.addPayment({ ExternalIdentifier: order.id }), sumit.addPayment({ ExternalIdentifier: order.id })].map(String);
  sumit.setGetDelay(150); // both requests read the order as unpaid before either one writes
  try {
    await Promise.all(ids.map((id) => sumitReturn(order, id)));
  } finally {
    sumit.setGetDelay(0);
  }
  const kept = (await csvRow(W, order.email, 'paid'))[8];
  assert.ok(ids.includes(kept), kept);
  const extra = ids.find((id) => id !== kept);
  assert.equal((await refundRows(W, extra)).length, 1);
  assert.deepEqual(await refundRows(W, kept), []);
});

test('a second payment SUMIT could not confirm is checked by the daily run; the thanks page of a paid order never waits for SUMIT', async () => {
  const gets = (id) => sumit.requests.filter((r) => r.path === '/billing/payments/get/' && (id == null || r.body.PaymentID === id)).length;
  const order = await liveOrder();
  await payFor(order);
  const second = sumit.addPayment({ ExternalIdentifier: order.id });
  sumit.setGetDown(true);
  try {
    await sumitReturn(order, second);
    const before = gets();
    assert.equal((await orderState(order.q)).status, 'paid');
    assert.equal(gets(), before); // the buyer who paid gets the links without a call to SUMIT
    assert.deepEqual(await refundRows(W, second), []);
  } finally {
    sumit.setGetDown(false);
  }
  await cleanUp(W, 0);
  assert.equal((await refundRows(W, second)).length, 1);
  const asked = gets(second);
  await cleanUp(W, 0);
  assert.equal(gets(second), asked); // checked once, not every day
});

test('a payment reported while SUMIT was down is not forgotten when another payment pays the order', async () => {
  const order = await liveOrder();
  const lost = sumit.addPayment({ ExternalIdentifier: order.id });
  sumit.setGetDown(true);
  try {
    await sumitReturn(order, lost); // charged, and the buyer saw no confirmation
  } finally {
    sumit.setGetDown(false);
  }
  const again = sumit.addPayment({ ExternalIdentifier: order.id }); // so the buyer paid again
  await sumitReturn(order, again);
  assert.equal((await csvRow(W, order.email, 'paid'))[8], String(again));

  await cleanUp(W, 0);
  const rows = await refundRows(W, lost);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].slice(8, 10), ['תשלום כפול', String(again)]);
});

test('an order remembers at most five payments SUMIT could not be asked about', async () => {
  const order = await liveOrder();
  const ids = [999901, 999902, 999903, 999904, 999905, 999906];
  sumit.setGetDown(true);
  try {
    for (const id of ids) await sumitReturn(order, id);
  } finally {
    sumit.setGetDown(false);
  }
  const before = sumit.requests.length;
  await cleanUp(W, 0); // the daily run asks about what was kept
  const asked = sumit.requests.slice(before).map((r) => r.body.PaymentID).filter((id) => ids.includes(id)).sort();
  assert.deepEqual(asked, ids.slice(0, 5));
});

test('a payment id SUMIT says it does not know is not kept, on an open order or on a paid one', async () => {
  const open = await liveOrder();
  const paid = await liveOrder();
  await payFor(paid);
  await sumitReturn(open, 999911);
  await sumitReturn(paid, 999912);
  const before = sumit.requests.length;
  assert.equal((await orderState(open.q)).status, 'pending');
  assert.equal((await orderState(paid.q)).status, 'paid');
  await cleanUp(W, 0);
  assert.deepEqual(sumit.requests.slice(before).filter((r) => [999911, 999912].includes(r.body.PaymentID)), []);
});

test('a valid payment of the wrong amount is listed for a refund, also after the order is paid properly; a declined card is not', async () => {
  const order = await liveOrder();
  const wrong = sumit.addPayment({ ExternalIdentifier: order.id, Amount: 1 });
  await sumitReturn(order, wrong);
  await sumitReturn(order, wrong);
  let rows = await refundRows(W, wrong);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].slice(4, 11), ['1.00', '₪', String(wrong), '880001', 'הסכום או המטבע לא התאימו להזמנה', '', 'מחכה לטיפול']);
  const dollars = sumit.addPayment({ ExternalIdentifier: order.id, Currency: 'USD' });
  await sumitReturn(order, dollars);
  assert.deepEqual((await refundRows(W, dollars))[0].slice(4, 6), ['9.99', 'USD']); // not shown as shekels

  const declined = sumit.addPayment({ ExternalIdentifier: order.id, ValidPayment: false });
  await sumitReturn(order, declined);
  assert.deepEqual(await refundRows(W, declined), []);

  const good = sumit.addPayment({ ExternalIdentifier: order.id });
  await sumitReturn(order, good);
  rows = await refundRows(W, wrong);
  assert.equal(rows.length, 1);
  assert.equal(rows[0][9], String(good)); // the payment that stays on the order
  assert.deepEqual(await refundRows(W, good), []);
});

test('the owner marks a refund as done and can take the mark back; only the admin page\'s own form may do it', async () => {
  const order = await liveOrder();
  await payFor(order);
  const second = sumit.addPayment({ ExternalIdentifier: order.id });
  await sumitReturn(order, second);
  const waiting = await refundsWaiting(W);
  const state = async () => (await refundRows(W, second))[0][10];

  assert.equal((await pressRefunded(W, second, { headers: {} })).status, 401);
  assert.equal((await pressRefunded(W, second, { headers: basicAuth('wrong') })).status, 401);
  // Another site can make the browser send the remembered password, but it cannot read the page's token.
  assert.equal((await pressRefunded(W, second, { token: '' })).status, 403);
  assert.equal((await pressRefunded(W, second, { token: 'a'.repeat(64) })).status, 403);
  assert.equal(await state(), 'מחכה לטיפול');
  assert.equal(await refundsWaiting(W), waiting);

  const res = await pressRefunded(W, second);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), `${W}/admin?show=refunds`);
  assert.match(await state(), /^טופל \d\d\/\d\d\/\d{4}/);
  assert.equal(await refundsWaiting(W), waiting - 1);
  const { text } = await adminPage(W, 'refunds');
  assert.ok(text.includes(String(second)) && text.includes(order.email));

  assert.equal((await pressRefunded(W, second)).status, 303); // a double click, or an old tab: the list again, no error
  assert.match(await state(), /^טופל /);

  assert.equal((await pressRefunded(W, second, { undo: true })).status, 303); // pressed on the wrong row
  assert.equal(await state(), 'מחכה לטיפול');
  assert.equal(await refundsWaiting(W), waiting);
  assert.equal((await pressRefunded(W, 424242)).status, 404); // not in the list
});

test('a wrong token or an unknown order → 404 on every route, and nothing changes', async () => {
  const order = await liveOrder();
  const paymentId = sumit.addPayment({ ExternalIdentifier: order.id });
  for (const q of [`o=${order.id}&t=${'0'.repeat(32)}`, `o=${'0'.repeat(24)}&t=${order.token}`, `o=${order.id}`, '']) {
    const back = await get(`${W}/return?${q}&OG-PaymentID=${paymentId}`);
    assert.equal(back.status, 404, q);
    assert.match(back.headers.get('content-type'), /^text\/plain/);
    const state = await get(`${W}/order?${q}`);
    assert.equal(state.status, 404, q);
    assert.deepEqual(await state.json(), { ok: false });
    assert.equal((await fetch(`${W}/ipn?${q}&OG-PaymentID=${paymentId}`, { method: 'POST' })).status, 404, q);
  }
  assert.equal((await orderState(order.q)).status, 'pending');
});

test('a SUMIT failure answers 502 "provider" and keeps the lead as an open order', async () => {
  sumit.failNextBegin('Card processing is unavailable');
  const body = buyer();
  const res = await checkout(W, body);
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { ok: false, error: 'provider' });
  const row = await csvRow(W, body.email, 'open');
  assert.equal(row[6], 'ממתין');
  assert.equal(row[12], 'Card processing is unavailable');
});

test('/test-pay refuses a live order', async () => {
  const order = await liveOrder();
  assert.equal((await get(`${W}/test-pay?${order.q}`)).status, 404);
  assert.equal((await fetch(`${W}/test-pay?${order.q}`, { method: 'POST', redirect: 'manual' })).status, 404);
  assert.equal((await orderState(order.q)).status, 'pending');
});

test('one IP may hold 30 unpaid orders within ten minutes; the next is refused, and paid orders do not count', async () => {
  const ip = '203.0.113.77';
  // Many buyers share one address (a mobile carrier, an office): the ones who paid must not block the rest.
  const paid = await liveOrder({}, { ip });
  await payFor(paid);
  for (let i = 1; i <= 30; i++) assert.equal((await checkout(W, buyer(), { ip })).status, 200, `checkout ${i}`);
  const next = buyer();
  const res = await checkout(W, next, { ip });
  assert.equal(res.status, 429);
  assert.deepEqual(await res.json(), { ok: false, error: 'rate' });
  assert.equal(await csvRow(W, next.email), null);
  assert.equal((await checkout(W, buyer(), { ip: '203.0.113.78' })).status, 200);
});

test('the addresses of one IPv6 /64 network share one limit', async () => {
  // A home line or a phone holds a whole /64: its addresses are one buyer.
  for (let i = 1; i <= 30; i++) assert.equal((await checkout(W, buyer(), { ip: `2001:db8:77:1::${i.toString(16)}` })).status, 200, `checkout ${i}`);
  assert.equal((await checkout(W, buyer(), { ip: '2001:db8:77:1:aaaa:bbbb:cccc:dddd' })).status, 429);
  assert.equal((await checkout(W, buyer(), { ip: '2001:DB8:77:1::ffff' })).status, 429);
  assert.equal((await checkout(W, buyer(), { ip: '2001:db8:77:2::1' })).status, 200);
});

test('admin asks for the password', async () => {
  for (const path of ['/admin', '/admin.csv', '/admin?show=all']) {
    for (const headers of [{}, basicAuth('wrong'), basicAuth(''), basicAuth(`${ADMIN_PASSWORD}x`), { authorization: 'Bearer x' }, { authorization: 'Basic %%%' }]) {
      const res = await get(W + path, headers);
      assert.equal(res.status, 401, `${path} ${JSON.stringify(headers)}`);
      assert.equal(res.headers.get('www-authenticate'), 'Basic realm="lp-pay", charset="UTF-8"');
      assert.ok(!(await res.text()).includes('@example.com'));
    }
  }
  assert.equal((await get(`${W}/admin`, basicAuth(ADMIN_PASSWORD, 'any-user-name'))).status, 200);
});

test('admin lists the buyers, newest first, with every value HTML-escaped', async () => {
  const paid = await liveOrder({
    name: '<script>alert(1)</script> דנה',
    phone: '+972 50-765 4321',
    utm: { utm_source: '<b>fb</b>', utm_campaign: 'winter"sale', not_a_utm_key: 'dropped-value' },
  });
  const paymentId = sumit.addPayment({ ExternalIdentifier: paid.id, DocumentID: 880123 });
  await sumitReturn(paid, paymentId);
  const pending = await liveOrder({ name: 'יוסי ממתין' });
  const failed = await liveOrder({ name: 'רון נכשל' });
  await payFor(failed, { ValidPayment: false });

  const { res, text } = await adminPage(W); // the default tab: paid
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/html; ?charset=utf-8/i);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-robots-tag'), 'noindex');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'");
  assert.match(text, /<html lang="he" dir="rtl">/);
  assert.doesNotMatch(text, /<script|javascript:|\son\w+=/i); // no JavaScript, and the name did not become markup
  assert.ok(text.includes('&lt;script&gt;alert(1)&lt;/script&gt; דנה'));
  assert.ok(text.includes('&lt;b&gt;fb&lt;/b&gt; / winter&quot;sale'));
  assert.ok(!text.includes('dropped-value'));
  const today = new Date().toLocaleDateString('en-GB', { timeZone: 'Asia/Jerusalem' }); // dd/MM/yyyy
  assert.match(text, new RegExp(`>${today} \\d\\d:\\d\\d<`));
  for (const value of [paid.email, '0507654321', PRODUCT_NAME, '9.99', 'שולם', String(paymentId), '880123']) {
    assert.ok(text.includes(value), value);
  }
  assert.ok(!text.includes(pending.email) && !text.includes(failed.email));
  assert.ok(text.includes('href="/admin.csv?show=paid"'));

  const open = (await adminPage(W, 'open')).text;
  assert.ok(open.includes(pending.email) && open.includes('ממתין'));
  assert.ok(open.includes(failed.email) && open.includes('נכשל'));
  assert.ok(open.indexOf(failed.email) < open.indexOf(pending.email)); // newest first
  assert.ok(!open.includes(paid.email));
  assert.ok(open.includes('href="/admin.csv?show=open"'));

  const all = (await adminPage(W, 'all')).text;
  for (const order of [paid, pending, failed]) assert.ok(all.includes(order.email));
  assert.ok(!all.includes('class="tag"')); // no test orders here

  assert.ok(!(await adminPage(W, 'test')).text.includes('@example.com'));
});

test('long tracking values are cut to 200 characters', async () => {
  const order = await liveOrder({ utm: { utm_source: 's'.repeat(300) } });
  const source = (await csvRow(W, order.email))[7];
  assert.equal(source, 's'.repeat(200));
});

test('admin.csv: UTF-8 with a BOM, the same rows, and cells that would start a formula are defused', async () => {
  const names = ['=HYPERLINK("http://x","y")', '+SUM(1)', '-SUM(1)', '@SUM(1)'];
  const orders = [];
  for (const name of names) {
    const order = await liveOrder({ name });
    await payFor(order);
    orders.push(order);
  }
  const unpaid = await liveOrder();

  const res = await get(`${W}/admin.csv?show=paid`, basicAuth(ADMIN_PASSWORD));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/csv; ?charset=utf-8/i);
  assert.match(res.headers.get('content-disposition'), /^attachment/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-robots-tag'), 'noindex');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf]);

  const lines = new TextDecoder().decode(bytes).split('\r\n');
  const expected = [`"'=HYPERLINK(""http://x"",""y"")"`, `"'+SUM(1)"`, `"'-SUM(1)"`, `"'@SUM(1)"`];
  orders.forEach((order, i) => {
    const line = lines.find((l) => l.includes(`"${order.email}"`));
    assert.ok(line.includes(`,${expected[i]},"${order.email}","0501234567","${PRODUCT_NAME}","9.99","שולם","facebook / december",`), line);
    assert.ok(line.includes(`"${order.id}"`));
  });
  assert.ok(!lines.some((l) => l.includes(unpaid.email)));
  assert.ok((await csvRow(W, unpaid.email, 'open')) !== null);
});

test('an IPv4 address written the IPv6 way (::ffff:a.b.c.d) is limited as that address, not together with all the others', async () => {
  for (let i = 1; i <= 30; i++) assert.equal((await checkout(W, buyer(), { ip: '::ffff:203.0.113.91' })).status, 200, `checkout ${i}`);
  assert.equal((await checkout(W, buyer(), { ip: '203.0.113.91' })).status, 429);
  assert.equal((await checkout(W, buyer(), { ip: '::FFFF:203.0.113.91' })).status, 429);
  assert.equal((await checkout(W, buyer(), { ip: '::ffff:203.0.113.92' })).status, 200);
});

test('an order can make the service ask SUMIT about 20 payment ids and no more; what it kept earlier is still checked by the daily run', async () => {
  const order = await liveOrder();
  const asks = (ids) => sumit.requests.filter((r) => r.path === '/billing/payments/get/' && ids.includes(r.body.PaymentID)).length;
  const real = sumit.addPayment({ ExternalIdentifier: order.id });
  sumit.setGetDown(true);
  try {
    await sumitReturn(order, real); // kept for later; SUMIT gave no answer, so it does not count
  } finally {
    sumit.setGetDown(false);
  }
  const made = Array.from({ length: 25 }, (_, i) => 777001 + i); // ids anyone holding the order's link can send
  for (const id of made) await sumitReturn(order, id);
  assert.equal(asks(made), 20);

  const before = asks([real]);
  assert.equal((await orderState(order.q)).status, 'pending'); // the thanks page asking does not get past the limit either
  assert.equal(asks([real]), before);
  await cleanUp(W, 0);
  assert.equal((await orderState(order.q)).status, 'paid');
  assert.equal((await csvRow(W, order.email, 'paid'))[8], String(real));
});

test('the buyer of an order that failed on a valid payment is told the card was charged; a declined card is not', async () => {
  const order = await liveOrder();
  await payFor(order, { ValidPayment: false });
  let state = await orderState(order.q);
  assert.equal(state.status, 'failed');
  assert.equal(state.charged, undefined);
  await payFor(order, { Amount: 1 });
  state = await orderState(order.q);
  assert.equal(state.status, 'failed');
  assert.equal(state.charged, true);
});

test('a payment with no document (SUMIT sends 0) shows no document number', async () => {
  const order = await liveOrder();
  await payFor(order, { DocumentID: 0 });
  const row = await csvRow(W, order.email, 'paid');
  assert.equal(row[6], 'שולם');
  assert.equal(row[9], '');
});
