const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const connectionPath = require.resolve('../../src/db/connection');
const pathsModulePath = require.resolve('../../src/config/paths');
const secretsModulePath = require.resolve('../../src/db/secrets');
const postgresModulePath = require.resolve('postgres');
const extSourcePath = require.resolve('../../src/extensions/connectionSource');
const syncAdapterPath = require.resolve('../../src/extensions/syncAdapter');
const loggerPath = require.resolve('../../src/log');

function loadConnectionWithMocks({ connectionsFile, failHosts = new Set() }) {
  const passwords = new Map();

  // Ensure a clean module instance per test
  delete require.cache[connectionPath];

  require.cache[extSourcePath] = {
    id: extSourcePath,
    filename: extSourcePath,
    loaded: true,
    exports: {
      listExternalConnections: async () => [],
    },
  };

  require.cache[syncAdapterPath] = {
    id: syncAdapterPath,
    filename: syncAdapterPath,
    loaded: true,
    exports: {
      notify: () => {},
    },
  };

  require.cache[loggerPath] = {
    id: loggerPath,
    filename: loggerPath,
    loaded: true,
    exports: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
  };

  require.cache[pathsModulePath] = {
    id: pathsModulePath,
    filename: pathsModulePath,
    loaded: true,
    exports: {
      CONNECTIONS_FILE: connectionsFile,
      ensureLayout: () => fs.mkdirSync(path.dirname(connectionsFile), { recursive: true }),
    },
  };

  require.cache[secretsModulePath] = {
    id: secretsModulePath,
    filename: secretsModulePath,
    loaded: true,
    exports: {
      parseConnectionUrl: (raw) => {
        const u = new URL(raw);
        return {
          protocol: u.protocol.replace(':', ''),
          username: decodeURIComponent(u.username),
          password: decodeURIComponent(u.password),
          host: u.hostname,
          port: u.port || '5432',
          database: u.pathname.replace(/^\//, ''),
          params: Object.fromEntries(u.searchParams.entries()),
        };
      },
      buildConnectionUrl: (meta, password) => {
        const auth = `${encodeURIComponent(meta.username)}:${encodeURIComponent(password ?? '')}`;
        return `${meta.protocol}://${auth}@${meta.host}:${meta.port}/${meta.database}`;
      },
      maskedConnectionUrl: (meta) =>
        `${meta.protocol}://${meta.username}:***@${meta.host}:${meta.port}/${meta.database}`,
      setPassword: async (id, pw) => { passwords.set(id, pw); },
      getPassword: async (id) => passwords.get(id) ?? '',
      deletePassword: async (id) => { passwords.delete(id); },
    },
  };

  require.cache[postgresModulePath] = {
    id: postgresModulePath,
    filename: postgresModulePath,
    loaded: true,
    exports: (url) => {
      const parsed = new URL(url);
      if (failHosts.has(parsed.hostname)) {
        const tagged = async () => {
          throw new Error('The access token has expired.');
        };
        tagged.unsafe = async () => {
          throw new Error('The access token has expired.');
        };
        tagged.end = async () => {};
        return tagged;
      }

      const tagged = async () => [{ now: new Date().toISOString() }];
      tagged.unsafe = async () => [];
      tagged.reserve = async () => ({
        unsafe: async () => [],
        release: () => {},
      });
      tagged.begin = async (fn) => fn({ unsafe: async () => [] });
      tagged.end = async () => {};
      return tagged;
    },
  };

  const connMod = require('../../src/db/connection');
  return { connMod, passwords };
}

test('failed restore stays in map, persists across file saves, and revives on re-add', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pglens-conn-test-'));
  const connectionsFile = path.join(tmpDir, 'connections.json');
  const failHosts = new Set(['expired.db.example.com']);

  t.after(async () => {
    if (connMod) {
      await connMod.closePool();
    }
    delete require.cache[connectionPath];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const savedId = '11111111-1111-4111-8111-111111111111';
  fs.writeFileSync(
    connectionsFile,
    JSON.stringify([
      {
        id: savedId,
        name: 'azure-pg',
        meta: {
          protocol: 'postgresql',
          username: 'pgadmin',
          host: 'expired.db.example.com',
          port: '5432',
          database: 'appdb',
          params: {},
        },
        sslMode: 'require',
        schema: 'public',
      },
    ]),
    'utf8',
  );

  const { connMod, passwords } = loadConnectionWithMocks({ connectionsFile, failHosts });
  passwords.set(savedId, 'expired-token');

  // 1. Failed restore stays in connections as disconnected with pool === null
  await connMod.restoreConnections();
  let list = await connMod.getConnections();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, savedId);
  assert.equal(list[0].status, 'disconnected');
  assert.ok(list[0].lastError);
  assert.equal(connMod.getPool(savedId), null);

  // 2. Saving connections file (e.g., updating schema) keeps the failed entry
  connMod.updateConnectionSchema(savedId, 'analytics');
  const persisted = JSON.parse(fs.readFileSync(connectionsFile, 'utf8'));
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].id, savedId);
  assert.equal(persisted[0].schema, 'analytics');

  // 3. Re-adding the same database revives the existing entry instead of leaving it dead
  failHosts.delete('expired.db.example.com');
  const created = await connMod.createPool(
    'postgresql://pgadmin:fresh-token@expired.db.example.com:5432/appdb',
    'require',
    'azure-pg',
    'analytics',
  );
  assert.equal(created.id, savedId);
  assert.equal(created.reused, true);
  assert.equal(passwords.get(savedId), 'fresh-token');

  list = await connMod.getConnections();
  assert.equal(list.length, 1);
  assert.equal(list[0].status, 'connected');
  assert.equal(list[0].lastError, null);
  assert.notEqual(connMod.getPool(savedId), null);

  await connMod.closePool();
});