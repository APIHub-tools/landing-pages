// The Node server (server/main.mjs): what it does around the pay service. Node 22.13 or newer.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startFakeSumit } from './fake-sumit.mjs';
import { ADMIN_PASSWORD, ORIGIN, buyer, checkout, csvRow, get, raw, startWorker } from './helpers.mjs';

const SUMIT = { SUMIT_COMPANY_ID: '123456', SUMIT_API_KEY: 'fake-key' };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A service with its own state directory, which the test may start a second time.
async function withState(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lp-pay-keep-'));
  const started = [];
  const start = async (options) => {
    const service = await startWorker({ dir, ...options });
    started.push(service);
    return service;
  };
  try {
    await run(start);
  } finally {
    for (const service of started) await service.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

test('the buyers list is still there after a restart', async () => {
  await withState(async (start) => {
    const options = { vars: { PAY_MODE: 'test' }, secrets: { ADMIN_PASSWORD } };
    const first = await start(options);
    const body = buyer();
    const { url } = await (await checkout(first.url, body)).json();
    assert.equal((await fetch(url, { method: 'POST', redirect: 'manual' })).status, 302);
    await first.stop();

    const second = await start(options);
    const row = await csvRow(second.url, body.email, 'test');
    assert.ok(row, 'the order is listed after the restart');
    assert.equal(row[6], 'שולם');
  });
});

test('the daily run starts by itself: a payment SUMIT could not confirm before a restart is confirmed after it', async () => {
  const sumit = await startFakeSumit({ companyId: 123456, apiKey: 'fake-key' });
  try {
    await withState(async (start) => {
      const options = { vars: { PAY_MODE: 'live', SUMIT_BASE_URL: sumit.url }, secrets: { ...SUMIT, ADMIN_PASSWORD } };
      const first = await start(options);
      const body = buyer();
      assert.equal((await checkout(first.url, body)).status, 200);
      const begin = sumit.requests.findLast((r) => r.path === '/billing/payments/beginredirect/');
      const order = new URL(begin.body.RedirectURL).searchParams;
      const payment = sumit.addPayment({ ExternalIdentifier: order.get('o') });
      sumit.setGetDown(true);
      await get(`${first.url}/return?o=${order.get('o')}&t=${order.get('t')}&OG-PaymentID=${payment}`);
      sumit.setGetDown(false);
      assert.equal(await csvRow(first.url, body.email, 'paid'), null);
      await first.stop();

      const second = await start({ ...options, vars: { ...options.vars, DAILY_AFTER_MS: '100' } });
      let row = null;
      for (let i = 0; i < 50 && !row; i++) {
        await sleep(100);
        row = await csvRow(second.url, body.email, 'paid'); // reading the list asks SUMIT nothing
      }
      assert.ok(row, 'the order became paid with no request from the buyer');
      assert.equal(row[8], String(payment));
    });
  } finally {
    await sumit.close();
  }
});

test('SUMIT is sent the public address, whatever host a request names', async () => {
  const sumit = await startFakeSumit({ companyId: 123456, apiKey: 'fake-key' });
  const service = await startWorker({ vars: { PAY_MODE: 'live', SUMIT_BASE_URL: sumit.url }, secrets: SUMIT });
  try {
    const res = await raw(service.url, {
      method: 'POST',
      path: '/checkout',
      headers: { host: 'evil.example', origin: ORIGIN, 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.201' },
      body: JSON.stringify(buyer()),
    });
    assert.equal(res.status, 200, res.text);
    const { body } = sumit.requests.findLast((r) => r.path === '/billing/payments/beginredirect/');
    assert.ok(body.RedirectURL.startsWith(`${service.url}/return?`), body.RedirectURL);
    assert.ok(body.IPNURL.startsWith(`${service.url}/ipn?`), body.IPNURL);
  } finally {
    await service.stop();
    await sumit.close();
  }
});

test('a request line that names another host is refused', async () => {
  const service = await startWorker({ vars: { PAY_MODE: 'test' } });
  try {
    for (const requestPath of ['//evil.example/', 'http://evil.example/', '/\\evil.example/']) {
      assert.equal((await raw(service.url, { path: requestPath })).status, 400, requestPath);
    }
    assert.equal((await raw(service.url, { path: '/' })).status, 200);
  } finally {
    await service.stop();
  }
});

test('a body over 64 KB is refused', async () => {
  const service = await startWorker({ vars: { PAY_MODE: 'test' }, secrets: { ADMIN_PASSWORD } });
  try {
    const body = buyer({ name: 'א'.repeat(40_000) }); // two bytes a letter
    const res = await raw(service.url, {
      method: 'POST',
      path: '/checkout',
      headers: { origin: ORIGIN, 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.202' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 413);
    assert.equal(await csvRow(service.url, body.email, 'all'), null);
  } finally {
    await service.stop();
  }
});

test('the buyer address is read from the header the proxy sets, not from one a client can send', async () => {
  const service = await startWorker({ vars: { PAY_MODE: 'test', CLIENT_IP_HEADER: 'x-real-ip' } });
  const order = (realIp, n) =>
    fetch(`${service.url}/checkout`, {
      method: 'POST',
      // a different cf-connecting-ip on every request: here it is only a header the client wrote
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-real-ip': realIp, 'cf-connecting-ip': `198.51.100.${n}` },
      body: JSON.stringify(buyer()),
    });
  try {
    for (let n = 1; n <= 30; n++) assert.equal((await order('203.0.113.9', n)).status, 200, `order ${n}`);
    const refused = await order('203.0.113.9', 31);
    assert.equal(refused.status, 429);
    assert.deepEqual(await refused.json(), { ok: false, error: 'rate' });
    assert.equal((await order('203.0.113.10', 31)).status, 200);
  } finally {
    await service.stop();
  }
});

test('a checkout that arrives without the header of our proxy is said in the log', async () => {
  const service = await startWorker({ vars: { PAY_MODE: 'test', CLIENT_IP_HEADER: 'x-real-ip' } });
  try {
    assert.equal((await checkout(service.url, buyer())).status, 200); // the helper sends cf-connecting-ip only
    assert.match(service.log(), /no x-real-ip header/);
  } finally {
    await service.stop();
  }
});

test('the daily run cannot be triggered from outside unless the test switch is on', async () => {
  const service = await startWorker({ vars: { PAY_MODE: 'test', PAY_TEST_HOOKS: '' } });
  try {
    assert.equal((await get(`${service.url}/test-hooks/daily?time=${Date.now()}`)).status, 404);
    assert.equal((await get(`${service.url}/test-hooks/reconcile?time=${Date.now()}`)).status, 404);
  } finally {
    await service.stop();
  }
});

test('it does not start with a DELIVERY value that is not JSON', async () => {
  for (const DELIVERY of ['{"course-sites":[', '"text"']) {
    const started = await startWorker({ vars: { PAY_MODE: 'test' }, secrets: { DELIVERY } }).catch((error) => error);
    if (!(started instanceof Error)) await started.stop();
    assert.match(String(started.message), /DELIVERY must be JSON/, DELIVERY);
  }
});

test('it does not start without a public address, or with one that has a path', async () => {
  for (const PUBLIC_URL of ['', 'https://pay.example/pay', 'pay.example']) {
    const started = await startWorker({ vars: { PAY_MODE: 'test', PUBLIC_URL } }).catch((error) => error);
    if (!(started instanceof Error)) await started.stop();
    assert.match(String(started.message), /PUBLIC_URL must be/, `PUBLIC_URL="${PUBLIC_URL}"`);
  }
});

test('it does not start with an interval too long for a timer, which would run without a pause', async () => {
  for (const vars of [{ RECONCILE_EVERY_MS: '3000000000' }, { BACKUP_EVERY_MS: '3000000000' }, { DAILY_AFTER_MS: '3000000000' }]) {
    const started = await startWorker({ vars: { PAY_MODE: 'test', ...vars } }).catch((error) => error);
    if (!(started instanceof Error)) await started.stop();
    assert.ok(started instanceof Error, JSON.stringify(vars));
    assert.match(started.message, new RegExp(Object.keys(vars)[0]));
  }
});
