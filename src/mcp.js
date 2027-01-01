/**
 * `pglens mcp`: read-only database access for coding agents (Claude Code,
 * Cursor, Codex, ...) over the Model Context Protocol, stdio transport.
 *
 * The agent sees one database, chosen by the user when the server is started,
 * and can only read it. Three layers keep it that way:
 *   1. a lexical gate (the AI-mode `isReadOnly` check): one statement, read
 *      keywords only, no side-effecting built-ins like pg_terminate_backend;
 *   2. every query runs in a `READ ONLY` transaction that is always rolled
 *      back, so Postgres itself refuses any write the gate missed;
 *   3. a statement timeout and a row cap.
 * Writes are only proposed (`propose_write`): they land in a queue the user
 * approves in the pglens UI, and the pglens server runs them (src/db/proposals.js).
 * Result values in credential-like columns, and in the user's AI-mode
 * redaction rules, are masked before they reach the agent. Every call is
 * logged to the pglens log (`pglens logs`), tagged `mcp`.
 *
 * The protocol is newline-delimited JSON-RPC 2.0 on stdin/stdout.
 * ponytail: hand-rolled, tools only (no resources/prompts/sampling). Swap for
 * the official SDK if we ever need more of the spec than tools/list + call.
 */

const readline = require('readline');
const logger = require('./log');
const { quoteIdent } = require('./db/identifier');
const { splitStatements, normalizeForMatch, needsNoTransaction, controlsTransaction } = require('./db/statements');
const { isReadOnly, compileRedactRules, getConfig } = require('./ai/assistant');
const { redactedColumns } = require('./db/redactPlan');
const proposals = require('./db/proposals');

const VERSION = require('../package.json').version;
const DEFAULT_ROWS = 100;
const MAX_ROWS = 1000;
const MAX_CELL_CHARS = 2000;
const STATEMENT_TIMEOUT_MS = 15000;
const PROPOSAL_WAIT_MS = 45000;
const PROPOSAL_POLL_MS = 1000;

// ---- Database side ----------------------------------------------------------

/**
 * Run one read-only statement. `sql` is a postgres.js client. The transaction
 * is opened READ ONLY and a first query runs before the agent's, which locks
 * the mode: `SET TRANSACTION READ WRITE` fails once any query has run.
 */
async function readOnlyQuery(sql, schema, text, { params = [], maxRows, isRedacted } = {}) {
  const ROLLBACK = Symbol('rollback');
  let out;
  try {
    await sql.begin('read only', async (tx) => {
      await tx.unsafe(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
      await tx.unsafe(`SET LOCAL search_path TO ${quoteIdent(schema)}, public`);
      // Extended protocol: Postgres refuses more than one statement, so a COMMIT
      // the splitter missed can't end the READ ONLY transaction.
      const q = tx.unsafe(text, params, { simple: false });
      let rows;
      if (maxRows) {
        // Fetch one batch and close the cursor, so a huge result never loads.
        const end = await q.cursor(maxRows, (batch) => { rows = batch; return sql.CLOSE; });
        rows = rows || end;
      } else {
        rows = await q;
      }
      const columns = rows.columns || [];
      const masks = isRedacted
        ? await redactedColumns(tx, columns, text, normalizeForMatch(text), isRedacted)
        : [];
      out = { rows, columns, masked: new Set(columns.filter((_c, i) => masks[i]).map((c) => c.name)) };
      throw ROLLBACK;
    });
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
  return out;
}

// Mask redacted cells, clip long values, collapse binary. Mutates nothing.
function shapeRows(rows, masked) {
  return rows.map((row) => {
    const o = {};
    for (const [k, v] of Object.entries(row)) {
      if (v === null) o[k] = null;
      else if (masked.has(k)) o[k] = '[redacted]';
      else if (Buffer.isBuffer(v)) o[k] = `<binary ${v.length} bytes>`;
      else if (typeof v === 'string' && v.length > MAX_CELL_CHARS) o[k] = `${v.slice(0, MAX_CELL_CHARS)}…`;
      else o[k] = v;
    }
    return o;
  });
}

// ---- Tools ------------------------------------------------------------------

const TOOLS = [
  {
    name: 'list_tables',
    description:
      'List tables and views in the database schema, with estimated row counts and comments. Start here.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'describe_table',
    description:
      'Columns (type, nullable, default), primary key, foreign keys and indexes of one table.',
    inputSchema: {
      type: 'object',
      properties: { table: { type: 'string', description: 'Table name, unquoted.' } },
      required: ['table'],
      additionalProperties: false,
    },
  },
  {
    name: 'query',
    description:
      'Run ONE read-only SQL statement (SELECT, WITH, EXPLAIN, SHOW, VALUES, TABLE) and get rows as JSON. '
      + 'Writes, DDL and side-effecting functions are rejected; the database enforces read-only as well. '
      + `Rows are capped (default ${DEFAULT_ROWS}, max ${MAX_ROWS}); add your own LIMIT/ORDER BY for large tables. `
      + 'Credential-like columns, and values computed from them, come back as [redacted].',
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string' },
        max_rows: { type: 'integer', minimum: 1, maximum: MAX_ROWS },
      },
      required: ['sql'],
      additionalProperties: false,
    },
  },
].map((t) => ({ ...t, annotations: { readOnlyHint: true, openWorldHint: false } }));

