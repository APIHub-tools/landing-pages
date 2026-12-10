// The whole product from one server: the sale page's files beside the pay service, the health answer,
// and the buyers list on a port of its own.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startFakeSumit } from './fake-sumit.mjs';
import { ADMIN_PASSWORD, basicAuth, buyer, checkout, freePort, get, pressRefunded, raw, startWorker } from './helpers.mjs';

// A small site: a sale page, its thanks page, one stylesheet, and files that must never reach a visitor.
async function withSite(run, { vars = {}, secrets = {} } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lp-site-test-'));
  const site = path.join(dir, 'site');
  await mkdir(path.join(site, 'thanks'), { recursive: true });
  await mkdir(path.join(site, 'assets'));
  await mkdir(path.join(site, '.git'));
  await writeFile(path.join(site, 'index.html'), '<!doctype html><title>דף המכירה</title>');
  await writeFile(path.join(site, 'thanks', 'index.html'), '<!doctype html><title>תודה</title>');
  await writeFile(path.join(site, 'assets', 'lp.css'), 'body{margin:0}');
  await writeFile(path.join(site, '.env'), 'NOT-FOR-VISITORS');
  await writeFile(path.join(site, '.git', 'config'), 'NOT-FOR-VISITORS');
  await writeFile(path.join(site, 'notes.md'), 'NOT-FOR-VISITORS');
  await writeFile(path.join(dir, 'outside.html'), 'NOT-FOR-VISITORS');
  let service;
  try {
    service = await startWorker({ vars: { PAY_MODE: 'test', SITE_DIR: site, ...vars }, secrets });
    await run(service);
  } finally {
    await service?.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

test('the sale page, its thanks page and their files come from the server itself', async () => {
  await withSite(async ({ url }) => {
    const home = await get(`${url}/`);
    assert.equal(home.status, 200);
    assert.equal(home.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(home.headers.get('cache-control'), 'no-cache'); // a changed page shows at once
    assert.match(await home.text(), /דף המכירה/);
    assert.match(await (await get(`${url}/thanks/`)).text(), /תודה/);
    const css = await get(`${url}/assets/lp.css`);
    assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');
    assert.equal(await css.text(), 'body{margin:0}');
    const head = await fetch(`${url}/`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(Buffer.byteLength('<!doctype html><title>דף המכירה</title>')));
    assert.equal(await head.text(), '');
  });
});

test('a folder asked without its slash goes to the folder and keeps the query', async () => {
  await withSite(async ({ url }) => {
    const res = await get(`${url}/thanks?o=abc&t=def`);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/thanks/?o=abc&t=def');
  });
});

test('only the pages are served: no dotfile, no other kind of file, nothing outside the folder', async () => {
  await withSite(async ({ url }) => {
    const paths = [
      '/.env', '/.git/config', '/notes.md', '/../outside.html', '/thanks/../../outside.html', '/..%2foutside.html',
      '/%2e%2e/outside.html', '/thanks/..%2f..%2foutside.html', '/assets/..%2f..%2foutside.html', '/%00', '/%zz',
    ];
    for (const requestPath of paths) {
      const res = await raw(url, { path: requestPath });
      assert.notEqual(res.status, 200, requestPath);
      assert.doesNotMatch(res.text, /NOT-FOR-VISITORS/, requestPath);
    }
  });
});

test('a page that did not change is not sent again', async () => {
  await withSite(async ({ url }) => {
    const first = await get(`${url}/`);
    const modified = first.headers.get('last-modified');
    assert.ok(modified);
    const again = await get(`${url}/`, { 'if-modified-since': modified });
    assert.equal(again.status, 304);
    assert.equal(await again.text(), '');
    // A browser that holds a NEWER copy (the page was changed and then put back) must get the page again:
    // after going back to an earlier version the file carries its earlier time.
    const newer = new Date(Date.parse(modified) + 3_600_000).toUTCString();
    assert.equal((await get(`${url}/`, { 'if-modified-since': newer })).status, 200);
  });
});

test('a visitor buys on the page the server serves: its own address needs no ALLOWED_ORIGINS', async () => {
  await withSite(
    async ({ url }) => {
      const res = await checkout(url, buyer({ back: `${url}/` }), { origin: url });
      assert.equal(res.status, 200);
      const { url: payUrl } = await res.json();
      assert.ok(payUrl.startsWith(`${url}/test-pay?`), payUrl);
      const paid = await fetch(payUrl, { method: 'POST', redirect: 'manual' });
      const thanks = paid.headers.get('location');
      assert.ok(thanks.startsWith(`${url}/thanks/?o=`), thanks);
      assert.match(await (await get(thanks)).text(), /תודה/);
      // Another site still cannot order here.
      assert.equal((await checkout(url, buyer({ back: `${url}/` }), { origin: 'https://elsewhere.example' })).status, 403);
    },
    { vars: { ALLOWED_ORIGINS: '' } },
  );
});

test('/healthz says the server is up, in which mode, and which revision runs', async () => {
  await withSite(
    async ({ url }) => {
      const res = await get(`${url}/healthz`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, revision: 'abc1234', mode: 'test' });
    },
    { vars: { REVISION: 'abc1234' } },
  );
});

test('with a port of its own, the buyers list answers only there', async () => {
  const adminPort = await freePort();
  const adminUrl = `http://127.0.0.1:${adminPort}`;
  await withSite(
    async ({ url }) => {
      // The pages' address knows no buyers list at all, with or without the password.
      for (const p of ['/admin', '/admin.csv', '/admin?show=all', '/admin/refunded']) {
        assert.equal((await get(`${url}${p}`, basicAuth(ADMIN_PASSWORD))).status, 404, p);
      }
      assert.equal((await fetch(`${url}/admin/refunded`, { method: 'POST', headers: basicAuth(ADMIN_PASSWORD), body: 'payment=1' })).status, 404);

      assert.equal((await get(`${adminUrl}/admin`)).status, 401);
      const list = await get(`${adminUrl}/admin`, basicAuth(ADMIN_PASSWORD));
      assert.equal(list.status, 200);
      assert.match(await list.text(), /id="paid-count"/);
      assert.equal((await get(`${adminUrl}/admin.csv`, basicAuth(ADMIN_PASSWORD))).status, 200);
      // The admin's own form post answers there too (here: refused for its missing token, not "not found").
      const post = await fetch(`${adminUrl}/admin/refunded`, { method: 'POST', headers: basicAuth(ADMIN_PASSWORD), body: 'payment=1' });
      assert.equal(post.status, 403);
      // And the admin's address serves nothing else: no page, no checkout, no health answer.
      for (const p of ['/', '/thanks/', '/assets/lp.css', '/healthz', '/order']) assert.equal((await get(`${adminUrl}${p}`)).status, 404, p);
      assert.equal((await checkout(adminUrl, buyer({ back: `${url}/` }), { origin: url })).status, 404);
    },
    { vars: { ADMIN_PORT: String(adminPort), ADMIN_URL: adminUrl }, secrets: { ADMIN_PASSWORD } },
  );
});

test('after a form post the buyers list sends the owner back to its own address, not to the pages', async () => {
  const sumit = await startFakeSumit({ companyId: 123456, apiKey: 'fake-key' });
  const adminPort = await freePort();
  const adminUrl = `http://127.0.0.1:${adminPort}`;
  try {
    await withSite(
      async ({ url }) => {
        assert.equal((await checkout(url, buyer({ back: `${url}/` }), { origin: url })).status, 200);
        const begin = sumit.requests.findLast((r) => r.path === '/billing/payments/beginredirect/');
        const payment = sumit.addPayment({ ExternalIdentifier: begin.body.ExternalIdentifier, Amount: 5 }); // the wrong amount: a refund is due
        await get(`${url}/return${new URL(begin.body.RedirectURL).search}&OG-PaymentID=${payment}`);
        const res = await pressRefunded(adminUrl, payment);
        assert.equal(res.status, 303);
        assert.equal(res.headers.get('location'), `${adminUrl}/admin?show=refunds`);
      },
      {
        vars: { PAY_MODE: 'live', SUMIT_BASE_URL: sumit.url, ADMIN_PORT: String(adminPort), ADMIN_URL: adminUrl, ALLOWED_ORIGINS: '' },
        secrets: { SUMIT_COMPANY_ID: '123456', SUMIT_API_KEY: 'fake-key', ADMIN_PASSWORD },
      },
    );
  } finally {
    await sumit.close();
  }
});

test('the server does not start with a port for the buyers list and no address of its own for it', async () => {
  // The last one: an address with no port would leave the list on the pages' own address without a word.
  for (const vars of [{ ADMIN_PORT: '8081' }, { ADMIN_PORT: '8081', ADMIN_URL: 'not-an-address' }, { ADMIN_PORT: 'abc', ADMIN_URL: 'http://127.0.0.1:8081' }, { ADMIN_URL: 'http://127.0.0.1:8081' }]) {
    const started = await startWorker({ vars: { PAY_MODE: 'test', ...vars } }).catch((error) => error);
    if (!(started instanceof Error)) await started.stop();
    assert.ok(started instanceof Error, JSON.stringify(vars));
    assert.match(started.message, /ADMIN_URL|ADMIN_PORT/);
  }
});
