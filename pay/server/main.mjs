// lp-pay on one of our own servers: the same service as the Cloudflare Worker (../src/index.js), run by Node
// with a SQLite file. What it needs around it is in ../SERVER.md.
import { mkdirSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import service from '../src/index.js';
import { openDatabase } from './d1.mjs';

const MAX_BODY = 64 * 1024; // a checkout form or SUMIT's callback; nothing this service reads is larger
const DAY_MS = 24 * 60 * 60 * 1000;

function refuseToStart(message) {
  console.error(message);
  process.exit(1);
}

const e = process.env;

// The address buyers and SUMIT reach this service at. Every link the service hands out starts with it,
// so it is set here and never taken from a request.
const PUBLIC_URL = (e.PUBLIC_URL || '').replace(/\/+$/, '');
if (!/^https?:\/\//.test(PUBLIC_URL) || !URL.canParse(PUBLIC_URL) || new URL(PUBLIC_URL).origin !== PUBLIC_URL) {
  refuseToStart('PUBLIC_URL must be the public address of this service with nothing after the host, for example https://pay.example.com');
}
const dailyAfter = e.DAILY_AFTER_MS ? Number(e.DAILY_AFTER_MS) : 60_000;
if (!(dailyAfter >= 0)) refuseToStart('DAILY_AFTER_MS must be a number of milliseconds');
// The header in which OUR proxy writes the buyer's address (one address). Behind Cloudflare that is cf-connecting-ip.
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
  ALLOWED_ORIGINS: e.ALLOWED_ORIGINS,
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

async function handle(req, res) {
  // Only a path on this host: a request line cannot name another one.
  if (!req.url.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) return plain(res, 400, 'bad request');
  const url = new URL(PUBLIC_URL + req.url);
  if (url.origin !== PUBLIC_URL) return plain(res, 400, 'bad request');

  if (testHooks && url.pathname === '/cdn-cgi/handler/scheduled') {
    // The address wrangler gives the Worker's daily run, so one set of tests drives both.
    await service.scheduled({ scheduledTime: Number(url.searchParams.get('time')) || Date.now() }, env);
    return plain(res, 200, 'ok');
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

const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    console.error(`${req.method} ${req.url.split('?')[0]} failed`, error); // the query holds an order's token
    if (!res.headersSent) plain(res, 500, 'error');
    else res.destroy();
  });
});

// Once a day, as the Worker's cron does: SUMIT is asked again about payments it could not confirm, old data goes.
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

function stop() {
  server.close(() => {
    env.DB.close();
    process.exit(0);
  });
  server.closeIdleConnections();
  setTimeout(() => process.exit(0), 5000).unref(); // every write is already on disk
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

server.listen(Number(e.PORT) || 8080, e.HOST || '0.0.0.0', () => {
  console.log(`lp-pay is up: ${PUBLIC_URL}, port ${server.address().port}, mode ${env.PAY_MODE === 'live' ? 'live' : 'test'}, data in ${dataDir}`);
});
