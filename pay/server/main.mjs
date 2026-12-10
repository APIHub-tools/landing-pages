// The whole sale product on one of our own servers: the sale page (plain files), the pay service
// (../src/index.js) and the buyers list, run by Node with one SQLite file. How it is installed: ../../deploy/README.md.
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import service from '../src/index.js';
import { openDatabase } from './d1.mjs';
import { sendFile, siteFiles } from './site.mjs';

const MAX_BODY = 64 * 1024; // a checkout form or SUMIT's callback; nothing this service reads is larger
const DAY_MS = 24 * 60 * 60 * 1000;

function refuseToStart(message) {
  console.error(message);
  process.exit(1);
}

const e = process.env;

// The address buyers and SUMIT reach this service at. Every link the service hands out starts with it,
// so it is set here and never taken from a request.
const noSlash = (value) => (value || '').replace(/\/+$/, '');
const isOrigin = (value) => /^https?:\/\//.test(value) && URL.canParse(value) && new URL(value).origin === value;
const PUBLIC_URL = noSlash(e.PUBLIC_URL);
if (!isOrigin(PUBLIC_URL)) refuseToStart('PUBLIC_URL must be the public address of this service with nothing after the host, for example https://course.example.com');
// The buyers list on a port of its own, reached at an address of its own. That makes it another origin than
// the pages, so nothing a page loads (analytics, an ad pixel) can read the list with the owner's saved password.
const adminPort = e.ADMIN_PORT ? Number(e.ADMIN_PORT) : null;
const ADMIN_URL = noSlash(e.ADMIN_URL);
// One without the other is refused: a lone ADMIN_URL would leave the list on the pages' address without a word.
if ((adminPort !== null || ADMIN_URL) && !(Number.isInteger(adminPort) && adminPort > 0 && isOrigin(ADMIN_URL) && ADMIN_URL !== PUBLIC_URL)) {
  refuseToStart('ADMIN_PORT (a port number) and ADMIN_URL go together: ADMIN_URL is the public address of that port and differs from PUBLIC_URL, for example https://course.example.com:8443');
}
// The pages this server serves itself. Without SITE_DIR only the pay service answers.
const site = e.SITE_DIR ? siteFiles(e.SITE_DIR) : null;
const revision = e.REVISION || 'dev'; // the commit this build was made from
// A timer holds at most 2^31-1 ms (about 24 days); given more, Node fires it without a pause.
const TIMER_MAX = 2 ** 31 - 1;
function milliseconds(name, fallback, least = 1) {
  const value = e[name] ? Number(e[name]) : fallback;
  if (!(value >= least && value <= TIMER_MAX)) refuseToStart(`${name} must be a number of milliseconds from ${least} to ${TIMER_MAX}`);
  return value;
}
const dailyAfter = milliseconds('DAILY_AFTER_MS', 60_000, 0);
// Copies of the database: where, how often today's copy is rewritten, and how many days of copies are kept.
const backupDir = e.BACKUP_DIR || null;
const backupEvery = milliseconds('BACKUP_EVERY_MS', 60 * 60_000);
const backupKeepDays = e.BACKUP_KEEP_DAYS ? Number(e.BACKUP_KEEP_DAYS) : 30;
if (!(backupKeepDays > 0)) refuseToStart('BACKUP_KEEP_DAYS must be a number of days above 0');
const reconcileEvery = milliseconds('RECONCILE_EVERY_MS', 10 * 60_000);
// The header in which OUR proxy writes the buyer's address (one address).
const clientIpHeader = (e.CLIENT_IP_HEADER || 'cf-connecting-ip').toLowerCase();
const testHooks = e.PAY_TEST_HOOKS === '1';

