/**
 * Unit tests for the SQL script splitter (roadmap §5.4 multi-statement results).
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { splitStatements } = require('../../src/db/statements');

test('splits simple semicolon-separated statements', () => {
  assert.deepEqual(splitStatements('SELECT 1; SELECT 2'), ['SELECT 1', 'SELECT 2']);
});

test('single statement with no terminator', () => {
  assert.deepEqual(splitStatements('SELECT 1'), ['SELECT 1']);
});

test('trims whitespace and drops the trailing semicolon', () => {
  assert.deepEqual(splitStatements('  SELECT 1 ;  '), ['SELECT 1']);
});

test('drops empty statements from doubled/trailing semicolons', () => {
  assert.deepEqual(splitStatements('SELECT 1;;SELECT 2;'), ['SELECT 1', 'SELECT 2']);
});

test('empty or whitespace-only input yields no statements', () => {
  assert.deepEqual(splitStatements(''), []);
  assert.deepEqual(splitStatements('   \n  '), []);
  assert.deepEqual(splitStatements(';;;'), []);
});

test('drops comment-only statements', () => {
  assert.deepEqual(splitStatements('-- just a note'), []);
  assert.deepEqual(splitStatements('/* block */; SELECT 1'), ['SELECT 1']);
});

test('keeps a leading comment attached to its statement', () => {
  assert.deepEqual(
    splitStatements('-- get one\nSELECT 1;'),
    ['-- get one\nSELECT 1'],
  );
});

test('ignores semicolons inside single-quoted strings', () => {
  assert.deepEqual(
    splitStatements("SELECT 'a;b'; SELECT 2"),
    ["SELECT 'a;b'", 'SELECT 2'],
  );
});

test('handles doubled single quotes inside a string', () => {
  assert.deepEqual(
    splitStatements("SELECT 'it''s; fine'; SELECT 2"),
    ["SELECT 'it''s; fine'", 'SELECT 2'],
  );
});

test('handles backslash escapes inside an E-string', () => {
  assert.deepEqual(
    splitStatements("SELECT E'a\\';b'; SELECT 2"),
    ["SELECT E'a\\';b'", 'SELECT 2'],
  );
});

test('ignores semicolons inside quoted identifiers', () => {
  assert.deepEqual(
    splitStatements('SELECT 1 AS "a;b"; SELECT 2'),
    ['SELECT 1 AS "a;b"', 'SELECT 2'],
  );
});

test('ignores semicolons inside line comments', () => {
  assert.deepEqual(
    splitStatements('SELECT 1; -- a; b\nSELECT 2'),
    ['SELECT 1', '-- a; b\nSELECT 2'],
  );
});

test('ignores semicolons inside block comments', () => {
  assert.deepEqual(
    splitStatements('SELECT 1 /* a; b */; SELECT 2'),
    ['SELECT 1 /* a; b */', 'SELECT 2'],
  );
});

test('handles nested block comments', () => {
  assert.deepEqual(
    splitStatements('SELECT 1 /* a /* b; c */ d */; SELECT 2'),
    ['SELECT 1 /* a /* b; c */ d */', 'SELECT 2'],
  );
});

test('keeps a dollar-quoted function body intact', () => {
  const sql =
    "CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql; SELECT f()";
  assert.deepEqual(splitStatements(sql), [
    "CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql",
    'SELECT f()',
  ]);
});

test('keeps a tagged dollar-quoted body intact', () => {
  const sql = "SELECT $tag$ a;b $tag$; SELECT 2";
  assert.deepEqual(splitStatements(sql), ['SELECT $tag$ a;b $tag$', 'SELECT 2']);
});

test('does not treat positional parameters as dollar-quotes', () => {
  assert.deepEqual(
    splitStatements('SELECT $1; SELECT $2'),
    ['SELECT $1', 'SELECT $2'],
  );
});

test('needsNoTransaction flags statements Postgres refuses in a transaction', () => {
  const { needsNoTransaction } = require('../../src/db/statements');
  for (const s of [
    'CREATE INDEX CONCURRENTLY i ON t (a)',
    'create unique index concurrently i on t (a)',
    '-- add index\nDROP INDEX CONCURRENTLY i',
    '/* x */ REINDEX INDEX CONCURRENTLY i',
    'VACUUM ANALYZE t',
    'ALTER TABLE p DETACH PARTITION c CONCURRENTLY',
  ]) assert.equal(needsNoTransaction(s), true, s);
  for (const s of [
    'CREATE INDEX i ON t (a)',
    'DROP INDEX i',
    'REFRESH MATERIALIZED VIEW CONCURRENTLY mv',
    "INSERT INTO notes (body) VALUES ('VACUUM later')",
  ]) assert.equal(needsNoTransaction(s), false, s);
});

test('controlsTransaction flags statements that open or end a transaction', () => {
  const { controlsTransaction } = require('../../src/db/statements');
  for (const s of [
    'COMMIT', 'commit work', 'END', 'BEGIN', 'START TRANSACTION', 'ROLLBACK', 'ABORT',
    "PREPARE TRANSACTION 'x'", 'SAVEPOINT s', 'RELEASE SAVEPOINT s', '-- note\nCOMMIT', '/* x */ END',
  ]) assert.equal(controlsTransaction(s), true, s);
  for (const s of [
    'DELETE FROM t',
    "INSERT INTO notes (body) VALUES ('COMMIT')",
    'UPDATE ending SET x = 1',
    'CALL begin_import()',
  ]) assert.equal(controlsTransaction(s), false, s);
});

test('a carriage return ends a line comment, as in Postgres', () => {
  const { controlsTransaction } = require('../../src/db/statements');
  assert.deepEqual(splitStatements('SELECT 1 -- x\r; COMMIT'), ['SELECT 1 -- x', 'COMMIT']);
  assert.deepEqual(splitStatements('-- x\rCOMMIT'), ['-- x\rCOMMIT']); // not comment-only
  assert.equal(controlsTransaction('-- x\rCOMMIT'), true);
});

test('a dollar sign inside an identifier does not open a dollar-quote', () => {
  assert.deepEqual(splitStatements('SELECT 1 AS a$b$; COMMIT'), ['SELECT 1 AS a$b$', 'COMMIT']);
  assert.deepEqual(splitStatements('SELECT 1 AS é$b$; COMMIT'), ['SELECT 1 AS é$b$', 'COMMIT']);
  assert.deepEqual(splitStatements('SELECT $é$a;b$é$'), ['SELECT $é$a;b$é$']);
});

test('normalizeForMatch blanks comments and unquotes names, not strings', () => {
  const { normalizeForMatch } = require('../../src/db/statements');
  assert.equal(normalizeForMatch('SELECT "a""b"/* x */(1) -- y'), 'SELECT a"b (1)  ');
  assert.equal(normalizeForMatch(`SELECT '--"x"', $$/* z */$$`), `SELECT '--"x"', $$/* z */$$`);
});
