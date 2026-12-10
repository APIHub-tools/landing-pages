// The owner's list of orders: /admin (HTML, no JavaScript) and /admin.csv.
import products from '../products.json' with { type: 'json' };
import { PRIVATE, esc, hex, sha256, shekels, text } from './util.js';

const TABS = {
  paid: ['שילמו', "mode = 'live' AND status = 'paid'"],
  open: ['השאירו פרטים ולא שילמו', "mode = 'live' AND status IN ('pending', 'failed')"],
  all: ['הכול', '1 = 1'],
  test: ['בדיקות', "mode = 'test'"],
  refunds: ['להחזר כספי'],
};
const STATUS = { paid: 'שולם', pending: 'ממתין', failed: 'נכשל' };
const COLUMNS = ['תאריך', 'שם', 'אימייל', 'טלפון', 'מוצר', 'סכום ₪', 'סטטוס', 'מקור', 'מזהה תשלום Sumit', 'מספר מסמך'];
const REFUND_COLUMNS = ['נרשם', 'שם', 'אימייל', 'טלפון', 'סכום', 'מטבע', 'מזהה תשלום Sumit', 'מספר מסמך', 'סיבה', 'התשלום שנשאר בהזמנה', 'מצב'];
const REFUND_REASON = {
  double: 'תשלום כפול',
  mismatch: 'הסכום או המטבע לא התאימו להזמנה',
  unchecked: 'SUMIT לא אישר את התשלום במשך 30 יום. לבדוק שם אם הוא קיים',
};
const MAX_ROWS = 2000;

const israelTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

// dd/MM/yyyy HH:mm in Israel.
function formatDate(iso) {
  const p = Object.fromEntries(israelTime.formatToParts(new Date(iso)).map((part) => [part.type, part.value]));
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}

