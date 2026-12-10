/**
 * EXPLAIN ANALYZE timing extraction for the query result timing breakdown:
 * parse, plan, execute.
 *
 * `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) <sql>` returns a single row whose
 * `QUERY PLAN` column is a JSON document carrying `Planning Time` and
 * `Execution Time` (milliseconds) alongside the plan tree. Postgres does not
 * separately report a "parse" time, so we surface the two it does give plus the
 * raw plan for the (future §6.3) visualizer; the client shows total wall-clock
 * as the third figure.
 */

/**
 * Pull `{ planningMs, executionMs, plan }` out of the rows returned by an
 * `EXPLAIN (... FORMAT JSON)` run. Tolerates the value arriving either as a
 * parsed object (porsager parses json columns) or as a JSON string, and missing
 * fields degrade to null rather than throwing.
 */
function extractExplainTiming(planRows) {
  let raw = planRows && planRows[0] ? planRows[0]['QUERY PLAN'] : null;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { raw = null; }
  }
  const root = Array.isArray(raw) ? raw[0] : raw;
  if (!root || typeof root !== 'object') {
    return { planningMs: null, executionMs: null, plan: null };
  }
  return {
    planningMs: typeof root['Planning Time'] === 'number' ? root['Planning Time'] : null,
    executionMs: typeof root['Execution Time'] === 'number' ? root['Execution Time'] : null,
    plan: root,
  };
}

/**
 * Planner estimate of the rows a write touches, from `EXPLAIN (FORMAT JSON)`
 * of an INSERT/UPDATE/DELETE/MERGE (also inside a WITH). The ModifyTable
 * node itself reports 0 rows unless there is RETURNING; the rows it consumes
 * come from its first child. Returns null when the plan has no write.
 */
function estimateWriteRows(planRows) {
  const { plan } = extractExplainTiming(planRows);
  const stack = plan?.Plan ? [plan.Plan] : [];
  while (stack.length) {
    const node = stack.shift();
    if (node['Node Type'] === 'ModifyTable') {
      const input = node.Plans?.[0]?.['Plan Rows'];
      return {
        command: String(node.Operation || 'write').toUpperCase(),
        table: node['Relation Name'] || null,
        rows: typeof input === 'number' ? input : null,
      };
    }
    stack.push(...(node.Plans || []));
  }
  return null;
}

module.exports = { extractExplainTiming, estimateWriteRows };