TOOLS.push(
  {
    name: 'propose_write',
    description:
      'Propose a change (INSERT, UPDATE, DELETE, DDL, a migration). It does NOT run now: the user reviews the SQL '
      + 'in pglens and approves or rejects it. Approved SQL runs as one transaction, all or nothing. '
      + 'A statement that cannot run in a transaction (CREATE/DROP INDEX CONCURRENTLY, REINDEX CONCURRENTLY, VACUUM) '
      + 'must be proposed alone; it then runs outside a transaction. '
      + `Waits up to ${PROPOSAL_WAIT_MS / 1000}s for the decision; if still pending, returns the id for proposal_status. `
      + 'Give a reason the user can judge the change by.',
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: 'The full SQL to run. Several statements are allowed.' },
        reason: { type: 'string', description: 'Why this change is needed, in one or two sentences.' },
      },
      required: ['sql', 'reason'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'proposal_status',
    description: 'Status of a proposal from propose_write: pending, running, applied, failed or rejected, with the result or the reviewer\'s note.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
);

// What the agent sees of a proposal.
function proposalView(p) {
  const out = { id: p.id, status: p.status };
  if (p.status === 'pending') out.message = 'Waiting for the user to approve or reject it in pglens (Agent requests). Call proposal_status later.';
  if (p.status === 'running') out.message = 'Approved and running.';
  if (p.status === 'applied') out.results = p.results;
  if (p.status === 'failed') {
    out.error = p.rolledBack
      ? `${p.error} (nothing was applied: the transaction rolled back)`
      : `${p.error} (not confirmed as rolled back: some of it may have been applied, e.g. an invalid index. Check the database before proposing it again)`;
  }
  if (p.status === 'rejected') out.note = p.note || 'Rejected without a note. Ask the user what to change.';
  return out;
}

// The planner's statistics hold sampled column values, redacted columns included.
const STATISTICS_RULES = [
  ...[1, 2, 3, 4, 5].map((i) => `pg_statistic.stavalues${i}`),
  'pg_statistic_ext_data.stxdmcv', 'pg_statistic_ext_data.stxdexpr',
];

class ToolError extends Error {}

