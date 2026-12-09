// lp-pay: card checkout for static landing pages. Cloudflare Worker + D1, payments through SUMIT.
import products from '../products.json';
import { admin } from './admin.js';
import { beginRedirect, getPayment } from './sumit.js';
import { PRIVATE, esc, hex, json, sha256, shekels, text } from './util.js';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL,
    mode TEXT NOT NULL,
    status TEXT NOT NULL,
    product TEXT NOT NULL,
    amount INTEGER NOT NULL,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    phone TEXT NOT NULL,
    back TEXT NOT NULL,
    page TEXT NOT NULL,
    utm TEXT NOT NULL,
    ip_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    paid_at TEXT,
    provider_payment_id TEXT,
    document_id TEXT,
    failure_reason TEXT,
    seen_payment_id TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS orders_created_at ON orders (created_at)',
];
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid', 'gclid', 'ttclid', 'ref'];
const PAYMENT_ID_KEYS = ['OG-PaymentID', 'PaymentID', 'Payment.ID', 'Data.Payment.ID'];
const RATE_LIMIT = 30; // unpaid orders from one IP inside the window; buyers who paid do not count
const RATE_WINDOW_MS = 10 * 60 * 1000;
const UNPAID = "status IN ('pending', 'failed')";

let schemaReady; // once per isolate

