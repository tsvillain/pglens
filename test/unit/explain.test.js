/**
 * Unit tests for EXPLAIN ANALYZE timing extraction (roadmap §5.4).
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { extractExplainTiming } = require('../../src/db/explain');

// A FORMAT JSON plan row as porsager returns it (json column already parsed).
const planRow = (over = {}) => [{
  'QUERY PLAN': [{
    Plan: { 'Node Type': 'Seq Scan', 'Relation Name': 't' },
    'Planning Time': 0.42,
    'Execution Time': 3.14,
    ...over,
  }],
}];

test('extracts planning and execution time from a parsed plan', () => {
  const t = extractExplainTiming(planRow());
  assert.equal(t.planningMs, 0.42);
  assert.equal(t.executionMs, 3.14);
  assert.equal(t.plan.Plan['Node Type'], 'Seq Scan');
});

test('parses a plan delivered as a JSON string', () => {
  const rows = [{ 'QUERY PLAN': JSON.stringify(planRow()[0]['QUERY PLAN']) }];
  const t = extractExplainTiming(rows);
  assert.equal(t.planningMs, 0.42);
  assert.equal(t.executionMs, 3.14);
});

test('missing timing fields degrade to null', () => {
  const rows = [{ 'QUERY PLAN': [{ Plan: {} }] }];
  const t = extractExplainTiming(rows);
  assert.equal(t.planningMs, null);
  assert.equal(t.executionMs, null);
  assert.deepEqual(t.plan, { Plan: {} });
});

test('empty or malformed input is safe', () => {
  for (const bad of [null, undefined, [], [{}], [{ 'QUERY PLAN': 'not json' }]]) {
    assert.deepEqual(extractExplainTiming(bad), {
      planningMs: null,
      executionMs: null,
      plan: null,
    });
  }
});

test('estimateWriteRows reads the rows a write consumes from its ModifyTable node', () => {
  const { estimateWriteRows } = require('../../src/db/explain');
  const plan = (root) => [{ 'QUERY PLAN': [{ Plan: root }] }];
  const update = {
    'Node Type': 'ModifyTable', Operation: 'Update', 'Relation Name': 'orders', 'Plan Rows': 0,
    Plans: [{ 'Node Type': 'Seq Scan', 'Plan Rows': 42 }],
  };
  assert.deepEqual(estimateWriteRows(plan(update)), { command: 'UPDATE', table: 'orders', rows: 42 });
  // A write inside WITH sits below the top node.
  assert.deepEqual(
    estimateWriteRows(plan({ 'Node Type': 'CTE Scan', 'Plan Rows': 1, Plans: [update] })),
    { command: 'UPDATE', table: 'orders', rows: 42 },
  );
  assert.equal(estimateWriteRows(plan({ 'Node Type': 'Seq Scan', 'Plan Rows': 5 })), null);
  assert.equal(estimateWriteRows([]), null);
});
