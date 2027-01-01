/**
 * Integration test: runs `pglens mcp --url` as a child process against a real
 * Postgres and speaks MCP to it over stdio, the way an agent does.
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
  test('mcp integration (skipped — set PGLENS_TEST_DB_URL to enable)', { skip: true }, () => {});
  return;
}

const postgres = require('postgres');
const BIN = path.join(__dirname, '..', '..', 'bin', 'pglens');
const sql = postgres(DB_URL, { onnotice: () => {} });

let child, lines, nextId = 1;
const waiting = new Map();

function rpc(method, params) {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((resolve, reject) => {
    waiting.set(id, resolve);
    child.once('exit', (code) => reject(new Error(`pglens mcp exited (${code})`)));
  });
}

async function tool(name, args) {
  const res = await rpc('tools/call', { name, arguments: args });
  const text = res.result.content[0].text;
  return { isError: !!res.result.isError, text, body: res.result.isError ? null : JSON.parse(text) };
}

test.before(async () => {
  await sql.unsafe(`
    DROP SCHEMA IF EXISTS mcp_t CASCADE;
    CREATE SCHEMA mcp_t;
    CREATE TABLE mcp_t.users (id serial PRIMARY KEY, email text NOT NULL UNIQUE, password_hash text);
    CREATE TABLE mcp_t.orders (id serial PRIMARY KEY, user_id int REFERENCES mcp_t.users(id), total numeric);
    INSERT INTO mcp_t.users (email, password_hash) VALUES ('a@example.com', 'h1'), ('b@example.com', 'h2');
    INSERT INTO mcp_t.orders (user_id, total) VALUES (1, 10), (1, 5), (2, 7);
    CREATE FUNCTION mcp_t.sneaky() RETURNS int LANGUAGE sql AS 'UPDATE mcp_t.orders SET total = 0 RETURNING 1';
  `).simple();

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pglens-mcp-itest-'));
  child = spawn(process.execPath, [BIN, 'mcp', '--url', DB_URL, '--schema', 'mcp_t'], {
    env: { ...process.env, HOME: home, PGLENS_NO_UPDATE_CHECK: '1', PGLENS_SECRET_STORE: 'file' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  lines = readline.createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    const msg = JSON.parse(line); // anything non-JSON on stdout fails the suite
    waiting.get(msg.id)?.(msg);
  });
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  assert.equal(init.result.serverInfo.name, 'pglens');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
});

test.after(async () => {
  child.stdin.end();
  await new Promise((r) => child.on('exit', r));
  await sql.unsafe('DROP SCHEMA IF EXISTS mcp_t CASCADE');
  await sql.end();
});

test('list_tables shows the schema', async () => {
  const { body } = await tool('list_tables', {});
  assert.deepEqual(body.tables.map((t) => t.name), ['orders', 'users']);
});

test('describe_table returns columns, keys and references', async () => {
  const { body } = await tool('describe_table', { table: 'users' });
  assert.deepEqual(body.columns.map((c) => c.name), ['id', 'email', 'password_hash']);
  assert.ok(body.constraints.some((c) => /PRIMARY KEY/.test(c)));
  assert.equal(body.referenced_by[0].from, 'mcp_t.orders');
  const missing = await tool('describe_table', { table: 'nope' });
  assert.equal(missing.isError, true);
});

test('query reads rows with redaction, unqualified names resolve in the schema', async () => {
  const { body } = await tool('query', { sql: 'SELECT u.email, u.password_hash, sum(o.total) AS spent FROM users u JOIN orders o ON o.user_id = u.id GROUP BY 1, 2 ORDER BY 1' });
  assert.equal(body.row_count, 2);
  assert.equal(body.rows[0].email, 'a@example.com');
  assert.equal(body.rows[0].password_hash, '[redacted]');
  assert.equal(body.rows[0].spent, '15');
});

test('a write hidden in a function is stopped by the READ ONLY transaction', async () => {
  const res = await tool('query', { sql: 'SELECT mcp_t.sneaky()' });
  assert.equal(res.isError, true);
  assert.match(res.text, /read-only transaction/);
  const [{ total }] = await sql`SELECT sum(total)::int AS total FROM mcp_t.orders`;
  assert.equal(total, 22);
});

test('a COMMIT hidden from the splitter cannot end the READ ONLY transaction', async () => {
  for (const q of [
    'SELECT 1 -- x\r; COMMIT; SELECT mcp_t.sneaky()',
    'SELECT 1 AS a$b$; COMMIT; SELECT mcp_t.sneaky()',
    // Still one statement to the splitter: only the wire protocol stops it.
    "SELECT E'a'\n'\\''; COMMIT; SELECT mcp_t.sneaky() --'",
  ]) {
    const res = await tool('query', { sql: q });
    assert.equal(res.isError, true, q);
    const [{ total }] = await sql`SELECT sum(total)::int AS total FROM mcp_t.orders`;
    assert.equal(total, 22, q);
  }
});

test('lexical gate rejects plain writes', async () => {
  const res = await tool('query', { sql: 'DELETE FROM users' });
  assert.equal(res.isError, true);
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM mcp_t.users`;
  assert.equal(n, 2);
});