const payMode = (env) => (env.PAY_MODE === 'live' ? 'live' : 'test');
const allowedOrigins = (env) => (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
const randomHex = (bytes) => hex(crypto.getRandomValues(new Uint8Array(bytes)));
const thanksUrl = (order) => `${order.back}thanks/?o=${order.id}&t=${order.token}`;
const notFound = () => text('ההזמנה לא נמצאה.', 404);

// Israeli mobile or landline → digits starting with 0, or null.
function normalizePhone(value) {
  if (typeof value !== 'string') return null;
  const digits = value.replace(/[^\d+]/g, '').replace(/^\+?9720?/, '0'); // spaces, dashes, brackets, dots, direction marks
  return /^0(?:[23489]|[57]\d)\d{7}$/.test(digits) ? digits : null;
}

// The page to return to: an allowed origin, a path ending in "/", no query or hash.
function validBack(value, origins) {
  if (typeof value !== 'string' || /[?#]/.test(value) || !URL.canParse(value)) return null;
  const url = new URL(value);
  return origins.includes(url.origin) && url.pathname.endsWith('/') && !url.username && !url.password ? url.origin + url.pathname : null;
}

// The order named by ?o=&t=, with its token; null when the token does not match.
async function findOrder(env, url) {
  const id = url.searchParams.get('o') || '';
  const token = url.searchParams.get('t') || '';
  const order = await env.DB.prepare('SELECT * FROM orders WHERE id = ? AND token_hash = ?')
    .bind(id, hex(await sha256(token)))
    .first();
  return order && { ...order, token };
}

async function checkout(request, env, url, cors) {
  if (!cors) return json({ ok: false, error: 'origin' }, 403);
  const fail = (error, status = 400) => json({ ok: false, error }, status, cors);
  const b = (await request.json().catch(() => null)) || {};

  const product = typeof b.product === 'string' && Object.hasOwn(products, b.product) ? products[b.product] : null;
  if (!product) return fail('product');
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (name.length < 2 || name.length > 80) return fail('name');
  const email = typeof b.email === 'string' ? b.email.trim() : '';
  if (email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return fail('email');
  const phone = normalizePhone(b.phone);
  if (!phone) return fail('phone');
  if (b.terms !== true) return fail('terms');
  const back = validBack(b.back, allowedOrigins(env));
  if (!back) return fail('back');
  // The price the page showed must be the price charged; the charge itself always comes from the catalogue.
  if (b.price != null) {
    const shown = typeof b.price === 'number' || typeof b.price === 'string' ? Number(b.price) : NaN;
    if (!(Math.abs(shown - product.price) <= 0.001)) return fail('price', 409);
  }

  const now = Date.now();
  const ipHash = hex(await sha256(request.headers.get('CF-Connecting-IP') || ''));
  const recent = await env.DB.prepare(`SELECT COUNT(*) AS n FROM orders WHERE ip_hash = ? AND created_at > ? AND ${UNPAID}`)
    .bind(ipHash, new Date(now - RATE_WINDOW_MS).toISOString())
    .first('n');
  if (recent >= RATE_LIMIT) return fail('rate', 429);

  const utm = {};
  for (const key of UTM_KEYS) {
    if (typeof b.utm?.[key] === 'string' && b.utm[key]) utm[key] = b.utm[key].slice(0, 200);
  }
  const order = {
    id: randomHex(12),
    token: randomHex(16),
    mode: payMode(env),
    product: b.product,
    amount: Math.round(product.price * 100),
    name,
    email,
    phone,
    back,
  };
  await env.DB.prepare(
    `INSERT INTO orders (id, token_hash, mode, status, product, amount, name, email, phone, back, page, utm, ip_hash, created_at)
     VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      order.id, hex(await sha256(order.token)), order.mode, order.product, order.amount, name, email, phone, back,
      typeof b.page === 'string' ? b.page.slice(0, 40) : '', JSON.stringify(utm), ipHash, new Date(now).toISOString(),
    )
    .run();

  const query = `o=${order.id}&t=${order.token}`;
  if (order.mode === 'test') return json({ ok: true, url: `${url.origin}/test-pay?${query}`, test: true }, 200, cors);

  const begun = await beginRedirect(env, {
    order,
    product,
    returnUrl: `${url.origin}/return?${query}`,
    cancelUrl: `${back}?pay=cancel`,
    ipnUrl: `${url.origin}/ipn?${query}`,
  });
  const error = begun.error ?? (typeof begun.data?.RedirectURL === 'string' ? null : 'no RedirectURL');
  if (error) {
    // The order stays pending: the owner still sees who tried to pay.
    await env.DB.prepare('UPDATE orders SET failure_reason = ? WHERE id = ?').bind(error, order.id).run();
    return error === 'not_configured' ? fail('not_configured', 503) : fail('provider', 502);
  }
  return json({ ok: true, url: begun.data.RedirectURL }, 200, cors);
}

// Checks a SUMIT payment against the order and marks the order paid or failed.
// Answers the order's status afterwards, or null when the payment could not be checked.
async function confirm(env, order, paymentId) {
  if (order.status === 'paid') return 'paid';
  // Without a payment id in this request, the one reported earlier (when SUMIT did not answer) is tried again.
  if (!/^\d{1,15}$/.test(paymentId ?? '')) paymentId = order.seen_payment_id;
  if (!paymentId) return null;
  const payment = (await getPayment(env, Number(paymentId))).data?.Payment;
  if (!payment) {
    // SUMIT did not answer for it. Remember the id: /order asks again, so a paid order does not stay open.
    await env.DB.prepare(`UPDATE orders SET seen_payment_id = ? WHERE id = ? AND ${UNPAID}`).bind(paymentId, order.id).run();
    return null;
  }
  // The payment id in the URL is attacker-controlled: only SUMIT's own record ties it to this order.
  if (payment.ExternalIdentifier !== order.id) {
    await env.DB.prepare('UPDATE orders SET seen_payment_id = NULL WHERE id = ? AND seen_payment_id = ?').bind(order.id, paymentId).run();
    return order.status;
  }

  let reason = null;
  if (payment.ValidPayment !== true) reason = `payment ${paymentId}: not valid`;
  else if (!(Math.abs(payment.Amount - order.amount / 100) <= 0.05)) reason = `payment ${paymentId}: amount ${payment.Amount}`;
  else if (![0, '0', 'ILS', null, undefined].includes(payment.Currency)) reason = `payment ${paymentId}: currency ${payment.Currency}`;

  // One winner between the redirect and the IPN; a paid order is never touched again.
  const update = reason
    ? env.DB.prepare(`UPDATE orders SET status = 'failed', failure_reason = ? WHERE id = ? AND ${UNPAID}`).bind(reason, order.id)
    : env.DB.prepare(`UPDATE orders SET status = 'paid', paid_at = ?, provider_payment_id = ?, document_id = ? WHERE id = ? AND ${UNPAID}`)
        .bind(new Date().toISOString(), String(payment.ID ?? paymentId), payment.DocumentID == null ? null : String(payment.DocumentID), order.id);
  const { meta } = await update.run();
  return reason && meta.changes ? 'failed' : 'paid';
}

// SUMIT's success redirect.
async function paymentReturn(env, url) {
  const order = await findOrder(env, url);
  if (!order) return notFound();
  try {
    await confirm(env, order, url.searchParams.get('OG-PaymentID'));
  } catch (e) {
    console.error('confirm failed on /return', e); // the buyer still goes back; the IPN confirms later
  }
  return Response.redirect(thanksUrl(order), 302);
}

// SUMIT's server callback. The body is JSON or form-encoded, whatever its content type says.
async function ipn(request, env, url) {
  const order = await findOrder(env, url);
  if (!order) return json({ ok: false }, 404);
  const raw = request.method === 'POST' ? await request.text() : '';
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    body = Object.fromEntries(new URLSearchParams(raw));
  }
  let paymentId;
  for (const source of [Object.fromEntries(url.searchParams), body]) {
    for (const key of PAYMENT_ID_KEYS) {
      paymentId ??= source?.[key] ?? key.split('.').reduce((value, part) => value?.[part], source);
    }
  }
  const status = await confirm(env, order, paymentId == null ? null : String(paymentId));
  return status ? json({ ok: true, status }) : json({ ok: false, status: order.status }, 202);
}

async function orderStatus(env, url, cors) {
  let order = await findOrder(env, url);
  if (!order) return json({ ok: false }, 404, cors ?? {});
  if (order.status !== 'paid' && order.seen_payment_id) {
    await confirm(env, order, null);
    order = await findOrder(env, url);
  }
  let links = [];
  if (order.status === 'paid' && order.mode === 'live') {
    try {
      links = JSON.parse(env.DELIVERY)[order.product] ?? [];
    } catch {
      console.error('DELIVERY is missing or is not valid JSON');
    }
  }
  return json(
    {
      ok: true,
      status: order.status,
      test: order.mode === 'test',
      product: { id: order.product, name: products[order.product]?.name ?? order.product },
      amount: order.amount / 100,
      links,
    },
    200,
    cors ?? {},
  );
}

// The stand-in for SUMIT's payment page in test mode.
async function testPay(request, env, url) {
  const order = await findOrder(env, url);
  if (!order || order.mode !== 'test') return notFound();
  if (request.method === 'POST') {
    await env.DB.prepare(`UPDATE orders SET status = 'paid', paid_at = ?, provider_payment_id = 'test' WHERE id = ? AND ${UNPAID}`)
      .bind(new Date().toISOString(), order.id)
      .run();
    return Response.redirect(thanksUrl(order), 302);
  }
  const html = `<!doctype html>
<html lang="he" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>תשלום (בדיקה)</title>
<style>
body { font: 17px/1.6 system-ui, sans-serif; margin: 0; background: #f4f4f6; color: #1a1a1a; }
main { max-width: 420px; margin: 48px auto; padding: 24px; background: #fff; border-radius: 12px; text-align: center; }
.banner { background: #ffe9a8; border-radius: 8px; padding: 8px; font-weight: 600; }
.price { font-size: 32px; font-weight: 700; margin: 8px 0 24px; }
button { font: inherit; font-weight: 600; width: 100%; padding: 12px; border: 0; border-radius: 8px; background: #1a1a1a; color: #fff; cursor: pointer; }
</style>
</head>
<body>
<main>
<p class="banner">מצב בדיקה: לא מחויב כרטיס</p>
<h1>${esc(products[order.product]?.name ?? order.product)}</h1>
<p class="price">₪${shekels(order.amount)}</p>
<form method="post"><button>לשלם (בדיקה)</button></form>
<p><a href="${esc(order.back)}?pay=cancel">לבטל</a></p>
</main>
</body>
</html>`;
  return new Response(html, { headers: { ...PRIVATE, 'content-type': 'text/html; charset=utf-8' } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    // Only an allowed origin is ever echoed back.
    const cors = allowedOrigins(env).includes(origin) ? { 'access-control-allow-origin': origin, vary: 'Origin' } : null;

    if (request.method === 'OPTIONS') {
      if (!cors) return json({ ok: false, error: 'origin' }, 403);
      return new Response(null, {
        status: 204,
        headers: { ...cors, 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400' },
      });
    }
    const route = `${request.method} ${url.pathname}`;
    if (route === 'GET /') return json({ ok: true, mode: payMode(env) });

    schemaReady ??= env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql))).catch((e) => {
      schemaReady = undefined; // try again on the next request
      throw e;
    });
    await schemaReady;

    switch (route) {
      case 'POST /checkout':
        return checkout(request, env, url, cors);
      case 'GET /order':
        return orderStatus(env, url, cors);
      case 'GET /return':
        return paymentReturn(env, url);
      case 'GET /ipn':
      case 'POST /ipn':
        return ipn(request, env, url);
      case 'GET /test-pay':
      case 'POST /test-pay':
        return testPay(request, env, url);
      case 'GET /admin':
      case 'GET /admin.csv':
        return admin(request, env, url);
    }
    return json({ ok: false, error: 'not_found' }, 404);
  },
};
