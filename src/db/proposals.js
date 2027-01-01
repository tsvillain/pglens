/**
 * Write proposals from coding agents, waiting for a person to approve them.
 *
 * `pglens mcp` runs in the agent's process, not the server's, so the queue is
 * the filesystem: one JSON file per proposal in `~/.pglens/proposals/`. The
 * agent creates a file (status `pending`); the server moves it to `running`
 * on approve, then `applied` or `failed`, or to `rejected`. One writer per
 * step, so no cross-process locking. Writes are atomic (tmp + rename).
 *
 * ponytail: no pruning. A file is ~1 KB; add a cap when someone has thousands.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const { PGLENS_DIR, ensureDir } = require('../config/paths');

const MAX_SQL = 100_000;
const MAX_REASON = 2000;
const dir = () => path.join(PGLENS_DIR, 'proposals');
const file = (id) => path.join(dir(), `${id}.json`);
const UUID = /^[0-9a-f-]{36}$/;

function write(p) {
  ensureDir(dir());
  const tmp = `${file(p.id)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(p, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file(p.id));
  return p;
}

function get(id) {
  if (!UUID.test(String(id))) return null;
  try {
    return JSON.parse(fs.readFileSync(file(id), 'utf8'));
  } catch {
    return null;
  }
}

function create({ connectionId, connectionName, target, schema = 'public', sql, reason }) {
  if (typeof sql !== 'string' || !sql.trim()) throw new Error('`sql` is required.');
  if (sql.length > MAX_SQL) throw new Error(`SQL is longer than ${MAX_SQL} characters.`);
  if (typeof reason !== 'string' || !reason.trim()) throw new Error('`reason` is required: say why this change is needed.');
  return write({
    id: crypto.randomUUID(),
    connectionId,
    connectionName,
    target, // the database it was written for; approval checks it still matches
    schema,
    sql: sql.trim(),
    reason: reason.trim().slice(0, MAX_REASON),
    status: 'pending',
    createdAt: new Date().toISOString(),
  });
}

function list() {
  let names = [];
  try {
    names = fs.readdirSync(dir()).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  return names
    .map((n) => get(n.slice(0, -5)))
    .filter(Boolean)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Move a proposal out of `from` status. Synchronous read-check-write, so two
 * approve clicks in one server can't both win.
 */
function transition(id, from, patch) {
  const p = get(id);
  if (!p) return { error: 'not_found' };
  if (p.status !== from) return { error: 'conflict', proposal: p };
  return { proposal: write({ ...p, ...patch }) };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * Close proposals left `running` by a server that died mid-run. Call at startup,
 * before this process runs any: a `runner` equal to our own pid is then an
 * earlier process (always so in a container, where the server is pid 1).
 * Another live pglens server's runs are left alone. The outcome is unknown, so
 * these are not marked as rolled back.
 * ponytail: a pid reused since by another program, with no reboot, still looks
 * alive; store the process start time if that ever happens.
 */
function recoverInterrupted() {
  const bootedAt = Date.now() - os.uptime() * 1000;
  const recovered = [];
  for (const p of list()) {
    if (p.status !== 'running') continue;
    const running = p.runner && p.runner !== process.pid
      && Date.parse(p.decidedAt) > bootedAt && isAlive(p.runner);
    if (running) continue;
    transition(p.id, 'running', {
      status: 'failed',
      error: 'pglens stopped while this was running',
      rolledBack: false,
      finishedAt: new Date().toISOString(),
    });
    recovered.push(p.id);
  }
  return recovered;
}

module.exports = { create, get, list, transition, recoverInterrupted, MAX_SQL };
