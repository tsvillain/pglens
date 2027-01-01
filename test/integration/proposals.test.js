/**
 * Integration test: the approve-before-write loop end to end. A real pglens
 * server and a real `pglens mcp` child share one sandbox HOME; the agent
 * proposes over MCP, the "user" approves or rejects over the HTTP API, and the
 * agent's propose_write call returns the outcome.
 *
 * Skips when PGLENS_TEST_DB_URL is unset.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

const DB_URL = process.env.PGLENS_TEST_DB_URL;

if (!DB_URL) {
  test('proposals integration (skipped — set PGLENS_TEST_DB_URL to enable)', { skip: true }, () => {});
  return;
}

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pglens-proposals-itest-'));
process.env.HOME = sandbox;
process.env.PGLENS_BIND = '127.0.0.1';
process.env.PGLENS_LOG_LEVEL = 'warn';
process.env.PGLENS_SECRET_STORE = 'file';
process.env.PGLENS_NO_UPDATE_CHECK = '1';

const postgres = require('postgres');
const { startServer } = require('../../src/server');
const { loadOrCreateToken } = require('../../src/auth');
const { getTarget } = require('../../src/db/connection');

const BIN = path.join(__dirname, '..', '..', 'bin', 'pglens');
const sql = postgres(DB_URL, { onnotice: () => {} });
let baseUrl, jar, child, connectionId, nextId = 1;
const waiting = new Map();

const http = (p, init = {}) =>
  fetch(baseUrl + p, { ...init, headers: { 'content-type': 'application/json', cookie: jar, ...(init.headers || {}) } });

function tool(name, args) {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  return new Promise((resolve) => waiting.set(id, (msg) => {
    const text = msg.result.content[0].text;
    resolve({ isError: !!msg.result.isError, text, body: msg.result.isError ? null : JSON.parse(text) });
  }));
}

// Act as the user: wait for the newest pending proposal, then decide it.
async function decideNext(action, body = {}) {
  for (let i = 0; i < 50; i++) {
    const { proposals } = await (await http('/api/agent-proposals')).json();
    const p = proposals.find((x) => x.status === 'pending');
    if (p) {
      const res = await http(`/api/agent-proposals/${p.id}/${action}`, { method: 'POST', body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('no pending proposal appeared');
}

test.before(async () => {
  await sql.unsafe(`
    DROP SCHEMA IF EXISTS prop_t CASCADE;
    CREATE SCHEMA prop_t;
    CREATE TABLE prop_t.items (id serial PRIMARY KEY, name text NOT NULL);
    INSERT INTO prop_t.items (name) VALUES ('a'), ('b');
  `).simple();

  const { port } = await startServer({ standalone: false });
  baseUrl = `http://127.0.0.1:${port}`;
  jar = `pglens_token=${loadOrCreateToken()}`;
  const conn = await http('/api/connect', {
    method: 'POST',
    body: JSON.stringify({ url: DB_URL, sslMode: 'disable', name: 'agent-db', schema: 'prop_t' }),
  });
  assert.equal(conn.status, 200);
  connectionId = (await conn.json()).connectionId;

  child = spawn(process.execPath, [BIN, 'mcp', '--connection', 'agent-db', '--schema', 'prop_t'], {
    env: process.env,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    waiting.get(msg.id)?.(msg);
  });
});

test.after(async () => {
  child.stdin.end();
  await new Promise((r) => child.on('exit', r));
  await sql.unsafe('DROP SCHEMA IF EXISTS prop_t CASCADE');
  await sql.end();
  setImmediate(() => process.exit(0)); // the in-process server keeps the loop alive
});

test('approved proposal runs in the agent schema and the agent sees row counts', async () => {
  const [agent, user] = await Promise.all([
    tool('propose_write', { sql: "INSERT INTO items (name) VALUES ('c'); UPDATE items SET name = upper(name)", reason: 'Seed and normalise names' }),
    decideNext('approve'),
  ]);
  assert.equal(user.status, 200);
  assert.equal(user.body.proposal.status, 'applied');
  assert.equal(agent.body.status, 'applied');
  assert.deepEqual(agent.body.results, [{ command: 'INSERT', rowCount: 1 }, { command: 'UPDATE', rowCount: 3 }]);
  const rows = await sql`SELECT name FROM prop_t.items ORDER BY id`;
  assert.deepEqual(rows.map((r) => r.name), ['A', 'B', 'C']);
});

test('CREATE INDEX CONCURRENTLY runs alone, outside a transaction', async () => {
  const [agent] = await Promise.all([
    tool('propose_write', { sql: 'CREATE INDEX CONCURRENTLY items_name_idx ON items (name)', reason: 'Speed up name lookups' }),
    decideNext('approve'),
  ]);
  assert.equal(agent.body.status, 'applied');
  assert.deepEqual(agent.body.results, [{ command: 'CREATE INDEX', rowCount: 0 }]);
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname = 'prop_t' AND indexname = 'items_name_idx'`;
  assert.equal(n, 1);

  const mixed = await tool('propose_write', { sql: 'DROP INDEX CONCURRENTLY items_name_idx; VACUUM items', reason: 'Clean up' });
  assert.equal(mixed.isError, true);
  assert.match(mixed.text, /on its own/);
});

test('a failed CREATE INDEX CONCURRENTLY is not reported as rolled back', async () => {
  await sql`CREATE TABLE prop_t.dupes AS SELECT 1 AS a FROM generate_series(1, 2)`;
  const [agent] = await Promise.all([
    tool('propose_write', { sql: 'CREATE UNIQUE INDEX CONCURRENTLY dupes_a ON dupes (a)', reason: 'Enforce uniqueness' }),
    decideNext('approve'),
  ]);
  assert.equal(agent.body.status, 'failed');
  assert.match(agent.body.error, /not confirmed as rolled back/);
  const [{ valid }] = await sql`SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = 'prop_t.dupes_a'::regclass`;
  assert.equal(valid, false); // what the agent must be told about
});

test('a constraint that fails at COMMIT is reported as rolled back', async () => {
  await sql`CREATE TABLE prop_t.deferred (a int UNIQUE DEFERRABLE INITIALLY DEFERRED)`;
  const [agent, user] = await Promise.all([
    tool('propose_write', { sql: 'INSERT INTO deferred VALUES (1), (1)', reason: 'test' }),
    decideNext('approve'),
  ]);
  assert.equal(user.body.proposal.rolledBack, true);
  assert.match(agent.body.error, /nothing was applied/);
});

test('failing to save the outcome of a committed proposal does not call it failed', async (t) => {
  const proposals = require('../../src/db/proposals');
  await sql`CREATE TABLE prop_t.saved (a int)`;
  const p = proposals.create({ connectionId, connectionName: 'agent-db', target: getTarget(connectionId), schema: 'prop_t', sql: 'INSERT INTO saved VALUES (1)', reason: 'test' });
  const rename = fs.renameSync;
  let writes = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.includes(p.id) && ++writes === 2) throw new Error('ENOSPC: no space left on device');
    return rename(from, to);
  });
  const res = await http(`/api/agent-proposals/${p.id}/approve`, { method: 'POST', body: '{}' });
  const { error } = await res.json();
  t.mock.restoreAll();
  assert.equal(res.status, 500);
  assert.match(error.message, /was applied/);
  assert.notEqual(proposals.get(p.id).status, 'failed');
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM prop_t.saved`;
  assert.equal(n, 1);

  // Once the disk is writable again, the real outcome is recorded.
  await http('/api/agent-proposals');
  assert.equal(proposals.get(p.id).status, 'applied');
});

test('a failing statement rolls back the whole proposal', async () => {
  const [agent] = await Promise.all([
    tool('propose_write', { sql: "INSERT INTO items (name) VALUES ('d'); INSERT INTO items (name) VALUES (NULL)", reason: 'Two inserts' }),
    decideNext('approve'),
  ]);
  assert.equal(agent.body.status, 'failed');
  assert.match(agent.body.error, /null value/);
  assert.match(agent.body.error, /nothing was applied/);
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM prop_t.items`;
  assert.equal(n, 3);
});

// Queued straight to the file, so each test controls the SQL exactly.
async function previewFile(sqlText) {
  const proposals = require('../../src/db/proposals');
  const p = proposals.create({ connectionId, connectionName: 'agent-db', target: getTarget(connectionId), schema: 'prop_t', sql: sqlText, reason: 'test' });
  const res = await http(`/api/agent-proposals/${p.id}/preview`, { method: 'POST', body: '{}' });
  const body = await res.json();
  proposals.transition(p.id, 'pending', { status: 'rejected' });
  return { status: res.status, body };
}

const names = async () => (await sql`SELECT name FROM prop_t.items ORDER BY id`).map((r) => r.name);

test('preview returns planner row estimates and changes nothing', async () => {
  await sql`ANALYZE prop_t.items`;
  const { status, body } = await previewFile("DELETE FROM items WHERE name <> 'A'; UPDATE items SET name = 'z'");
  assert.equal(status, 200);
  assert.equal(body.error, null);
  assert.deepEqual(body.estimates.map((e) => [e.command, e.table]), [['DELETE', 'items'], ['UPDATE', 'items']]);
  assert.equal(body.estimates[1].rows, 3);
  assert.deepEqual(await names(), ['A', 'B', 'C']);
});

test('preview never executes the SQL, side effects included', async () => {
  const started = Date.now();
  const { status, body } = await previewFile(
    "DELETE FROM items WHERE pg_terminate_backend(pg_backend_pid()); INSERT INTO items (name) SELECT pg_sleep(10)::text",
  );
  assert.equal(status, 200); // a terminated session would have been a 500
  assert.deepEqual(body.estimates.map((e) => e.command), ['DELETE', 'INSERT']);
  assert.ok(Date.now() - started < 3000);
  assert.deepEqual(await names(), ['A', 'B', 'C']);
});

test('preview cannot be escaped by a COMMIT hidden from the splitter', async () => {
  // Schema-qualified: COMMIT also drops the SET LOCAL search_path.
  for (const q of [
    'DELETE FROM items WHERE false -- x\r; COMMIT; DELETE FROM prop_t.items',
    'DELETE FROM items AS a$b$; COMMIT; DELETE FROM prop_t.items',
    // Still one statement to the splitter: only the wire protocol stops it.
    "DELETE FROM items WHERE name = E'a'\n'\\''; COMMIT; DELETE FROM prop_t.items --'",
  ]) {
    await previewFile(q);
    assert.deepEqual(await names(), ['A', 'B', 'C'], q);
  }
});

test('preview reports what the planner rejects', async () => {
  const { status, body } = await previewFile('UPDATE items SET nope = 1');
  assert.equal(status, 200);
  assert.equal(body.estimates, null);
  assert.match(body.error, /column "nope"/);
});

test('a read before a write does not hide the write\'s planner error', async () => {
  const { body } = await previewFile('SELECT 1; UPDATE items SET nope = 1');
  assert.equal(body.estimates, null);
  assert.match(body.error, /statement 2: .*column "nope"/);
});

test('preview lists a read-only WITH so estimates stay one per statement', async () => {
  const { body } = await previewFile("WITH x AS (SELECT 1) SELECT * FROM x; DELETE FROM items WHERE name = 'A'");
  assert.equal(body.error, null);
  assert.deepEqual(body.estimates.map((e) => e.command), ['SELECT', 'DELETE']);
});

test('preview gives no estimate for DDL or writes that depend on it', async () => {
  const { status, body } = await previewFile('CREATE TABLE fresh (a int); INSERT INTO fresh VALUES (1)');
  assert.equal(status, 200);
  assert.equal(body.error, null);
  assert.deepEqual(body.estimates, [
    { command: 'CREATE TABLE', table: null, rows: null },
    { command: 'INSERT INTO', table: null, rows: null },
  ]);
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'prop_t' AND tablename = 'fresh'`;
  assert.equal(n, 0);
});

test('approve refuses SQL that ends the transaction itself', async () => {
  const proposals = require('../../src/db/proposals');
  const p = proposals.create({ connectionId, connectionName: 'agent-db', target: getTarget(connectionId), schema: 'prop_t', sql: 'DELETE FROM items; COMMIT; INSERT INTO items (name) VALUES (NULL)', reason: 'test' });
  const res = await http(`/api/agent-proposals/${p.id}/approve`, { method: 'POST', body: '{}' });
  assert.equal(res.status, 400);
  assert.equal(proposals.get(p.id).status, 'pending');
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM prop_t.items`;
  assert.equal(n, 3);
  proposals.transition(p.id, 'pending', { status: 'rejected' });
});

test('rejected proposal returns the note and runs nothing', async () => {
  const [agent] = await Promise.all([
    tool('propose_write', { sql: 'DROP TABLE items', reason: 'Clean up' }),
    decideNext('reject', { note: 'Keep the table, archive rows instead' }),
  ]);
  assert.equal(agent.body.status, 'rejected');
  assert.equal(agent.body.note, 'Keep the table, archive rows instead');
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM prop_t.items`;
  assert.equal(n, 3);

  const status = await tool('proposal_status', { id: agent.body.id });
  assert.equal(status.body.status, 'rejected');
});

test('a decided proposal cannot be decided again', async () => {
  const { proposals } = await (await http('/api/agent-proposals')).json();
  const res = await http(`/api/agent-proposals/${proposals[0].id}/approve`, { method: 'POST', body: '{}' });
  assert.equal(res.status, 409);
});

test('a proposal never runs on a database its connection was edited to', async () => {
  const proposals = require('../../src/db/proposals');
  const edit = (url, name) => http(`/api/connections/${connectionId}`, {
    method: 'PUT', body: JSON.stringify({ url, sslMode: 'disable', name, schema: 'prop_t' }),
  });
  const otherUrl = Object.assign(new URL(DB_URL), { pathname: '/pglens_prop_other' }).href;
  await sql.unsafe('DROP DATABASE IF EXISTS pglens_prop_other');
  await sql.unsafe('CREATE DATABASE pglens_prop_other');
  const other = postgres(otherUrl, { onnotice: () => {} });
  try {
    await other.unsafe('CREATE SCHEMA prop_t; CREATE TABLE prop_t.items (id serial, name text)').simple();
    const queued = tool('propose_write', { sql: "INSERT INTO items (name) VALUES ('moved')", reason: 'test' });
    let p;
    while (!p) {
      p = proposals.list().find((x) => x.status === 'pending');
      await new Promise((r) => setTimeout(r, 50));
    }

    assert.equal((await edit(otherUrl, 'agent-db')).status, 200);
    for (const action of ['approve', 'preview']) {
      const res = await http(`/api/agent-proposals/${p.id}/${action}`, { method: 'POST', body: '{}' });
      assert.equal(res.status, 409, action);
      assert.match((await res.json()).error.message, /now points to pglens_prop_other on/);
    }
    assert.equal(proposals.get(p.id).status, 'pending');
    assert.equal((await other`SELECT count(*)::int AS n FROM prop_t.items`)[0].n, 0);

    // Renaming, or editing back to the same database, doesn't block it.
    assert.equal((await edit(DB_URL, 'renamed')).status, 200);
    const res = await http(`/api/agent-proposals/${p.id}/approve`, { method: 'POST', body: '{}' });
    assert.equal(res.status, 200);
    assert.equal((await queued).body.status, 'applied');
  } finally {
    await edit(DB_URL, 'agent-db');
    await other.end();
    await sql.unsafe('DROP DATABASE IF EXISTS pglens_prop_other');
  }
});

test('a proposal with no recorded database is refused', async () => {
  const proposals = require('../../src/db/proposals');
  const p = proposals.create({ connectionId, connectionName: 'agent-db', schema: 'prop_t', sql: 'DELETE FROM items', reason: 'test' });
  const before = await names();
  const res = await http(`/api/agent-proposals/${p.id}/approve`, { method: 'POST', body: '{}' });
  assert.equal(res.status, 409);
  assert.deepEqual(await names(), before);
  proposals.transition(p.id, 'pending', { status: 'rejected' });
});

test('settings a proposal changes do not reach later queries', async () => {
  const proposals = require('../../src/db/proposals');
  const { getPool } = require('../../src/db/connection');
  const p = proposals.create({
    connectionId, connectionName: 'agent-db', target: getTarget(connectionId), schema: 'prop_t',
    sql: "SET statement_timeout = '7s'; SET search_path TO pg_catalog; CREATE TEMP TABLE leak (a int)", reason: 'test',
  });
  const res = await http(`/api/agent-proposals/${p.id}/approve`, { method: 'POST', body: '{}' });
  assert.equal((await res.json()).proposal.status, 'applied');
  const seen = await Promise.all(Array.from({ length: 30 }, () => getPool(connectionId).query(
    "SELECT current_setting('statement_timeout') AS t, current_setting('search_path') AS s, to_regclass('pg_temp.leak') AS l",
  )));
  for (const { rows: [r] } of seen) {
    assert.notEqual(r.t, '7s');
    assert.notEqual(r.s, 'pg_catalog');
    assert.equal(r.l, null);
  }
});

test('a server stopped mid-run: SIGTERM waits for the outcome, SIGKILL is recovered on restart', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pglens-restart-itest-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, HOME: home, PGLENS_PORT: String(port) };
  let server, cookie;
  const call = (p, init = {}) => fetch(`http://127.0.0.1:${port}${p}`, { ...init, headers: { 'content-type': 'application/json', cookie } });
  const start = async () => {
    server = spawn(process.execPath, [BIN, 'serve'], { env, stdio: 'ignore' });
    for (let i = 0; i < 100; i++) {
      if (await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    cookie = `pglens_token=${fs.readFileSync(path.join(home, '.pglens', 'token'), 'utf8').trim()}`;
  };
  const stop = (signal) => new Promise((r) => { server.once('exit', r); server.kill(signal); });
  const file = (id) => path.join(home, '.pglens', 'proposals', `${id}.json`);
  const read = (id) => JSON.parse(fs.readFileSync(file(id), 'utf8'));
  // Approve a proposal and return once it is executing in Postgres.
  const approveAndWait = async (id, sqlText, conn) => {
    fs.mkdirSync(path.dirname(file(id)), { recursive: true });
    fs.writeFileSync(file(id), JSON.stringify({
      id, connectionId: conn, connectionName: 'r', target: getTarget(connectionId), schema: 'prop_t',
      sql: sqlText, reason: 'test', status: 'pending', createdAt: new Date().toISOString(),
    }));
    call(`/api/agent-proposals/${id}/approve`, { method: 'POST', body: '{}' }).catch(() => {});
    for (let i = 0; i < 100; i++) {
      const [{ n }] = await sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE query LIKE 'SELECT pg_sleep%' AND state = 'active'`;
      if (n) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('proposal never started');
  };
  try {
    await start();
    const conn = (await (await call('/api/connect', {
      method: 'POST', body: JSON.stringify({ url: DB_URL, sslMode: 'disable', name: 'r', schema: 'prop_t' }),
    })).json()).connectionId;

    const a = '11111111-1111-4111-8111-111111111111';
    await approveAndWait(a, 'SELECT pg_sleep(1)', conn);
    await stop('SIGTERM');
    assert.equal(read(a).status, 'applied');

    await start();
    const b = '22222222-2222-4222-8222-222222222222';
    await approveAndWait(b, 'SELECT pg_sleep(3)', conn);
    await stop('SIGKILL');
    assert.equal(read(b).status, 'running');

    await start();
    const { proposals } = await (await call('/api/agent-proposals')).json();
    const p = proposals.find((x) => x.id === b);
    assert.equal(p.status, 'failed');
    assert.equal(p.rolledBack, false);
    assert.match(p.error, /stopped while this was running/);
  } finally {
    await stop('SIGKILL');
  }
});
