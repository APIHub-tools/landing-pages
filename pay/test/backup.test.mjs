// The copies of the buyers list the server writes by itself (BACKUP_DIR): one file per day, rewritten through the day.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { buyer, checkout, startWorker } from './helpers.mjs';

const today = () => `lp-pay-${new Date().toISOString().slice(0, 10)}.sqlite`;

// The emails of the orders inside a copy, or null while the file is not there (or is still being written).
function emailsIn(file) {
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    return db.prepare('SELECT email FROM orders').all().map((row) => row.email);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

async function until(check) {
  for (let i = 0; i < 60; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

test('a copy of the buyers list is written by itself, holds the orders, and is kept up to date', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lp-backup-test-'));
  const service = await startWorker({ vars: { PAY_MODE: 'test', BACKUP_DIR: path.join(dir, 'copies'), BACKUP_EVERY_MS: '200' } });
  try {
    const first = buyer();
    assert.equal((await checkout(service.url, first)).status, 200);
    const file = path.join(dir, 'copies', today());
    assert.ok(await until(() => emailsIn(file)?.includes(first.email)), 'the first order never reached a copy');
    const second = buyer();
    assert.equal((await checkout(service.url, second)).status, 200);
    assert.ok(await until(() => emailsIn(file)?.includes(second.email)), 'the copy was not written again');
    // One finished file for the day: nothing half-written is left beside it.
    assert.deepEqual((await readdir(path.join(dir, 'copies'))).filter((name) => !name.endsWith('.tmp')), [today()]);
  } finally {
    await service.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('copies older than the keep time go; newer ones and other files stay', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lp-backup-test-'));
  const day = (ago) => `lp-pay-${new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10)}.sqlite`;
  for (const name of [day(40), day(8), day(3), 'notes.txt', 'lp-pay-keep-me.sqlite']) await writeFile(path.join(dir, name), 'x');
  const service = await startWorker({ vars: { PAY_MODE: 'test', BACKUP_DIR: dir, BACKUP_EVERY_MS: '200', BACKUP_KEEP_DAYS: '7' } });
  try {
    assert.ok(await until(async () => (await readdir(dir)).includes(today())));
    assert.deepEqual((await readdir(dir)).sort(), [day(3), today(), 'lp-pay-keep-me.sqlite', 'notes.txt'].sort());
  } finally {
    await service.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
