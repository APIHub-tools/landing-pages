// Live mode end to end: the Worker under wrangler dev, SUMIT replaced by the local fake.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startFakeSumit } from './fake-sumit.mjs';
import {
  ADMIN_PASSWORD, BACK, DELIVERY_LINKS, ORIGIN, PRODUCT_NAME,
  adminPage, adminTotals, basicAuth, buyer, checkout, csvRow, get, startWorker,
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
    Currency: 0,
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
    DocumentLanguage: 0,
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
    assert.deepEqual(await orderState(order.q), { ok: true, status: 'failed', test: false, product: PRODUCT, amount: 9.99, links: [] }, reason);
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
  assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'");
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
