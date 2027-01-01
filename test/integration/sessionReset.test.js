/**
 * Integration test: what the SQL editor does to a session stays out of the pool.
 *
 * Skips when PGLENS_TEST_DB_URL is unset.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DB_URL = process.env.PGLENS_TEST_DB_URL;

if (!DB_URL) {
  test('session reset integration (skipped — set PGLENS_TEST_DB_URL to enable)', { skip: true }, () => {});
  return;
}

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'pglens-reset-itest-'));
process.env.PGLENS_SECRET_STORE = 'file';
process.env.PGLENS_LOG_LEVEL = 'silent';

const { createPool, getPool, closePool } = require('../../src/db/connection');
const { txManager } = require('../../src/db/tx');

let pool, id;
test.before(async () => {
  ({ id } = await createPool(DB_URL, 'disable', 'reset', 'public'));
  pool = getPool(id);
});
test.after(() => closePool());

async function assertClean() {
  const seen = await Promise.all(Array.from({ length: 30 }, () => pool.query(
    `SELECT current_setting('statement_timeout') AS t, current_setting('search_path') AS s,
      to_regclass('pg_temp.leak') AS l, now() <> statement_timestamp() AS open`,
  )));
  for (const { rows: [r] } of seen) {
    assert.notEqual(r.t, '7s');
    assert.notEqual(r.s, 'pg_catalog');
    assert.equal(r.l, null);
    assert.equal(r.open, false);
  }
}

const DIRTY = ["SET statement_timeout = '7s'", 'SET search_path TO pg_catalog', 'CREATE TEMP TABLE leak (a int)'];

test('auto-commit run: settings last for the run, not beyond it', async () => {
  const results = await pool.runStatements('public', [...DIRTY, 'SHOW statement_timeout']);
  assert.equal(results.at(-1).rows[0].statement_timeout, '7s');
  await assertClean();
});

test('a failing run is reset too', async () => {
  await assert.rejects(pool.runStatements('public', [...DIRTY, 'SELECT 1/0']), /division by zero/);
  await assertClean();
});

test('a BEGIN without COMMIT is rolled back and says so', async () => {
  await assert.rejects(pool.runStatements('public', ['BEGIN', 'SELECT 1']), /left a transaction open/);
  await assertClean();
  // A complete transaction in one run still works.
  const results = await pool.runStatements('public', ['BEGIN', 'SELECT 1', 'COMMIT']);
  assert.equal(results.length, 3);
});

test('transaction mode resets the session when it ends', async () => {
  await txManager.runQuery({ connectionId: id, tabId: 't', schema: 'public', sql: DIRTY[0] });
  await txManager.commit(id, 't');
  await assertClean();
});

test('a pool can be closed right after a run', async () => {
  const other = await createPool(DB_URL, 'disable', 'reset', 'public');
  await getPool(other.id).runStatements('public', ['SELECT 1']);
  await closePool(other.id); // hangs if the reset is not waited for
});