// Two texts compared through their SHA-256 digests, in constant time.
async function sameText(given, expected) {
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// What the admin page's forms carry. Another site can make the browser send the remembered password,
// but it cannot read this page, so it cannot know the token.
const formToken = async (env) => hex(await sha256(`refunded:${env.ADMIN_PASSWORD}`));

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
  return sameText(given, expected);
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

// What a tab shows: the table for the page and the rows for the CSV.
function ordersView(orders) {
  return {
    columns: COLUMNS,
    rows: orders.map((o) => {
      const tds = cells(o).map((value) => `<td>${esc(value)}</td>`);
      if (o.mode === 'test') tds[6] = `<td>${esc(STATUS[o.status])} <span class="tag">בדיקה</span></td>`;
      return tds;
    }),
    empty: 'אין הזמנות ברשימה הזאת.',
    csvColumns: [...COLUMNS, 'בדיקה', 'מזהה הזמנה', 'סיבת כישלון', 'שולם ב (UTC)'],
    csvRows: orders.map((o) => [...cells(o), o.mode === 'test' ? 'כן' : '', o.id, o.status === 'paid' ? '' : o.failure_reason ?? '', o.paid_at ?? '']),
  };
}

// Payments to refund by hand. The buyer's details are empty once the order itself was deleted.
function refundsView(refunds, token) {
  const line = (r) => [
    formatDate(r.seen_at),
    r.name ?? '',
    r.email ?? '',
    r.phone ?? '',
    r.amount == null ? '' : shekels(r.amount),
    r.reason === 'unchecked' ? '' : [null, '0', 'ILS'].includes(r.currency) ? '₪' : r.currency,
    r.payment_id,
    r.document_id ?? '',
    REFUND_REASON[r.reason] ?? r.reason,
    r.kept ?? '',
    r.refunded_at ? `טופל ${formatDate(r.refunded_at)}` : 'מחכה לטיפול',
  ];
  const button = (r) =>
    `<form method="post" action="/admin/refunded"><input type="hidden" name="token" value="${token}"><input type="hidden" name="payment" value="${esc(r.payment_id)}">${
      r.refunded_at ? '<input type="hidden" name="undo" value="1"><button>לבטל את הסימון</button>' : '<button>טופל ב-SUMIT</button>'
    }</form>`;
  return {
    // The button comes first, so it shows without scrolling a wide table.
    columns: ['', ...REFUND_COLUMNS],
    rows: refunds.map((r) => [`<td>${button(r)}</td>`, ...line(r).map((value) => `<td>${esc(value)}</td>`)]),
    empty: 'אין תשלומים שמחכים לטיפול.',
    note: 'תשלומים שלא נזקפו להזמנה: תשלום שני על הזמנה שכבר שולמה, תשלום שהסכום או המטבע שלו לא התאימו, או תשלום ש-SUMIT לא אישר. מוצאים את התשלום ב-SUMIT לפי המזהה, מחזירים את הכסף אם צריך, ואז מסמנים כאן.',
    csvColumns: [...REFUND_COLUMNS, 'מזהה הזמנה'],
    csvRows: refunds.map((r) => [...line(r), r.order_id]),
  };
}

function csv(view, show) {
  const rows = [view.csvColumns, ...view.csvRows];
  return new Response(`﻿${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`, {
    headers: {
      ...PRIVATE,
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="lp-pay-${show}.csv"`,
    },
  });
}

function page(view, show, totals, waiting) {
  const tabs = Object.entries(TABS)
    .map(([key, [label]]) => {
      const name = key === 'refunds' && waiting ? `${label} (${waiting})` : label;
      return key === show ? `<b>${name}</b>` : `<a href="/admin?show=${key}">${name}</a>`;
    })
    .join(' ');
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
.alert { background: #ffe1e1; border: 1px solid #d33; border-radius: 6px; padding: 8px 12px; }
form { margin: 0; }
button { font: inherit; cursor: pointer; }
</style>
</head>
<body>
<h1>הזמנות</h1>
${waiting ? `<p class="alert">תשלומים שמחכים לטיפול ידני ב-SUMIT (החזר כספי או בדיקה): <b id="refunds-waiting">${waiting}</b>. <a href="/admin?show=refunds">לרשימה</a></p>` : ''}
<p>שילמו: <b id="paid-count">${totals.n}</b> · סך הכול: <b id="paid-sum">${shekels(totals.sum)}</b> ₪ (בלי הזמנות בדיקה)</p>
<nav>${tabs} <a href="/admin.csv?show=${show}">להוריד CSV</a></nav>
${view.note ? `<p>${view.note}</p>` : ''}
<div class="wrap">
<table>
<thead><tr>${view.columns.map((c) => `<th>${c}</th>`).join('')}</tr></thead>
<tbody>
${view.rows.map((tds) => `<tr>${tds.join('')}</tr>`).join('\n') || `<tr><td colspan="${view.columns.length}">${view.empty}</td></tr>`}
</tbody>
</table>
</div>
${view.rows.length === MAX_ROWS ? `<p>מוצגות ${MAX_ROWS} השורות האחרונות.</p>` : ''}
</body>
</html>`;
  return new Response(html, {
    headers: {
      ...PRIVATE,
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
    },
  });
}

// The owner's mark that a payment was sorted out in SUMIT, or the mark taken back.
async function markRefunded(request, env, url) {
  const form = new URLSearchParams(await request.text());
  if (!(await sameText(form.get('token') ?? '', await formToken(env)))) return text('הבקשה לא הגיעה מעמוד הניהול.', 403);
  const undo = form.get('undo') === '1';
  const payment = form.get('payment') ?? '';
  // A second press (a double click, an old tab) changes nothing and shows the list again.
  await env.DB.prepare(`UPDATE refunds_due SET refunded_at = ? WHERE payment_id = ? AND refunded_at IS ${undo ? 'NOT NULL' : 'NULL'}`)
    .bind(undo ? null : new Date().toISOString(), payment)
    .run();
  if (!(await env.DB.prepare('SELECT 1 AS known FROM refunds_due WHERE payment_id = ?').bind(payment).first('known'))) {
    return text('התשלום לא נמצא ברשימה.', 404);
  }
  return Response.redirect(`${url.origin}/admin?show=refunds`, 303);
}

export async function admin(request, env, url) {
  if (!env.ADMIN_PASSWORD) return text('לוח הניהול לא הוגדר.', 503);
  if (!(await passwordMatches(request, env.ADMIN_PASSWORD))) {
    return text('נדרשת סיסמה.', 401, { 'www-authenticate': 'Basic realm="lp-pay", charset="UTF-8"' });
  }
  if (request.method === 'POST') return markRefunded(request, env, url);
  const show = Object.hasOwn(TABS, url.searchParams.get('show')) ? url.searchParams.get('show') : 'paid';
  const limit = url.pathname === '/admin.csv' ? -1 : MAX_ROWS; // the file holds every row; SQLite reads -1 as no limit
  const { results } = await env.DB
    .prepare(
      show === 'refunds'
        ? `SELECT r.*, o.name, o.email, o.phone, o.provider_payment_id AS kept FROM refunds_due r LEFT JOIN orders o ON o.id = r.order_id
           ORDER BY r.seen_at DESC, r.rowid DESC LIMIT ${limit}`
        : `SELECT * FROM orders WHERE ${TABS[show][1]} ORDER BY created_at DESC, rowid DESC LIMIT ${limit}`,
    )
    .all();
  const view = show === 'refunds' ? refundsView(results, await formToken(env)) : ordersView(results);
  if (url.pathname === '/admin.csv') return csv(view, show);
  const totals = await env.DB
    .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS sum FROM orders WHERE mode = 'live' AND status = 'paid'")
    .first();
  const waiting = await env.DB.prepare('SELECT COUNT(*) AS n FROM refunds_due WHERE refunded_at IS NULL').first('n');
  return page(view, show, totals, waiting);
}