function createTools({ sql, schema, redact = [], connectionId = null, target, label = '', waitMs = PROPOSAL_WAIT_MS }) {
  const isRedacted = compileRedactRules([...redact, ...STATISTICS_RULES]);

  return {
    async list_tables() {
      const { rows } = await readOnlyQuery(sql, schema, `
        SELECT c.relname AS name,
               CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'table' WHEN 'v' THEN 'view'
                              WHEN 'm' THEN 'materialized view' WHEN 'f' THEN 'foreign table' END AS kind,
               GREATEST(c.reltuples, 0)::bigint AS estimated_rows,
               obj_description(c.oid, 'pg_class') AS comment
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m','f')
        ORDER BY c.relname`, { params: [schema] });
      return { schema, tables: [...rows] };
    },

    async describe_table({ table }) {
      if (typeof table !== 'string' || !table) throw new ToolError('`table` is required.');
      const { rows } = await readOnlyQuery(sql, schema, `
        WITH t AS (
          SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = $2
        )
        SELECT
          (SELECT json_agg(json_build_object(
              'name', a.attname,
              'type', format_type(a.atttypid, a.atttypmod),
              'nullable', NOT a.attnotnull,
              'default', pg_get_expr(d.adbin, d.adrelid),
              'comment', col_description(a.attrelid, a.attnum)) ORDER BY a.attnum)
           FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
           WHERE a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
          (SELECT json_agg(pg_get_constraintdef(k.oid) ORDER BY k.conname)
           FROM pg_constraint k WHERE k.conrelid = t.oid AND k.contype IN ('p','u','c')) AS constraints,
          (SELECT json_agg(json_build_object(
              'name', k.conname, 'definition', pg_get_constraintdef(k.oid)) ORDER BY k.conname)
           FROM pg_constraint k WHERE k.conrelid = t.oid AND k.contype = 'f') AS foreign_keys,
          (SELECT json_agg(json_build_object(
              'from', format('%I.%I', rn.nspname, rc.relname), 'definition', pg_get_constraintdef(k.oid)))
           FROM pg_constraint k
           JOIN pg_class rc ON rc.oid = k.conrelid JOIN pg_namespace rn ON rn.oid = rc.relnamespace
           WHERE k.confrelid = t.oid AND k.contype = 'f') AS referenced_by,
          (SELECT json_agg(pg_get_indexdef(i.indexrelid))
           FROM pg_index i WHERE i.indrelid = t.oid) AS indexes
        FROM t`, { params: [schema, table] });
      if (!rows.length) throw new ToolError(`No table "${table}" in schema "${schema}". Call list_tables.`);
      return { schema, table, ...rows[0] };
    },

    async query({ sql: text, max_rows: maxRows = DEFAULT_ROWS }) {
      if (typeof text !== 'string' || !text.trim()) throw new ToolError('`sql` is required.');
      const stmts = splitStatements(text);
      if (stmts.length !== 1) throw new ToolError('Send exactly one statement per call.');
      if (!isReadOnly(stmts[0])) {
        throw new ToolError(
          'Rejected: only read-only statements are allowed (SELECT, WITH, EXPLAIN, SHOW, VALUES, TABLE), '
          + 'with no writes, DDL or side-effecting functions. To change data or schema, show the SQL to the user.',
        );
      }
      const cap = Math.min(Math.max(1, Number(maxRows) || DEFAULT_ROWS), MAX_ROWS);
      let result;
      try {
        result = await readOnlyQuery(sql, schema, stmts[0], { maxRows: cap + 1, isRedacted });
      } catch (err) {
        // Data errors quote the value: `invalid input syntax for type integer: "…"`.
        if (String(err.code).startsWith('22')) err.message = err.message.replace(/".*"/s, '"[redacted]"');
        throw err;
      }
      const { rows, columns, masked } = result;
      const truncated = rows.length > cap;
      return {
        row_count: Math.min(rows.length, cap),
        truncated,
        ...(truncated ? { message: `Only the first ${cap} rows. Use count(*) for the total.` } : {}),
        columns: columns.map((c) => c.name),
        rows: shapeRows(rows.slice(0, cap), masked),
      };
    },

    async propose_write({ sql: text, reason }) {
      if (!connectionId) {
        throw new ToolError(
          'Proposals need a saved pglens connection; this server was started with --url. '
          + 'Show the SQL to the user to run themselves.',
        );
      }
      const stmts = splitStatements(text || '');
      if (!stmts.length) throw new ToolError('`sql` is required.');
      if (stmts.some(controlsTransaction)) {
        throw new ToolError(
          'Leave out BEGIN, COMMIT, ROLLBACK, SAVEPOINT and similar: pglens runs the whole proposal in one transaction.',
        );
      }
      if (stmts.length > 1 && stmts.some(needsNoTransaction)) {
        throw new ToolError(
          'CONCURRENTLY, VACUUM and similar statements cannot run inside a transaction. '
          + 'Propose each one on its own, in a separate propose_write call.',
        );
      }
      let p;
      try {
        p = proposals.create({ connectionId, connectionName: label, target, schema, sql: text, reason });
      } catch (err) {
        throw new ToolError(err.message);
      }
      // ponytail: polls the file once a second; a watcher if the delay matters.
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, Math.min(PROPOSAL_POLL_MS, waitMs)));
        const now = proposals.get(p.id);
        if (now && now.status !== 'pending' && now.status !== 'running') return proposalView(now);
      }
      return proposalView(proposals.get(p.id) || p);
    },

    async proposal_status({ id }) {
      const p = proposals.get(id);
      if (!p || p.connectionId !== connectionId) throw new ToolError(`No proposal ${id}.`);
      return proposalView(p);
    },
  };
}

