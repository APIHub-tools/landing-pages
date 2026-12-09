// Test mode end to end: no card, no SUMIT call, no delivery links.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startFakeSumit } from './fake-sumit.mjs';
import {
  ADMIN_PASSWORD, BACK, DELIVERY_LINKS, PRODUCT_NAME,
  adminPage, adminTotals, buyer, checkout, csvRow, get, startWorker,
} from './helpers.mjs';

let sumit, worker, W;

before(async () => {
  // Fully configured for SUMIT, to show that test mode still never calls it.
  sumit = await startFakeSumit({ companyId: 123456, apiKey: 'fake-key' });
  worker = await startWorker({
    vars: { PAY_MODE: 'test', SUMIT_BASE_URL: sumit.url },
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

async function testOrder() {
  const body = buyer();
  const res = await checkout(W, body);
  assert.equal(res.status, 200);
  const answer = await res.json();
  return { answer, email: body.email, q: new URL(answer.url).search.slice(1) };
}

test('GET / reports the mode', async () => {
  assert.deepEqual(await (await get(W)).json(), { ok: true, mode: 'test' });
});

test('test mode: checkout → the test payment page → paid, marked as a test, without links', async () => {
  const order = await testOrder();
  assert.equal(order.answer.ok, true);
  assert.equal(order.answer.test, true);
  assert.match(order.answer.url, new RegExp(`^${W}/test-pay\\?o=[0-9a-f]{24}&t=[0-9a-f]{32}$`));
  const waiting = { ok: true, status: 'pending', test: true, product: { id: 'course-sites', name: PRODUCT_NAME }, amount: 9.99, links: [] };
  assert.deepEqual(await (await get(`${W}/order?${order.q}`)).json(), waiting);

  const page = await get(order.answer.url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html; ?charset=utf-8/i);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const html = await page.text();
  assert.match(html, /<html lang="he" dir="rtl">/);
  assert.match(html, /<form method="post">/);
  for (const part of ['מצב בדיקה: לא מחויב כרטיס', PRODUCT_NAME, '9.99', 'לשלם (בדיקה)', 'לבטל', `href="${BACK}?pay=cancel"`]) {
    assert.ok(html.includes(part), part);
  }
  assert.equal((await (await get(`${W}/order?${order.q}`)).json()).status, 'pending'); // looking does not pay

  const paid = await fetch(order.answer.url, { method: 'POST', redirect: 'manual' });
  assert.equal(paid.status, 302);
  assert.equal(paid.headers.get('location'), `${BACK}thanks/?${order.q}`);
  assert.deepEqual(await (await get(`${W}/order?${order.q}`)).json(), { ...waiting, status: 'paid' });
  assert.equal(sumit.requests.length, 0);
});

test('/test-pay needs the right token', async () => {
  const order = await testOrder();
  const wrong = `${W}/test-pay?${order.q.replace(/t=.{4}/, 't=0000')}`;
  assert.equal((await get(wrong)).status, 404);
  assert.equal((await fetch(wrong, { method: 'POST', redirect: 'manual' })).status, 404);
  assert.equal((await (await get(`${W}/order?${order.q}`)).json()).status, 'pending');
});

test('admin never counts test orders and tags them', async () => {
  const order = await testOrder();
  await fetch(order.answer.url, { method: 'POST', redirect: 'manual' });

  assert.deepEqual(await adminTotals(W), { count: 0, sum: 0 });
  assert.ok(!(await adminPage(W, 'paid')).text.includes(order.email));
  assert.ok(!(await adminPage(W, 'open')).text.includes(order.email));
  for (const tab of ['test', 'all']) {
    const { text } = await adminPage(W, tab);
    assert.ok(text.includes(order.email), tab);
    assert.ok(text.includes('<span class="tag">בדיקה</span>'), tab);
  }
  const row = await csvRow(W, order.email, 'test');
  assert.equal(row[6], 'שולם');
  assert.equal(row[8], 'test'); // provider payment id
  assert.equal(row[10], 'כן'); // the test column
});
