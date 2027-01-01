/**
 * Unit tests for the MCP server (`pglens mcp`): protocol handling, the
 * read-only gate and result redaction. The database side is faked; the
 * READ ONLY transaction itself is covered by the integration suite.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'pglens-mcp-'));

const { handleMessage, createTools, shapeRows, TOOLS } = require('../../src/mcp');
const { compileRedactRules } = require('../../src/ai/assistant');

// Fake postgres.js client: records statements, returns `rows` for the agent's.
function fakeSql(rows = [], columns = []) {
  const seen = [];
  return {
    seen,
    begin: async (mode, fn) => {
      seen.push(`BEGIN ${mode}`);
      const tx = {
        unsafe: async (text) => {
          seen.push(text.trim());
          if (/^SET LOCAL|pg_class WHERE oid/.test(text.trim())) return Object.assign([], { columns: [] });
          return Object.assign([...rows], { columns });
        },
      };
      return fn(tx);
    },
  };
}

const call = (tools, name, args) =>
  handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { tools, label: 'db' });

test('initialize advertises tools and echoes the protocol version', async () => {
  const res = await handleMessage(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    { tools: {}, label: 'db' },
  );
  assert.equal(res.result.protocolVersion, '2025-03-26');
  assert.deepEqual(res.result.capabilities, { tools: {} });
  assert.equal(res.result.serverInfo.name, 'pglens');
});

test('notifications get no reply; unknown methods get -32601', async () => {
  assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, { tools: {} }), null);
  const res = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'resources/list' }, { tools: {} });
  assert.equal(res.error.code, -32601);
});

test('tools/list: only propose_write is marked as a write', async () => {
  const res = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { tools: {} });
  assert.deepEqual(res.result.tools.map((t) => t.name),
    ['list_tables', 'describe_table', 'query', 'propose_write', 'proposal_status']);
  assert.deepEqual(TOOLS.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name), ['propose_write']);
});

test('propose_write is refused without a saved connection (--url)', async () => {
  const res = await call(createTools({ sql: fakeSql(), schema: 'public' }), 'propose_write', { sql: 'DELETE FROM t', reason: 'x' });
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /saved pglens connection/);
});

test('propose_write queues a pending file and returns pending after the wait', async () => {
  const proposals = require('../../src/db/proposals');
  const tools = createTools({ sql: fakeSql(), schema: 'app', connectionId: 'c1', label: 'db', waitMs: 10 });
  const noReason = await call(tools, 'propose_write', { sql: 'DELETE FROM t', reason: ' ' });
  assert.equal(noReason.result.isError, true);

  const res = await call(tools, 'propose_write', { sql: 'DELETE FROM t WHERE id = 1', reason: 'remove test row' });
  const body = JSON.parse(res.result.content[0].text);
  assert.equal(body.status, 'pending');
  const stored = proposals.get(body.id);
  assert.equal(stored.connectionId, 'c1');
  assert.equal(stored.schema, 'app');

  // Another connection's server can't read it.
  const other = createTools({ sql: fakeSql(), schema: 'app', connectionId: 'c2' });
  assert.equal((await call(other, 'proposal_status', { id: body.id })).result.isError, true);

  // A decision is seen by proposal_status; a second decision conflicts.
  assert.equal(proposals.transition(body.id, 'pending', { status: 'rejected', note: 'no' }).proposal.status, 'rejected');
  assert.equal(proposals.transition(body.id, 'pending', { status: 'running' }).error, 'conflict');
  const status = JSON.parse((await call(tools, 'proposal_status', { id: body.id })).result.content[0].text);
  assert.deepEqual(status, { id: body.id, status: 'rejected', note: 'no' });
});

test('propose_write refuses SQL that controls its own transaction', async () => {
  const tools = createTools({ sql: fakeSql(), schema: 'app', connectionId: 'c1', label: 'db', waitMs: 10 });
  const res = await call(tools, 'propose_write', { sql: 'COMMIT; DELETE FROM users', reason: 'x' });
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /one transaction/);
});

test('proposals.get ignores ids that are not uuids (no path traversal)', () => {
  const proposals = require('../../src/db/proposals');
  assert.equal(proposals.get('../connections'), null);
});

test('unknown tool and prototype names are rejected', async () => {
  const tools = createTools({ sql: fakeSql(), schema: 'public' });
  assert.equal((await call(tools, 'drop_everything', {})).error.code, -32602);
  assert.equal((await call(tools, 'constructor', {})).error.code, -32602);
});

test('query rejects writes, DDL, side effects and multiple statements without touching the db', async () => {
  const sql = fakeSql();
  const tools = createTools({ sql, schema: 'public' });
  for (const bad of [
    'DELETE FROM users',
    'UPDATE users SET admin = true',
    'DROP TABLE users',
    'WITH x AS (DELETE FROM users RETURNING *) SELECT * FROM x',
    'SELECT pg_terminate_backend(123)',
    'SELECT * INTO copy FROM users',
    'SELECT 1; COMMIT',
    'SET TRANSACTION READ WRITE',
    '',
  ]) {
    const res = await call(tools, 'query', { sql: bad });
    assert.equal(res.result.isError, true, bad);
  }
  assert.deepEqual(sql.seen, []);
});

test('query runs inside a read only transaction and caps rows', async () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({ id: i }));
  const sql = fakeSql(rows, [{ name: 'id', table: 0 }]);
  const tools = createTools({ sql, schema: 'app' });
  const res = await call(tools, 'query', { sql: 'SELECT id FROM t', max_rows: 2 });
  const body = JSON.parse(res.result.content[0].text);
  assert.equal(sql.seen[0], 'BEGIN read only');
  assert.ok(sql.seen.includes('SET LOCAL search_path TO "app", public'));
  assert.equal(body.row_count, 5);
  assert.equal(body.truncated, true);
  assert.deepEqual(body.rows, [{ id: 0 }, { id: 1 }]);
});

test('postgres errors come back as tool errors the agent can read', async () => {
  const sql = { begin: async () => { throw new Error('relation "nope" does not exist'); } };
  const res = await call(createTools({ sql, schema: 'public' }), 'query', { sql: 'SELECT * FROM nope' });
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /relation "nope" does not exist/);
});

test('shapeRows masks credential columns and redaction rules, clips and collapses binary', () => {
  const isRedacted = compileRedactRules(['payments', 'users.email']);
  const tableOf = new Map([[1, 'users'], [2, 'payments']]);
  const columns = [
    { name: 'id', table: 1 }, { name: 'email', table: 1 }, { name: 'password_hash', table: 1 },
    { name: 'amount', table: 2 }, { name: 'blob', table: 0 }, { name: 'bio', table: 1 },
  ];
  const [row] = shapeRows(
    [{ id: 1, email: 'a@example.com', password_hash: 'x', amount: '9.99', blob: Buffer.alloc(3), bio: 'y'.repeat(3000) }],
    columns, tableOf, isRedacted,
  );
  assert.equal(row.id, 1);
  assert.equal(row.email, '[redacted]');
  assert.equal(row.password_hash, '[redacted]');
  assert.equal(row.amount, '[redacted]');
  assert.equal(row.blob, '<binary 3 bytes>');
  assert.equal(row.bio.length, 2001);
});
