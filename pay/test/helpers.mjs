// Test helpers: run the service (server/main.mjs, Node 22.13 or newer) and talk to it over HTTP.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PAY_DIR = fileURLToPath(new URL('..', import.meta.url));

export const ORIGIN = 'https://apihub-tools.github.io';
export const BACK = `${ORIGIN}/landing-pages/course/`;
export const PRODUCT_NAME = 'קורס בניית אתרים בשיטת APIhub';
export const ADMIN_PASSWORD = 'סיסמת-בדיקה-42'; // not a secret: exists only inside the test run
export const DELIVERY_LINKS = [{ label: 'כניסה לקורס', url: 'https://example.com/course?k=1' }];

export function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// Starts the service on a free port with a fresh state directory.
// `dir` keeps the state in a directory of the caller's, so a second start finds the first one's data.
export async function startWorker({ vars = {}, secrets = {}, dir: keep } = {}) {
  const dir = keep ?? (await mkdtemp(path.join(os.tmpdir(), 'lp-pay-test-')));
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const allVars = { ALLOWED_ORIGINS: `${ORIGIN},http://127.0.0.1:8787`, ...vars };
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(PAY_DIR, 'server/main.mjs')], {
    cwd: PAY_DIR,
    detached: true, // its own process group, so stop() ends everything it started
    stdio: ['ignore', 'pipe', 'pipe'],
    // Nothing of the developer's own environment reaches the service.
    env: { PATH: process.env.PATH, PORT: String(port), PUBLIC_URL: url, DATA_DIR: path.join(dir, 'state'), PAY_TEST_HOOKS: '1', ...allVars, ...secrets },
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const killGroup = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {} // already gone
  };
  process.once('exit', () => killGroup('SIGKILL'));

  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      killGroup('SIGTERM');
      const force = setTimeout(() => killGroup('SIGKILL'), 5000);
      await exited;
      clearTimeout(force);
    }
    if (!keep) await rm(dir, { recursive: true, force: true });
  };

  for (let i = 0; i < 300; i++) {
    if (child.exitCode !== null) break;
    if (await fetch(url).then(() => true, () => false)) return { url, stop, log: () => log };
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  await stop();
  throw new Error(`the service did not start:\n${log.slice(-3000)}`);
}

let buyers = 0;
// A valid checkout body with its own email, so a test can find its order again.
export function buyer(over = {}) {
  buyers++;
  return {
    product: 'course-sites',
    name: 'דנה כהן',
    email: `buyer${buyers}@example.com`,
    phone: '050-1234567',
    terms: true,
    back: BACK,
    page: 'course',
    utm: { utm_source: 'facebook', utm_campaign: 'december' },
    ...over,
  };
}

let clients = 0;
// Each call comes from its own client IP unless one is given, so the rate limit stays out of the way.
export function checkout(base, body, { origin = ORIGIN, ip = `198.51.100.${++clients}` } = {}) {
  return fetch(`${base}/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip, ...(origin && { origin }) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

// One request written by hand, so the test decides the request line and the Host header.
export function raw(base, { method = 'GET', path: requestPath = '/', headers = {}, body } = {}) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, method, path: requestPath, headers }, (res) => {
      let text = '';
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

export const get = (url, headers = {}) => fetch(url, { redirect: 'manual', headers });

export const basicAuth = (password, user = 'owner') => ({
  authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
});

// An admin page or CSV as text ('' unless it answered 200).
export async function adminPage(base, show = '', file = 'admin') {
  const res = await get(`${base}/${file}${show && `?show=${show}`}`, basicAuth(ADMIN_PASSWORD));
  return { res, text: res.status === 200 ? await res.text() : '' };
}

// The CSV cells of the order with this email, or null when the tab does not list it.
export async function csvRow(base, email, show = 'all') {
  const { text } = await adminPage(base, show, 'admin.csv');
  const line = text.split('\r\n').find((l) => l.includes(`"${email}"`));
  return line ? line.slice(1, -1).split('","') : null;
}

// The two numbers of the admin totals line: live paid orders and their sum in shekels.
export async function adminTotals(base) {
  const { text } = await adminPage(base);
  return { count: Number(text.match(/id="paid-count">(\d+)</)?.[1]), sum: Number(text.match(/id="paid-sum">([\d.]+)</)?.[1]) };
}

// Runs the daily clean-up as if `days` had passed since now.
export async function cleanUp(base, days) {
  const res = await get(`${base}/test-hooks/daily?time=${Date.now() + days * 86_400_000}`);
  if (res.status !== 200) throw new Error(`clean-up answered ${res.status}: ${await res.text()}`);
}

// Runs the look for payments nobody reported, as if `days` had passed since now; answers what it found.
export async function reconcile(base, { days = 0 } = {}) {
  const res = await get(`${base}/test-hooks/reconcile?time=${Date.now() + days * 86_400_000}`);
  if (res.status !== 200) throw new Error(`reconcile answered ${res.status}: ${await res.text()}`);
  return res.json();
}

// The rows of the refund list (CSV) for this SUMIT payment id.
export async function refundRows(base, paymentId) {
  const { text } = await adminPage(base, 'refunds', 'admin.csv');
  return text.split('\r\n').filter(Boolean).map((l) => l.slice(1, -1).split('","')).filter((row) => row[6] === String(paymentId));
}

// How many refunds the admin page says are waiting.
export async function refundsWaiting(base) {
  return Number((await adminPage(base)).text.match(/id="refunds-waiting">(\d+)</)?.[1] ?? 0);
}

// Presses the refund list's button for this payment the way the admin page's own form does.
export async function pressRefunded(base, paymentId, { undo = false, token, headers = basicAuth(ADMIN_PASSWORD) } = {}) {
  token ??= (await adminPage(base, 'refunds')).text.match(/name="token" value="([0-9a-f]+)"/)?.[1] ?? '';
  return fetch(`${base}/admin/refunded`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams({ payment: String(paymentId), token, ...(undo && { undo: '1' }) }).toString(),
  });
}
