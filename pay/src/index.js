// lp-pay: card checkout for a sale page, payments through SUMIT. server/main.mjs runs it and hands it `env`:
// the settings, and DB (server/d1.mjs).
import products from '../products.json' with { type: 'json' };
import { admin } from './admin.js';
import { beginRedirect, getPayment, listPayments } from './sumit.js';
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
    asks INTEGER NOT NULL DEFAULT 0
  )`,
  'CREATE INDEX IF NOT EXISTS orders_created_at ON orders (created_at)',
  // Payments SUMIT took that no order accepted. The owner refunds them by hand in SUMIT.
  `CREATE TABLE IF NOT EXISTS refunds_due (
    payment_id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    amount INTEGER,
    currency TEXT,
    document_id TEXT,
    reason TEXT NOT NULL,
    seen_at TEXT NOT NULL,
    refunded_at TEXT
  )`,
  // Payment ids a buyer came back with while SUMIT could not be asked about them.
  `CREATE TABLE IF NOT EXISTS unchecked_payments (
    order_id TEXT NOT NULL,
    payment_id TEXT NOT NULL,
    seen_at TEXT NOT NULL,
    tried_at TEXT NOT NULL,
    PRIMARY KEY (order_id, payment_id)
  )`,
];
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid', 'gclid', 'ttclid', 'ref'];
const PAYMENT_ID_KEYS = ['OG-PaymentID', 'PaymentID', 'Payment.ID', 'Data.Payment.ID'];
const RATE_LIMIT = 30; // unpaid orders from one IP inside the window; buyers who paid do not count
const RATE_WINDOW_MS = 10 * 60 * 1000;
const ORDERS_PER_10_MIN = 300; // unpaid orders from everyone together inside the window, unless the var of this name says otherwise
const CAP_SHARE = 3; // of one address's unpaid orders, this many count towards that total
const UNCHECKED_PER_ORDER = 5;
const ASKS_PER_ORDER = 20; // payment ids one order may have SUMIT asked about; the daily run is not counted
const RECHECKS_PER_DAY = 10; // each may wait for SUMIT's timeout
const RECONCILE_HOURS = 3; // how far back the frequent look for unreported payments goes; a payment page lives 2 hours
const RECONCILE_DAYS = 7; // and the daily one, which also covers a time SUMIT or this server was down
const RECONCILE_PAGES = 20; // of SUMIT's list, 1000 payments each, in one look
const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_UNPAID_DAYS = 30; // test orders and orders nobody paid
const KEEP_DETAILS_DAYS = 7 * 365; // a buyer's name, email and phone
const UNPAID = "status IN ('pending', 'failed')";

let schemaReady; // once per isolate

const payMode = (env) => (env.PAY_MODE === 'live' ? 'live' : 'test');
const orderCap = (env) => (Number(env.ORDERS_PER_10_MIN) > 0 ? Number(env.ORDERS_PER_10_MIN) : ORDERS_PER_10_MIN);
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

// One buyer's address for the limits: an IPv4 address, or the /64 network of an IPv6 one
// (a home line or a phone holds a whole /64).
function network(ip) {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip); // an IPv4 address written the IPv6 way
  if (v4) return v4[1];
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.toLowerCase().split('::');
  const start = head ? head.split(':') : [];
  const end = tail ? tail.split(':') : [];
  const groups = tail === undefined ? start : [...start, ...Array(Math.max(0, 8 - start.length - end.length)).fill('0'), ...end];
  return groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':');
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
  const ipHash = hex(await sha256(network(request.headers.get('CF-Connecting-IP') || '')));
  const since = new Date(now - RATE_WINDOW_MS).toISOString();
  const mine = await env.DB.prepare(`SELECT COUNT(*) AS n FROM orders WHERE ip_hash = ? AND created_at > ? AND ${UNPAID}`).bind(ipHash, since).first('n');
  if (mine >= RATE_LIMIT) return fail('rate', 429);
  // One address is limited above; this stops a flood that comes from many addresses. An address counts
  // for a few orders at most, so that one of them cannot use up everyone's room.
  const total = await env.DB.prepare(
    `SELECT COALESCE(SUM(MIN(n, ${CAP_SHARE})), 0) AS n FROM (SELECT COUNT(*) AS n FROM orders WHERE created_at > ? AND ${UNPAID} GROUP BY ip_hash)`,
  )
    .bind(since)
    .first('n');
  if (total >= orderCap(env)) {
    console.error(`order cap reached: ${total} unpaid orders in ten minutes`);
    return fail('busy', 429);
  }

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

// SUMIT's document number for a payment; it sends 0 when there is none.
const documentId = (payment) => (payment.DocumentID ? String(payment.DocumentID) : null);

// A payment SUMIT took and no order accepted is kept for the owner to refund by hand. Once per payment;
// a row that only said "SUMIT did not confirm it" is replaced by what SUMIT says now.
async function refundDue(env, order, payment, paymentId, reason) {
  const amount = Number(payment.Amount ?? NaN);
  const { meta } = await env.DB.prepare(
    `INSERT INTO refunds_due (payment_id, order_id, amount, currency, document_id, reason, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (payment_id) DO UPDATE SET amount = excluded.amount, currency = excluded.currency, document_id = excluded.document_id, reason = excluded.reason
     WHERE refunds_due.reason = 'unchecked'`,
  )
    .bind(
      paymentId, order.id, Number.isFinite(amount) ? Math.round(amount * 100) : null, payment.Currency == null ? null : String(payment.Currency),
      documentId(payment), reason, new Date().toISOString(),
    )
    .run();
  if (meta.changes) console.error(`refund due: SUMIT payment ${paymentId} on order ${order.id} (${reason})`);
}

// Checks a SUMIT payment against the order and marks the order paid or failed. A valid payment
// that does not become the order's payment goes to the refund list.
// Answers the order's status afterwards, or null when the payment could not be checked.
// `free` is the daily run: its questions do not come out of the order's share.
async function confirm(env, order, paymentId, free = false) {
  const paid = order.status === 'paid';
  const same = paid ? 'paid' : null; // nothing learned
  // A test order has no SUMIT payment, and the payment an order was paid with needs no second look.
  if (order.mode !== 'live' || !/^\d{1,15}$/.test(paymentId ?? '') || (paid && paymentId === order.provider_payment_id)) return same;
  // Whoever holds an order's link can name any payment id, and each one is a call to SUMIT with our key.
  // So an order gets a share of them. A question SUMIT did not answer goes back into the share.
  const share = (change) =>
    env.DB.prepare(`UPDATE orders SET asks = asks + ? WHERE id = ?${change > 0 ? ' AND asks < ?' : ''}`).bind(change, order.id, ...(change > 0 ? [ASKS_PER_ORDER] : [])).run();
  if (!free && !(await share(1)).meta.changes) return same;
  const answer = await getPayment(env, Number(paymentId));
  if (answer.unasked) {
    if (!free) await share(-1);
    // SUMIT gave no answer. Keep the id: /order and the daily run ask again, so a payment is never lost.
    const now = new Date().toISOString();
    const [tried, kept] = await env.DB.batch([
      env.DB.prepare('UPDATE unchecked_payments SET tried_at = ? WHERE order_id = ? AND payment_id = ?').bind(now, order.id, paymentId),
      env.DB.prepare(
        `INSERT OR IGNORE INTO unchecked_payments (order_id, payment_id, seen_at, tried_at)
         SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM unchecked_payments WHERE order_id = ?) < ${UNCHECKED_PER_ORDER}`,
      ).bind(order.id, paymentId, now, now, order.id),
    ]);
    if (!tried.meta.changes && !kept.meta.changes) console.error(`payment ${paymentId} on order ${order.id} was not kept for a later check: the order already holds ${UNCHECKED_PER_ORDER}`);
    return same;
  }
  await env.DB.prepare('DELETE FROM unchecked_payments WHERE order_id = ? AND payment_id = ?').bind(order.id, paymentId).run();
  const payment = answer.data?.Payment;
  if (!payment) {
    // SUMIT knows no such payment (or refused the question: the log shows which).
    if (answer.error) console.error(`SUMIT gave no payment ${paymentId} for order ${order.id}: ${answer.error}`);
    return same;
  }
  // The payment id in the URL is attacker-controlled: only SUMIT's own record ties it to this order.
  if (payment.ExternalIdentifier !== order.id) {
    if (payment.ValidPayment === true && !payment.ExternalIdentifier) {
      console.error(`SUMIT payment ${paymentId} is valid but names no order (no ExternalIdentifier): order ${order.id} stays ${order.status}`);
    }
    return order.status;
  }

  const id = String(payment.ID ?? paymentId);
  const valid = payment.ValidPayment === true;
  let reason = null;
  if (!valid) reason = `payment ${paymentId}: not valid`;
  else if (!(Math.abs(payment.Amount - order.amount / 100) <= 0.05)) reason = `payment ${paymentId}: amount ${payment.Amount}`;
  else if (![0, '0', 'ILS', null, undefined].includes(payment.Currency)) reason = `payment ${paymentId}: currency ${payment.Currency}`;

  if (!paid) {
    // One winner between the redirect and the IPN; a paid order is never touched again.
    const update = reason
      ? env.DB.prepare(`UPDATE orders SET status = 'failed', failure_reason = ? WHERE id = ? AND ${UNPAID}`).bind(reason, order.id)
      : env.DB.prepare(
          `UPDATE orders SET status = 'paid', paid_at = ?, provider_payment_id = ?, document_id = ? WHERE id = ? AND ${UNPAID}`,
        ).bind(new Date().toISOString(), id, documentId(payment), order.id);
    const { meta } = await update.run();
    if (meta.changes) {
      if (reason && valid) await refundDue(env, order, payment, id, 'mismatch');
      // It is the order's own payment now: a note that SUMIT had not confirmed it is out of date.
      if (!reason) await env.DB.prepare("DELETE FROM refunds_due WHERE payment_id = ? AND reason = 'unchecked'").bind(id).run();
      return reason ? 'failed' : 'paid';
    }
  }
  // The order is paid, here or by a request that ran at the same moment. Money taken by any other payment goes back.
  const paidBy = await env.DB.prepare('SELECT provider_payment_id FROM orders WHERE id = ?').bind(order.id).first('provider_payment_id');
  if (valid && paidBy !== id) await refundDue(env, order, payment, id, 'double');
  return 'paid';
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
  if (order.status !== 'paid') {
    // Payments SUMIT could not confirm when they were reported are tried again while the buyer waits.
    // A paid order answers at once; what is left for it is checked by the daily run.
    const { results } = await env.DB.prepare('SELECT payment_id FROM unchecked_payments WHERE order_id = ?').bind(order.id).all();
    await Promise.all(results.map(({ payment_id }) => confirm(env, order, payment_id)));
    if (results.length) order = await findOrder(env, url);
  }
  let links = [];
  if (order.status === 'paid' && order.mode === 'live') {
    try {
      const listed = JSON.parse(env.DELIVERY)[order.product] ?? [];
      // Only a label with an https address is handed to a buyer, whatever the setting holds.
      links = (Array.isArray(listed) ? listed : [null])
        .filter((l) => typeof l?.label === 'string' && l.label && typeof l?.url === 'string' && /^https:\/\//.test(l.url))
        .map(({ label, url }) => ({ label, url }));
      if (links.length !== listed.length) console.error(`DELIVERY for ${order.product} holds entries that are not a label with an https url`);
    } catch {
      console.error('DELIVERY is missing or is not valid JSON');
    }
  }
  // A valid payment that did not fit the order took the buyer's money: the page must not say "you were not charged".
  const charged =
    order.status === 'failed' &&
    Boolean(await env.DB.prepare("SELECT 1 AS yes FROM refunds_due WHERE order_id = ? AND reason = 'mismatch'").bind(order.id).first('yes'));
  return json(
    {
      ok: true,
      status: order.status,
      test: order.mode === 'test',
      product: { id: order.product, name: products[order.product]?.name ?? order.product },
      amount: order.amount / 100,
      links,
      ...(charged && { charged }),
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

// Finds payments nobody reported: the buyer closed the tab before coming back and SUMIT's call did not arrive.
// SUMIT's own list of payments is read, and a payment that names one of our orders and is new to us goes
// through the same check as a reported one. Paid orders are looked at too: a second payment on one of them
// is money to give back. The list holds every payment of the company: of the others nothing is read but
// the order name they carry, and nothing is kept or logged.
// Answers { orders, found } and, when the list could not be read to its end, error.
async function reconcile(env, now, hours) {
  const { results: recent } = await env.DB.prepare("SELECT * FROM orders WHERE mode = 'live' AND created_at > ? ORDER BY created_at")
    .bind(new Date(now - hours * 3_600_000).toISOString())
    .all();
  if (!recent.length) return { orders: 0, found: 0 };
  const orders = new Map(recent.map((order) => [order.id, order]));
  // A day's margin on both sides: SUMIT's clock and time zone are its own.
  const from = new Date(Date.parse(recent[0].created_at) - DAY_MS).toISOString();
  const to = new Date(now + DAY_MS).toISOString();
  const stopped = (error) => ({ orders: recent.length, found, error });
  let found = 0;
  for (let page = 0; ; page++) {
    if (page === RECONCILE_PAGES) {
      console.error(`looking for unreported payments: SUMIT's list is longer than the ${RECONCILE_PAGES * 1000} payments one look reads; the rest was not read`);
      return stopped('list too long');
    }
    const answer = await listPayments(env, { from, to, start: page * 1000 });
    if (!answer.data) {
      console.error(`looking for unreported payments: SUMIT gave no list (${answer.error})`);
      return stopped(answer.error);
    }
    const payments = answer.data.Payments ?? [];
    for (const payment of payments) {
      const order = orders.get(payment?.ExternalIdentifier);
      if (!order || !Number.isInteger(payment.ID)) continue;
      const id = String(payment.ID);
      // Known already: the payment the order was paid with, or one on the refund list (it stays in SUMIT's list).
      if (id === order.provider_payment_id) continue;
      if (await env.DB.prepare('SELECT 1 AS known FROM refunds_due WHERE payment_id = ?').bind(id).first('known')) continue;
      found++;
      const status = await confirm(env, order, id, true);
      console.log(
        `SUMIT payment ${id} for order ${order.id} was reported by nobody and found in SUMIT's list: ` +
          (status ? `the order is ${status}` : 'SUMIT did not confirm it now, so it is kept and asked about again'),
      );
    }
    if (!answer.data.HasNextPage || !payments.length) return { orders: recent.length, found };
  }
}

