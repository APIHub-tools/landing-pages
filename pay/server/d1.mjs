// The database as src/ uses it (prepare / bind / run / all / first / batch), over one SQLite file
// (node:sqlite, Node 22.13 or newer). Plain "?" parameters only: node:sqlite binds numbered ones (?1) by name.
import { DatabaseSync } from 'node:sqlite';

export function openDatabase(file) {
  const db = new DatabaseSync(file);
  // A write is on disk before its request is answered: these rows are who paid.
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000');

  const plain = (row) => (row ? { ...row } : null);
  const written = ({ changes, lastInsertRowid }) => ({
    success: true,
    results: [],
    meta: { changes: Number(changes), last_row_id: Number(lastInsertRowid) },
  });

  function statement(sql, values = []) {
    if (/\?\d/.test(sql)) throw new Error(`numbered parameters are not supported: ${sql}`);
    const runNow = () => written(db.prepare(sql).run(...values));
    return {
      bind: (...next) => statement(sql, next),
      runNow,
      run: async () => runNow(),
      all: async () => ({ success: true, results: db.prepare(sql).all(...values).map(plain), meta: {} }),
      // The first row, or one column of it; null when there is no row.
      async first(column) {
        const row = plain(db.prepare(sql).get(...values));
        if (row === null || column === undefined) return row;
        if (!(column in row)) throw new Error(`no column ${column} in: ${sql}`);
        return row[column];
      },
    };
  }

  return {
    prepare: (sql) => statement(sql),
    // All of the statements or none of them, Nothing else runs in between: the calls are synchronous.
    async batch(statements) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map((s) => s.runNow());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    // A consistent copy of the whole database in one new file (which must not exist yet).
    snapshot: (file) => db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`),
    close: () => db.close(),
  };
}