// What buyers get after paying. A typo here would only show when somebody has already paid.
if (e.DELIVERY) {
  try {
    if (typeof JSON.parse(e.DELIVERY) !== 'object' || JSON.parse(e.DELIVERY) === null) throw new Error('not an object');
  } catch {
    refuseToStart('DELIVERY must be JSON like {"course-sites":[{"label":"…","url":"https://…"}]}');
  }
}
if (e.PAY_MODE === 'live' && !(Number(e.SUMIT_COMPANY_ID) && e.SUMIT_API_KEY)) console.error('PAY_MODE is live but SUMIT_COMPANY_ID and SUMIT_API_KEY are not both set: every checkout will answer 503');
if (!e.ADMIN_PASSWORD) console.error('ADMIN_PASSWORD is not set: the buyers list answers 503');

const dataDir = e.DATA_DIR || '/data';
mkdirSync(dataDir, { recursive: true });
const env = {
  DB: openDatabase(path.join(dataDir, 'lp-pay.sqlite')),
  PAY_MODE: e.PAY_MODE,
  ALLOWED_ORIGINS: e.ALLOWED_ORIGINS || PUBLIC_URL, // the pages this server serves order from its own address
  ORDERS_PER_10_MIN: e.ORDERS_PER_10_MIN,
  SUMIT_COMPANY_ID: e.SUMIT_COMPANY_ID,
  SUMIT_API_KEY: e.SUMIT_API_KEY,
  SUMIT_BASE_URL: e.SUMIT_BASE_URL,
  ADMIN_PASSWORD: e.ADMIN_PASSWORD,
  DELIVERY: e.DELIVERY,
};

const plain = (res, status, body, headers = {}) =>
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers }).end(body);

// The request body, or null when it is larger than this service ever needs.
function readBody(req) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > MAX_BODY) return resolve(null);
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        req.pause();
        resolve(null);
      } else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

let warnedNoAddress = 0;

// `base` is the public address of the port the request came in on; `admin` and `rest` say what that port serves.
async function handle(req, res, { base, admin, rest }) {
  // Only a path on this host: a request line cannot name another one.
  if (!req.url.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) return plain(res, 400, 'bad request');
  const url = new URL(base + req.url);
  if (url.origin !== base) return plain(res, 400, 'bad request');
  if (/^\/admin(?:[./]|$)/.test(url.pathname) ? !admin : !rest) return plain(res, 404, 'not found');

  if (url.pathname === '/healthz') {
    await env.DB.prepare('SELECT 1 AS up').first('up'); // a database that cannot be read answers 500 below
    return res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ ok: true, revision, mode: env.PAY_MODE === 'live' ? 'live' : 'test' }));
  }
  if (site && (req.method === 'GET' || req.method === 'HEAD')) {
    const found = await site(url.pathname);
    if (found?.folder) return res.writeHead(302, { location: `${url.pathname}/${url.search}`, 'cache-control': 'no-store' }).end();
    if (found) return sendFile(req, res, found);
  }

  if (testHooks && url.pathname === '/test-hooks/daily') {
    // The tests run the daily job at a time of their choosing.
    await service.scheduled({ scheduledTime: Number(url.searchParams.get('time')) || Date.now() }, env);
    return plain(res, 200, 'ok');
  }
  if (testHooks && url.pathname === '/test-hooks/reconcile') {
    return plain(res, 200, JSON.stringify(await service.reconcile(env, Number(url.searchParams.get('time')) || Date.now())));
  }

  let body;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    body = await readBody(req);
    if (body === null) {
      res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
      return res.end('too large', () => req.destroy());
    }
  }

  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  // The service limits orders per buyer address and reads it from CF-Connecting-IP. Here that header holds
  // what our proxy wrote, never what a client sent. Of several addresses the last is the one our proxy added.
  const address = req.headers[clientIpHeader];
  headers.delete('cf-connecting-ip');
  if (typeof address === 'string' && address) headers.set('cf-connecting-ip', address.split(',').at(-1).trim());
  else if (url.pathname === '/checkout' && req.method === 'POST' && Date.now() - warnedNoAddress > 10 * 60 * 1000) {
    warnedNoAddress = Date.now();
    console.error(`a checkout came with no ${clientIpHeader} header: all buyers share one order limit. Set CLIENT_IP_HEADER to the header our proxy writes`);
  }

  const response = await service.fetch(new Request(url, { method: req.method, headers, body: body?.length ? body : undefined }), env);
  const out = {};
  response.headers.forEach((value, name) => {
    out[name] = value;
  });
  res.writeHead(response.status, out).end(Buffer.from(await response.arrayBuffer()));
}