// ---- JSON-RPC over stdio ----------------------------------------------------

// int8/numeric come back as strings already; BigInt can still appear from
// custom type parsers, and JSON.stringify throws on it.
function toJson(value) {
  return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
}

/**
 * Handle one parsed JSON-RPC message. Returns the response object, or null for
 * notifications. Exported for tests.
 */
async function handleMessage(msg, { tools, label }) {
  const { id, method, params = {} } = msg || {};
  const isNotification = id === undefined || id === null;
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id: isNotification ? null : id, error: { code, message } });

  if (!msg || msg.jsonrpc !== '2.0' || typeof method !== 'string') {
    return fail(-32600, 'Invalid request');
  }
  if (isNotification) return null;

  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: params.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'pglens', version: VERSION },
        instructions:
          `Read-only access to the Postgres database "${label}". Call list_tables, then describe_table, `
          + 'then query. To change data or schema, call propose_write: the user approves or rejects it '
          + 'in pglens, and only approved SQL runs.',
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      const fn = Object.hasOwn(tools, params.name) ? tools[params.name] : null;
      if (!fn) return fail(-32602, `Unknown tool: ${params.name}`);
      const started = Date.now();
      const args = params.arguments || {};
      try {
        const result = await fn(args);
        logger.info({ mcp: params.name, sql: args.sql, table: args.table, proposal: result.id, ms: Date.now() - started }, 'mcp call');
        return reply({ content: [{ type: 'text', text: toJson(result) }] });
      } catch (err) {
        logger.warn({ mcp: params.name, sql: args.sql, table: args.table, err: err.message }, 'mcp call failed');
        // Postgres errors go back to the agent so it can fix its SQL.
        const text = err instanceof ToolError ? err.message : `Postgres error: ${err.message}`;
        return reply({ content: [{ type: 'text', text }], isError: true });
      }
    }
    default:
      return fail(-32601, `Method not found: ${method}`);
  }
}

/**
 * Serve MCP on stdin/stdout until stdin closes. stdout carries protocol
 * messages only; anything human goes to stderr.
 */
async function serveStdio({ sql, schema, label, connectionId, target }) {
  const { redact } = await getConfig().catch(() => ({ redact: [] }));
  const tools = createTools({ sql, schema, redact, connectionId, target, label });
  const rl = readline.createInterface({ input: process.stdin });
  const pending = new Set();

  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      process.stdout.write(toJson({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
      return;
    }
    const p = handleMessage(msg, { tools, label })
      .then((res) => { if (res) process.stdout.write(toJson(res) + '\n'); })
      .finally(() => pending.delete(p));
    pending.add(p);
  });

  logger.info({ database: label, schema }, 'mcp server started');
  await new Promise((resolve) => rl.on('close', resolve));
  await Promise.allSettled(pending);
  await sql.end({ timeout: 2 });
}

module.exports = { serveStdio, handleMessage, createTools, shapeRows, readOnlyQuery, proposalView, TOOLS };
