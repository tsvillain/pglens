/**
 * Database Connection Pool Manager
 *
 * Manages PostgreSQL connection pools using the `postgres` library and the
 * OS keychain for secrets. Each connection is stored as a metadata-only
 * record in `~/.pglens/connections.json`; the password lives in the
 * keychain keyed by connection id.
 */

const fs = require('fs');
const crypto = require('crypto');
const postgres = require('postgres');

const logger = require('../log');
const { quoteIdent } = require('./identifier');
const { CONNECTIONS_FILE, ensureLayout } = require('../config/paths');
const {
  parseConnectionUrl,
  buildConnectionUrl,
  maskedConnectionUrl,
  setPassword,
  getPassword,
  deletePassword,
} = require('./secrets');
const { controlsTransaction } = require('./statements');
const { listExternalConnections } = require('../extensions/connectionSource');
const { notify } = require('../extensions/syncAdapter');

// In-memory: id -> { pool, name, meta, sslMode, schema }
//   meta = { protocol, username, host, port, database, params, password? (in mem only) }
const connections = new Map();

// Listeners run *before* a pool is ended (on disconnect, update, or shutdown).
// Used by the transaction-session manager to roll back and release any reserved
// backends so `pool.end()` doesn't hang waiting on a checked-out connection.
// Kept here (rather than connection.js requiring tx.js) so the dependency only
// points one way: tx.js → connection.js.
const closeListeners = [];

function onPoolClosing(fn) {
  closeListeners.push(fn);
}

// `connectionId === null` means "every connection is closing" (full shutdown).
async function notifyClosing(connectionId) {
  for (const fn of closeListeners) {
    try {
      await fn(connectionId);
    } catch (err) {
      logger.warn({ err: err.message }, 'pool-closing listener failed');
    }
  }
  await Promise.all(pendingResets);
}

// postgres.js sends a query with no parameters over the simple protocol, which
// runs every statement in the text. The extended protocol accepts exactly one,
// so a statement hidden from our splitter is refused by Postgres, not executed.
const ONE_STATEMENT = { simple: false };

const RESET_SESSION = `RESET SESSION AUTHORIZATION; RESET ROLE; RESET ALL; CLOSE ALL;
  UNLISTEN *; SELECT pg_catalog.pg_advisory_unlock_all(); DISCARD TEMP`;

// Backends being reset. pool.end() never returns if one is released after it is
// called, so closing a pool waits for these first.
const pendingResets = new Set();

// Inside a transaction now() stays at its start; in an aborted one this fails.
async function inOpenTransaction(reserved) {
  try {
    const [r] = await reserved.unsafe('SELECT pg_catalog.now() <> pg_catalog.statement_timestamp() AS open');
    return r.open;
  } catch (err) {
    return err.code === '25P02';
  }
}

/**
 * Give a backend that ran the user's SQL back to the pool as it came: no open
 * transaction, SET, role, temp table, cursor or advisory lock for the next query
 * to inherit. Never throws. Not DISCARD ALL, which would also drop the prepared
 * statements postgres.js caches.
 */
function resetAndRelease(reserved) {
  const done = resetSession(reserved).finally(() => {
    reserved.release();
    pendingResets.delete(done);
  });
  pendingResets.add(done);
  return done;
}

async function resetSession(reserved) {
  try {
    if (await inOpenTransaction(reserved)) await reserved.unsafe('ROLLBACK');
    await reserved.unsafe(RESET_SESSION);
  } catch (err) {
    logger.warn({ err: err.message }, 'session reset failed');
  }
}

