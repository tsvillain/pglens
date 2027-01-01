/**
 * Unit test: proposals left `running` by a dead server are closed at startup,
 * and a live server's are not.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'pglens-proposals-'));
const proposals = require('../../src/db/proposals');

function running(patch) {
  const p = proposals.create({ connectionId: 'c', connectionName: 'c', target: 't', sql: 'SELECT 1', reason: 'r' });
  proposals.transition(p.id, 'pending', { status: 'running', decidedAt: new Date().toISOString(), ...patch });
  return p.id;
}

test('recoverInterrupted closes only runs whose server is gone', () => {
  const dead = running({ runner: spawnSync(process.execPath, ['-e', '']).pid });
  const samePid = running({ runner: process.pid }); // earlier process, e.g. pid 1 in a container
  const unknown = running({}); // written before the runner was recorded
  const beforeBoot = running({ runner: process.ppid, decidedAt: '2000-01-01T00:00:00.000Z' });
  const live = running({ runner: process.ppid });
  const pending = proposals.create({ connectionId: 'c', sql: 'SELECT 1', reason: 'r' }).id;

  assert.deepEqual(proposals.recoverInterrupted().sort(), [dead, samePid, unknown, beforeBoot].sort());
  for (const id of [dead, samePid, unknown, beforeBoot]) {
    assert.equal(proposals.get(id).status, 'failed');
    assert.equal(proposals.get(id).rolledBack, false);
  }
  assert.equal(proposals.get(live).status, 'running');
  assert.equal(proposals.get(pending).status, 'pending');
});
