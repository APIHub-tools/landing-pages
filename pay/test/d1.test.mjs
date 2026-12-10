// The SQLite stand-in for Cloudflare D1 (server/d1.mjs): what src/ relies on. Run with PAY_RUNTIME=node.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const skip = process.env.PAY_RUNTIME !== 'node' && 'only for the Node server (PAY_RUNTIME=node)';

async function open() {
  const { openDatabase } = await import('../server/d1.mjs');
  const db = openDatabase(':memory:');
  await db.batch([db.prepare('CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER NOT NULL)')]);
  return db;
}
const count = (db) => db.prepare('SELECT COUNT(*) AS n FROM t').first('n');

test('a batch that fails half way leaves nothing behind', { skip }, async () => {
  const db = await open();
  const insert = (id, n) => db.prepare('INSERT INTO t (id, n) VALUES (?, ?)').bind(id, n);
  await assert.rejects(db.batch([insert('a', 1), insert('b', null)]), /NOT NULL/);
  assert.equal(await count(db), 0);
  const results = await db.batch([insert('a', 1), insert('b', 2)]);
  assert.deepEqual(results.map((r) => r.meta.changes), [1, 1]);
  assert.equal(await count(db), 2);
});

test('run tells how many rows changed, also when a write was skipped', { skip }, async () => {
  const db = await open();
  const insert = db.prepare('INSERT OR IGNORE INTO t (id, n) VALUES (?, ?)').bind('a', 1);
  assert.equal((await insert.run()).meta.changes, 1);
  assert.equal((await insert.run()).meta.changes, 0);
  assert.equal((await db.prepare('UPDATE t SET n = 2 WHERE id = ?').bind('nobody').run()).meta.changes, 0);
});

test('first answers a row, one column of it, or null', { skip }, async () => {
  const db = await open();
  await db.prepare('INSERT INTO t (id, n) VALUES (?, ?)').bind('a', 7).run();
  const row = db.prepare('SELECT * FROM t WHERE id = ?');
  assert.deepEqual(await row.bind('a').first(), { id: 'a', n: 7 });
  assert.equal(await row.bind('a').first('n'), 7);
  assert.equal(await row.bind('nobody').first(), null);
  assert.equal(await row.bind('nobody').first('n'), null);
  await assert.rejects(row.bind('a').first('missing'), /no column missing/);
  assert.deepEqual((await db.prepare('SELECT id FROM t').all()).results, [{ id: 'a' }]);
});

test('a numbered parameter is refused, not bound wrongly', { skip }, async () => {
  const db = await open();
  assert.throws(() => db.prepare('SELECT ?1, ?1'), /numbered parameters/);
});
