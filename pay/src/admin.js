// The owner's list of orders: /admin (HTML, no JavaScript) and /admin.csv.
import products from '../products.json';
import { PRIVATE, esc, sha256, shekels, text } from './util.js';

const TABS = {
  paid: ['שילמו', "mode = 'live' AND status = 'paid'"],
  open: ['השאירו פרטים ולא שילמו', "mode = 'live' AND status IN ('pending', 'failed')"],
  all: ['הכול', '1 = 1'],
  test: ['בדיקות', "mode = 'test'"],
};
const STATUS = { paid: 'שולם', pending: 'ממתין', failed: 'נכשל' };
const COLUMNS = ['תאריך', 'שם', 'אימייל', 'טלפון', 'מוצר', 'סכום ₪', 'סטטוס', 'מקור', 'מזהה תשלום Sumit', 'מספר מסמך'];
const MAX_ROWS = 2000;

const israelTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

// dd/MM/yyyy HH:mm in Israel.
function formatDate(iso) {
  const p = Object.fromEntries(israelTime.formatToParts(new Date(iso)).map((part) => [part.type, part.value]));
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}

// The password is compared through SHA-256 digests, in constant time.
async function passwordMatches(request, expected) {
  const header = /^Basic (.+)$/i.exec(request.headers.get('Authorization') || '');
  if (!header) return false;
  let given;
  try {
    const credentials = new TextDecoder().decode(Uint8Array.from(atob(header[1]), (c) => c.charCodeAt(0)));
    given = credentials.slice(credentials.indexOf(':') + 1); // any username
  } catch {
    return false; // not base64
  }
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// The cells of one order, in COLUMNS order.
function cells(o) {
  const utm = JSON.parse(o.utm);
  return [
    formatDate(o.created_at),
    o.name,
    o.email,
    o.phone,
    products[o.product]?.name ?? o.product,
    shekels(o.amount),
    STATUS[o.status],
    [utm.utm_source, utm.utm_campaign].filter(Boolean).join(' / '),
    o.provider_payment_id ?? '',
    o.document_id ?? '',
  ];
}

// A cell that would start a formula in a spreadsheet gets a leading apostrophe.
const csvCell = (value) => `"${String(value).replace(/^[=+\-@\t\r]/, "'$&").replaceAll('"', '""')}"`;

function csv(orders, show) {
  const rows = [
    [...COLUMNS, 'בדיקה', 'מזהה הזמנה', 'סיבת כישלון', 'שולם ב (UTC)'],
    ...orders.map((o) => [...cells(o), o.mode === 'test' ? 'כן' : '', o.id, o.status === 'paid' ? '' : o.failure_reason ?? '', o.paid_at ?? '']),
  ];
  return new Response(`﻿${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`, {
    headers: {
      ...PRIVATE,
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="lp-pay-${show}.csv"`,
    },
  });
}

function page(orders, show, totals) {
  const tabs = Object.entries(TABS)
    .map(([key, [label]]) => (key === show ? `<b>${label}</b>` : `<a href="/admin?show=${key}">${label}</a>`))
    .join(' ');
  const rows = orders
    .map((o) => {
      const tds = cells(o).map((value) => `<td>${esc(value)}</td>`);
      if (o.mode === 'test') tds[6] = `<td>${esc(STATUS[o.status])} <span class="tag">בדיקה</span></td>`;
      return `<tr>${tds.join('')}</tr>`;
    })
    .join('\n');
  const html = `<!doctype html>
<html lang="he" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>הזמנות</title>
<style>
body { font: 15px/1.5 system-ui, sans-serif; margin: 24px; color: #1a1a1a; }
h1 { font-size: 22px; margin: 0 0 8px; }
nav { margin: 16px 0; display: flex; gap: 16px; flex-wrap: wrap; }
.wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; }
th, td { border-bottom: 1px solid #ddd; padding: 6px 10px; text-align: start; white-space: nowrap; }
th { background: #f5f5f5; }
.tag { background: #ffe9a8; border-radius: 4px; padding: 0 6px; font-size: 12px; }
</style>
</head>
<body>
<h1>הזמנות</h1>
<p>שילמו: <b id="paid-count">${totals.n}</b> · סך הכול: <b id="paid-sum">${shekels(totals.sum)}</b> ₪ (בלי הזמנות בדיקה)</p>
<nav>${tabs} <a href="/admin.csv?show=${show}">להוריד CSV</a></nav>
<div class="wrap">
<table>
<thead><tr>${COLUMNS.map((c) => `<th>${c}</th>`).join('')}</tr></thead>
<tbody>
${rows || `<tr><td colspan="${COLUMNS.length}">אין הזמנות ברשימה הזאת.</td></tr>`}
</tbody>
</table>
</div>
${orders.length === MAX_ROWS ? `<p>מוצגות ${MAX_ROWS} ההזמנות האחרונות.</p>` : ''}
</body>
</html>`;
  return new Response(html, {
    headers: {
      ...PRIVATE,
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
}

export async function admin(request, env, url) {
  if (!env.ADMIN_PASSWORD) return text('לוח הניהול לא הוגדר.', 503);
  if (!(await passwordMatches(request, env.ADMIN_PASSWORD))) {
    return text('נדרשת סיסמה.', 401, { 'www-authenticate': 'Basic realm="lp-pay", charset="UTF-8"' });
  }
  const show = Object.hasOwn(TABS, url.searchParams.get('show')) ? url.searchParams.get('show') : 'paid';
  const { results: orders } = await env.DB
    .prepare(`SELECT * FROM orders WHERE ${TABS[show][1]} ORDER BY created_at DESC, rowid DESC LIMIT ${MAX_ROWS}`)
    .all();
  if (url.pathname === '/admin.csv') return csv(orders, show);
  const totals = await env.DB
    .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS sum FROM orders WHERE mode = 'live' AND status = 'paid'")
    .first();
  return page(orders, show, totals);
}