function createPoolWrapper(sqlClient) {
  return {
    query: async (queryText, params) => {
      const result = await sqlClient.unsafe(queryText, params || []);
      return { rows: result, fields: result.columns || [], rowCount: result.count, command: result.command };
    },
    /**
     * Run a list of statements from one SQL script sequentially
     * on a single reserved backend, returning one result per statement. Sharing
     * one backend means session state (temp tables, SET, etc.) carries across
     * statements within the run, mirroring how a psql script behaves. Bound
     * params apply to the first statement only — the route forbids params when
     * there is more than one statement, since positional params can't span them.
     * A statement error aborts the run and propagates (earlier statements in
     * Auto-commit mode have already committed, as in psql).
     */
    runStatements: async (schema, statements, params) => {
      const reserved = await sqlClient.reserve();
      try {
        await reserved.unsafe(`SET search_path TO ${quoteIdent(schema)}`);
        const results = [];
        for (let i = 0; i < statements.length; i++) {
          const started = Date.now();
          const r = await reserved.unsafe(statements[i], i === 0 ? (params || []) : []);
          results.push({
            rows: r,
            fields: r.columns || [],
            rowCount: r.count ?? r.length ?? 0,
            command: r.command || null,
            durationMs: Date.now() - started,
          });
        }
        // A later run may get another backend, so this could never be committed.
        if (statements.some(controlsTransaction) && await inOpenTransaction(reserved)) {
          await reserved.unsafe('ROLLBACK');
          throw new Error('This left a transaction open, so it was rolled back. Add COMMIT, or use Transaction mode.');
        }
        return results;
      } finally {
        resetAndRelease(reserved); // not awaited: the result is ready
      }
    },
    /**
     * Time a single statement with `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` for
     * the timing breakdown. EXPLAIN ANALYZE *executes* the statement,
     * so the whole probe runs inside a transaction we always roll back — for a
     * write (INSERT/UPDATE/DELETE) this means the timing is measured without
     * persisting any change. Returns the raw `EXPLAIN` rows for the caller to
     * parse. (Transaction mode times the statement inside the user's own open
     * transaction instead — see tx.js.)
     */
    explainAnalyze: async (schema, queryText, params) => {
      const reserved = await sqlClient.reserve();
      try {
        await reserved.unsafe(`SET search_path TO ${quoteIdent(schema)}`);
        await reserved.unsafe('BEGIN');
        try {
          const result = await reserved.unsafe(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${queryText}`,
            params || [],
          );
          return { rows: result };
        } finally {
          try { await reserved.unsafe('ROLLBACK'); } catch { /* connection already gone */ }
        }
      } finally {
        resetAndRelease(reserved);
      }
    },
    /**
     * Plan a single statement with `EXPLAIN (FORMAT JSON)` WITHOUT ANALYZE —
     * estimates only, the statement is never executed. This is the safe side of
     * the §6.3 EXPLAIN ⇄ EXPLAIN ANALYZE toggle: it works for writes and for
     * queries too expensive to actually run, since plain EXPLAIN only plans.
     * Returns the raw `EXPLAIN` rows for the caller to parse. No surrounding
     * transaction is needed because nothing is executed.
     */
    explain: async (schema, queryText, params) => {
      const reserved = await sqlClient.reserve();
      try {
        await reserved.unsafe(`SET search_path TO ${quoteIdent(schema)}`);
        const result = await reserved.unsafe(
          `EXPLAIN (FORMAT JSON) ${queryText}`,
          params || [],
          ONE_STATEMENT,
        );
        return { rows: result };
      } finally {
        resetAndRelease(reserved);
      }
    },
    /**
     * Stream a query in server-side cursor batches. `onBatch(rows)` is awaited
     * before the next batch is fetched, so callers writing to an HTTP response
     * can apply backpressure (await `drain`) and the whole result set never has
     * to materialize in memory — this is what keeps large-table exports flat.
     */
    cursor: (queryText, params, batchSize, onBatch) =>
      sqlClient.unsafe(queryText, params || []).cursor(batchSize, onBatch),
    /**
     * Run `handler(tx)` inside a single transaction. porsager's `.begin`
     * COMMITs when the handler resolves and ROLLBACKs (re-throwing) when it
     * rejects, so a multi-statement import is atomic — any failed batch undoes
     * the whole import. The `tx` handed to the handler exposes the same
     * `{ rows, rowCount }` shape as `query()`. A dry run rolls back simply by
     * throwing once the counts are gathered.
     */
    transaction: (handler) =>
      sqlClient.begin(async (sql) => {
        const tx = {
          query: async (queryText, params) => {
            const result = await sql.unsafe(queryText, params || [], ONE_STATEMENT);
            return { rows: result, fields: result.columns || [], rowCount: result.count, command: result.command };
          },
        };
        return handler(tx);
      }),
    end: () => sqlClient.end(),
  };
}

function getSslConfig(sslMode) {
  switch (sslMode?.toLowerCase()) {
    case 'disable':
      return null;
    // `require` is treated as "must be encrypted AND the certificate must
    // verify". This is stricter than libpq (where `require` skips cert
    // checks) but matches user expectations: choosing `require` should not
    // silently accept a MITM cert. Self-signed/dev setups should use
    // `prefer` (best-effort, unverified) or `disable`.
    case 'require':
    case 'verify-ca':
    case 'verify-full':
      return { rejectUnauthorized: true };
    // `prefer` (and the default) opportunistically encrypt without verifying
    // the certificate — keeps self-signed and dev databases working.
    case 'prefer':
    default:
      return { rejectUnauthorized: false };
  }
}

function poolConfig(sslMode) {
  const cfg = { max: 10, idle_timeout: 30, connect_timeout: 10 };
  const ssl = getSslConfig(sslMode);
  if (ssl !== null) cfg.ssl = ssl;
  return cfg;
}

function getSslModeRecommendation(error, currentSslMode) {
  const msg = (error.message || '').toLowerCase();
  const code = error.code;
  if (msg.includes('certificate') || msg.includes('self signed') || msg.includes('unable to verify') ||
      code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'SELF_SIGNED_CERT_IN_CHAIN') {
    if (currentSslMode === 'verify-full' || currentSslMode === 'verify-ca' || currentSslMode === 'prefer') {
      return 'require';
    }
  }
  if (msg.includes('hostname') || code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
    return currentSslMode === 'verify-full' ? 'verify-ca' : 'require';
  }
  if (code === 'ECONNREFUSED' && currentSslMode === 'disable') return 'prefer';
  return null;
}

/**
 * Test + open a postgres pool against the given metadata.
 */
async function openPool(meta, password, sslMode) {
  const url = buildConnectionUrl(meta, password);
  const sql = postgres(url, poolConfig(sslMode));
  await sql`SELECT NOW()`;
  return sql;
}

async function createPool(connectionString, sslMode = 'prefer', customName = null, schema = 'public') {
  const meta = parseConnectionUrl(connectionString);
  if (!meta) {
    throw new Error('Could not parse connection string');
  }
  const password = meta.password;
  delete meta.password;

  try {
    const sql = await openPool(meta, password, sslMode);
    logger.info({ host: meta.host, database: meta.database }, 'connected');

    // Deduplicate against existing connections by (host, port, database, username).
    for (const [existingId, existingConn] of connections.entries()) {
      const m = existingConn.meta;
      if (m.host === meta.host && m.port === meta.port &&
          m.database === meta.database && m.username === meta.username) {
        if (customName && customName !== existingConn.name) existingConn.name = customName;
        sql.end();
        return { id: existingId, name: existingConn.name, reused: true };
      }
    }

    const id = crypto.randomUUID();
    const name = customName || meta.database || 'postgres';
    connections.set(id, { pool: sql, name, meta, sslMode, schema: schema || 'public' });

    await setPassword(id, password);
    saveConnectionsToFile();
    return { id, name };
  } catch (err) {
    logger.error({ err: err.message }, 'connect failed');
    const rec = getSslModeRecommendation(err, sslMode);
    if (rec) err.sslHint = `Try sslmode '${rec}'`;
    throw err;
  }
}

async function updateConnection(id, connectionString, sslMode, name, schema = 'public') {
  const existing = connections.get(id);
  if (!existing) throw new Error('Connection not found');

  const meta = parseConnectionUrl(connectionString);
  if (!meta) throw new Error('Could not parse connection string');
  let password = meta.password;
  delete meta.password;

  // "***" is the masked-password sentinel surfaced by maskedConnectionUrl().
  // When the client submits an unmodified URL/Params edit, swap it for the
  // real keychain entry so the connection re-opens successfully.
  if (password === '***') {
    password = await getPassword(id);
  }

  const sql = await openPool(meta, password, sslMode);
  // Tear down transaction sessions on the old backend before swapping pools.
  await notifyClosing(id);
  await existing.pool.end();

  const finalName = name || meta.database || existing.name;
  connections.set(id, { pool: sql, name: finalName, meta, sslMode, schema: schema || 'public' });
  await setPassword(id, password);
  saveConnectionsToFile();
  logger.info({ id, host: meta.host, database: meta.database }, 'connection updated');
  return { id, name: finalName };
}

function checkConnection(connectionId) {
  const conn = connections.get(connectionId);
  if (!conn) return Promise.resolve(false);
  return conn.pool`SELECT 1`.then(() => true).catch(() => false);
}

function getPool(connectionId) {
  const conn = connections.get(connectionId);
  return conn ? createPoolWrapper(conn.pool) : null;
}

/**
 * Check out a single dedicated backend from the connection's pool for the life
 * of a transaction. Unlike the pooled `query()`, every statement
 * on the returned handle runs on the *same* Postgres backend, so BEGIN, the
 * user's statements, and COMMIT/ROLLBACK all share one transaction. The caller
 * MUST `release()` it (commit, rollback, idle timeout, or pool close) — a held
 * backend is unavailable to the rest of the pool until released.
 */
async function reserveConnection(connectionId) {
  const conn = connections.get(connectionId);
  if (!conn) return null;
  return wrapReserved(await conn.pool.reserve());
}

function wrapReserved(reserved) {
  return {
    query: async (queryText, params) => {
      const result = await reserved.unsafe(queryText, params || [], ONE_STATEMENT);
      return { rows: result, fields: result.columns || [], rowCount: result.count, command: result.command };
    },
    release: () => resetAndRelease(reserved),
  };
}

/**
 * Run `fn({ transaction, reserve })` on a connection of its own, closed
 * afterwards. Agent SQL can change session state (SET, SET ROLE, temp tables,
 * advisory locks) that outlives its transaction; on a pooled backend the next
 * query would inherit it.
 */
async function withOwnConnection(connectionId, fn) {
  const sql = postgres({ ...connections.get(connectionId).pool.options, max: 1 });
  try {
    return await fn({
      transaction: createPoolWrapper(sql).transaction,
      reserve: async () => wrapReserved(await sql.reserve()),
    });
  } finally {
    await sql.end({ timeout: 5 }).catch(() => { /* already gone */ });
  }
}

/**
 * The database a postgres.js client really talks to, as `db on host:port`.
 * Editing a connection keeps its id, so the id alone doesn't say where SQL runs.
 */
function describeTarget(sql) {
  const { host, port, database } = sql.options;
  return `${database} on ${[].concat(host).map((h, i) => `${h}:${[].concat(port)[i]}`).join(',')}`;
}

function getTarget(connectionId) {
  const conn = connections.get(connectionId);
  return conn ? describeTarget(conn.pool) : null;
}

async function getConnections() {
  const result = [];
  for (const [id, conn] of connections.entries()) {
    result.push({
      id,
      name: conn.name,
      host: conn.meta.host,
      port: conn.meta.port,
      database: conn.meta.database,
      username: conn.meta.username,
      // Masked URL — never expose the raw password.
      connectionString: maskedConnectionUrl({ ...conn.meta, password: true }),
      sslMode: conn.sslMode,
      schema: conn.schema || 'public',
    });
  }
  // Connections from a registered external source (extensions/connectionSource.js).
  // Empty by default — behavior is unchanged unless something registers one.
  result.push(...(await listExternalConnections()));
  return result;
}

async function closePool(connectionId) {
  if (connectionId) {
    const conn = connections.get(connectionId);
    if (conn) {
      // Roll back + release any reserved backends first, or pool.end() blocks.
      await notifyClosing(connectionId);
      await conn.pool.end();
      connections.delete(connectionId);
      await deletePassword(connectionId);
      saveConnectionsToFile();
    }
  } else {
    await notifyClosing(null);
    await Promise.all([...connections.values()].map(c => c.pool.end()));
    connections.clear();
  }
}

function saveConnectionsToFile() {
  try {
    ensureLayout();
    const data = [];
    for (const [id, conn] of connections.entries()) {
      data.push({
        id,
        name: conn.name,
        meta: conn.meta,
        sslMode: conn.sslMode,
        schema: conn.schema || 'public',
      });
    }
    fs.writeFileSync(CONNECTIONS_FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
    notify('connection', data);
  } catch (err) {
    logger.error({ err: err.message }, 'failed to save connections file');
  }
}

function loadConnectionsFromFile() {
  try {
    if (!fs.existsSync(CONNECTIONS_FILE)) return [];
    const data = JSON.parse(fs.readFileSync(CONNECTIONS_FILE, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch (err) {
    logger.error({ err: err.message }, 'failed to load connections file');
    return [];
  }
}

/**
 * Migrate legacy records that stored `connectionString` (with the password
 * embedded) into the keychain-backed shape. Idempotent: only writes to the
 * keychain when password material is found.
 */
async function migrateLegacyRecord(rec) {
  if (rec.meta) return rec;
  if (typeof rec.connectionString !== 'string') return null;
  const meta = parseConnectionUrl(rec.connectionString);
  if (!meta) return null;
  const password = meta.password;
  delete meta.password;
  if (password) {
    try {
      await setPassword(rec.id, password);
      logger.info({ id: rec.id }, 'migrated password to keychain');
    } catch (err) {
      logger.warn({ id: rec.id, err: err.message }, 'keychain write failed during migration');
    }
  }
  return { id: rec.id, name: rec.name, meta, sslMode: rec.sslMode, schema: rec.schema || 'public' };
}

async function restoreConnections() {
  const saved = loadConnectionsFromFile();
  if (saved.length === 0) return;

  logger.info({ count: saved.length }, 'restoring connections');
  const migrated = [];
  let needsResave = false;

  for (const rec of saved) {
    if (!rec.meta && rec.connectionString) {
      needsResave = true;
      const m = await migrateLegacyRecord(rec);
      if (m) migrated.push(m);
    } else if (rec.meta) {
      migrated.push(rec);
    }
  }

  for (const rec of migrated) {
    try {
      const password = await getPassword(rec.id);
      const sql = await openPool(rec.meta, password, rec.sslMode);
      connections.set(rec.id, {
        pool: sql,
        name: rec.name,
        meta: rec.meta,
        sslMode: rec.sslMode,
        schema: rec.schema || 'public',
      });
      logger.info({ id: rec.id, name: rec.name }, 'restored connection');
    } catch (err) {
      logger.error({ id: rec.id, name: rec.name, err: err.message }, 'restore failed');
    }
  }

  if (needsResave) saveConnectionsToFile();
}

function updateConnectionSchema(connectionId, schema) {
  const conn = connections.get(connectionId);
  if (!conn) throw new Error('Connection not found');
  conn.schema = schema;
  saveConnectionsToFile();
}

function getConnectionSchema(connectionId) {
  const conn = connections.get(connectionId);
  return conn ? (conn.schema || null) : null;
}

function getConnectionString(connectionId) {
  // Returns the *masked* URL. Callers needing the real URL should call the
  // pool directly; passwords no longer leave this module.
  const conn = connections.get(connectionId);
  return conn ? maskedConnectionUrl({ ...conn.meta, password: true }) : null;
}

/**
 * Open a standalone postgres.js client for one connection, outside the
 * server's registry: `pglens mcp` runs as its own process, one per agent.
 * Picks by `url`, else a saved connection by id or name, else the only saved
 * one. Throws a message fit for the terminal when the choice is ambiguous.
 */
async function openStandalone({ url, connection, schema } = {}) {
  if (url) {
    const meta = parseConnectionUrl(url);
    if (!meta) throw new Error('Could not parse connection string');
    const password = meta.password;
    delete meta.password;
    // ponytail: no sslmode in the URL means plain TCP for a local database
    // (docker, Supabase CLI) and best-effort TLS elsewhere, like libpq's prefer.
    const local = ['localhost', '127.0.0.1', '::1'].includes(meta.host);
    const sslMode = meta.params?.sslmode || (local ? 'disable' : 'prefer');
    const sql = await openPool(meta, password, sslMode);
    return { sql, label: meta.database || 'postgres', schema: schema || 'public' };
  }
  const saved = loadConnectionsFromFile().filter((r) => r.meta);
  if (!saved.length) {
    throw new Error('No saved connections. Add one in the pglens UI, or pass --url.');
  }
  let rec;
  if (connection) {
    const want = String(connection).toLowerCase();
    const hits = saved.filter((r) => r.id === connection || String(r.name).toLowerCase() === want);
    if (hits.length > 1) throw new Error(`More than one connection is named "${connection}". Pass its id.`);
    rec = hits[0];
  } else if (saved.length === 1) {
    rec = saved[0];
  }
  if (!rec) {
    const names = saved.map((r) => `  ${r.name}  (${r.id})`).join('\n');
    throw new Error(`${connection ? `No connection "${connection}"` : 'Pick a connection with --connection'}. Saved:\n${names}`);
  }
  const sql = await openPool(rec.meta, await getPassword(rec.id), rec.sslMode);
  return { sql, label: rec.name, schema: schema || rec.schema || 'public', connectionId: rec.id, target: describeTarget(sql) };
}

module.exports = {
  openStandalone,
  createPool,
  getPool,
  getTarget,
  reserveConnection,
  withOwnConnection,
  onPoolClosing,
  closePool,
  checkConnection,
  getConnections,
  getConnectionSchema,
  updateConnectionSchema,
  updateConnection,
  restoreConnections,
  getConnectionString,
  // For the AI eval harness (test/eval/run.js): a pool over a bare postgres.js
  // client, without going through the connections registry or keychain.
  createPoolWrapper,
};