// Once a day: ask SUMIT again about payments it could not confirm, look a week back for payments nobody
// reported, and forget what there is no reason to keep.
async function daily(env, now) {
  const { results } = await env.DB.prepare(
    // The one that waited longest since its last try goes first, so each gets its turn.
    `SELECT u.payment_id AS unchecked, o.* FROM unchecked_payments u JOIN orders o ON o.id = u.order_id ORDER BY u.tried_at LIMIT ${RECHECKS_PER_DAY}`,
  ).all();
  for (const order of results) {
    try {
      await confirm(env, order, order.unchecked, true);
    } catch (e) {
      console.error(`daily re-check of payment ${order.unchecked} on order ${order.id} failed`, e); // the clean-up below still runs
    }
  }

  try {
    await reconcile(env, now, RECONCILE_DAYS * 24);
  } catch (e) {
    console.error('the daily look for unreported payments failed', e); // the clean-up below still runs
  }

  const before = (days) => new Date(now - days * DAY_MS).toISOString();
  const old = before(KEEP_UNPAID_DAYS);
  await env.DB.batch([
    // A payment SUMIT never confirmed goes to the owner's list: a person looks it up in SUMIT.
    env.DB.prepare("INSERT OR IGNORE INTO refunds_due (payment_id, order_id, reason, seen_at) SELECT payment_id, order_id, 'unchecked', seen_at FROM unchecked_payments WHERE seen_at < ?").bind(old),
    env.DB.prepare('DELETE FROM unchecked_payments WHERE seen_at < ?').bind(old),
    // Test orders and orders nobody paid. An order with money still to sort out is kept, so the owner knows whose it is.
    env.DB.prepare(
      `DELETE FROM orders WHERE created_at < ? AND (mode = 'test' OR (${UNPAID}
         AND id NOT IN (SELECT order_id FROM unchecked_payments)
         AND id NOT IN (SELECT order_id FROM refunds_due WHERE refunded_at IS NULL)))`,
    ).bind(old),
    env.DB.prepare("UPDATE orders SET name = '', email = '', phone = '' WHERE created_at < ? AND email != ''").bind(before(KEEP_DETAILS_DAYS)),
  ]);
}

async function ready(env) {
  schemaReady ??= env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql))).catch((e) => {
    schemaReady = undefined; // try again on the next request
    throw e;
  });
  await schemaReady;
}

export default {
  async scheduled(controller, env) {
    await ready(env);
    await daily(env, controller.scheduledTime);
  },

  // The frequent look for payments nobody reported: see reconcile above for what it answers.
  async reconcile(env, now = Date.now()) {
    await ready(env);
    return reconcile(env, now, RECONCILE_HOURS);
  },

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

    await ready(env);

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
      case 'POST /admin/refunded':
        return admin(request, env, url);
    }
    return json({ ok: false, error: 'not_found' }, 404);
  },
};