const serve = (scope) =>
  http.createServer((req, res) => {
    handle(req, res, scope).catch((error) => {
      console.error(`${req.method} ${req.url.split('?')[0]} failed`, error); // the query holds an order's token
      if (!res.headersSent) plain(res, 500, 'error');
      else res.destroy();
    });
  });
const server = serve({ base: PUBLIC_URL, admin: adminPort === null, rest: true });
const adminServer = adminPort === null ? null : serve({ base: ADMIN_URL, admin: true, rest: false });

// Once a day: SUMIT is asked again about payments it could not confirm, old data goes.
// The first run comes soon after a start, so a server that restarts every night still gets one.
async function daily() {
  try {
    await service.scheduled({ scheduledTime: Date.now() }, env);
    console.log('daily run done');
  } catch (error) {
    console.error('daily run failed', error);
  }
}
setTimeout(() => {
  daily();
  setInterval(daily, DAY_MS);
}, dailyAfter);

// Every few minutes: payments nobody reported are looked up in SUMIT's own list (src/index.js, reconcile).
// One look at a time: a slow answer from SUMIT must not pile them up.
let looking = false;
setInterval(async () => {
  if (looking) return;
  looking = true;
  try {
    await service.reconcile(env);
  } catch (error) {
    console.error('the look for unreported payments failed', error);
  } finally {
    looking = false;
  }
}, reconcileEvery);

// A copy of the whole database, one file per day; today's is written again every hour. So a damaged file,
// a bad change or a mistake costs an hour of orders at most (and every payment is in SUMIT as well).
// Getting the folder off this machine is the host's part: deploy/README.md.
function snapshot() {
  try {
    mkdirSync(backupDir, { recursive: true });
    const name = (time) => `lp-pay-${new Date(time).toISOString().slice(0, 10)}.sqlite`;
    const file = path.join(backupDir, name(Date.now()));
    const isNew = !existsSync(file);
    rmSync(`${file}.tmp`, { force: true });
    env.DB.snapshot(`${file}.tmp`);
    renameSync(`${file}.tmp`, file); // never a half-written copy under the day's name
    if (isNew) console.log(`a copy of the database is in ${file}`);
    const oldest = name(Date.now() - backupKeepDays * DAY_MS);
    for (const old of readdirSync(backupDir)) {
      if (/^lp-pay-\d{4}-\d{2}-\d{2}\.sqlite$/.test(old) && old < oldest) rmSync(path.join(backupDir, old));
    }
  } catch (error) {
    console.error('the copy of the database failed', error);
  }
}
if (backupDir) {
  setTimeout(snapshot, Math.min(backupEvery, 30_000)); // a fresh install has its first copy within half a minute
  setInterval(snapshot, backupEvery);
}

function stop() {
  adminServer?.close();
  adminServer?.closeIdleConnections();
  server.close(() => {
    env.DB.close();
    process.exit(0);
  });
  server.closeIdleConnections();
  setTimeout(() => process.exit(0), 5000).unref(); // every write is already on disk
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

adminServer?.listen(adminPort, e.HOST || '0.0.0.0');
server.listen(Number(e.PORT) || 8080, e.HOST || '0.0.0.0', () => {
  console.log(
    `lp-pay is up: ${PUBLIC_URL}, port ${server.address().port}, mode ${env.PAY_MODE === 'live' ? 'live' : 'test'}, data in ${dataDir}, revision ${revision}` +
      (site ? `, pages from ${e.SITE_DIR}` : '') + (adminServer ? `, buyers list at ${ADMIN_URL}/admin (port ${adminPort})` : ''),
  );
});
