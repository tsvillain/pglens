/**
 * Which result columns of a read-only query carry redacted values.
 *
 * A result column's name says little: `SELECT password_hash AS x` renames it and
 * `SELECT row_to_json(u)` wraps it. So each column is traced to its source:
 *   1. Postgres reports the table and column a plain column came from, also
 *      through aliases, subqueries and CTEs;
 *   2. anything computed (or read through a view) is looked up in the plan:
 *      EXPLAIN VERBOSE prints each output expression over the base tables.
 * Where the plan doesn't spell out the source (UNION, subplans, function scans),
 * the column is redacted if redacted data is read anywhere in the query.
 *
 * ponytail: covers what a query returns, not what it can be made to reveal. A
 * filter on a redacted column still answers yes/no questions about it, and a
 * user-defined function can read anything. The guarantee is a Postgres role
 * without SELECT on those columns.
 */

const IDENT = '"(?:[^"]|"")+"|[A-Za-z_\\u0080-\\uffff][A-Za-z0-9_$\\u0080-\\uffff]*';
// `alias.column` or `alias.*`; not `schema.function(` and not a `::schema.type` cast.
const REF = new RegExp(`(?<!::)(?<![A-Za-z0-9_$"])(${IDENT})\\.(\\*|${IDENT})(?!\\s*\\(|[A-Za-z0-9_$"])`, 'g');
// A name on its own: with one table in the query, the plan leaves out `alias.`.
const BARE = new RegExp(`(?<!::)(?<![A-Za-z0-9_$".])(${IDENT})(?!\\s*[(.]|[A-Za-z0-9_$"])`, 'g');
const SYSTEM_COLUMNS = new Set(['ctid', 'tableoid', 'xmin', 'xmax', 'cmin', 'cmax']);
const MERGES_ROWS = new Set(['Append', 'Merge Append', 'SetOp', 'Recursive Union']);
// Words that can follow a table name before `(` without being its alias.
const NOT_ALIAS = new Set(['where', 'on', 'using', 'join', 'and', 'or', 'in', 'union', 'except', 'intersect', 'tablesample', 'values']);

const unquote = (s) => (s[0] === '"' ? s.slice(1, -1).replace(/""/g, '"') : s);

// Column names and the names a rule can match: the table's own, and for a
// partition or inheritance child its parents' too.
const RELATION_INFO = `
  WITH RECURSIVE up AS (
    SELECT c.oid AS rel, c.oid AS anc FROM pg_catalog.pg_class c WHERE WHICH
    UNION SELECT up.rel, i.inhparent FROM up JOIN pg_catalog.pg_inherits i ON i.inhrelid = up.anc
  )
  SELECT c.oid::text AS oid, c.relkind::text AS kind, n.nspname AS schema, c.relname AS name,
    (SELECT json_agg(p.relname) FROM up JOIN pg_catalog.pg_class p ON p.oid = up.anc WHERE up.rel = c.oid) AS names,
    (SELECT json_object_agg(a.attnum, a.attname) FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE c.oid IN (SELECT rel FROM up)`;

function planNodes(plan, out = []) {
  out.push(plan);
  for (const child of plan.Plans || []) planNodes(child, out);
  return out;
}

const nodeText = (n) => [...(n.Output || []), n['Function Call'], n['Table Function Call']].flat().filter(Boolean);

/** One boolean per result column: true when its values must be masked. */
async function redactedColumns(tx, columns, text, normalized, isRedacted) {
  const hidden = (rel, column) => rel.names.some((n) => isRedacted(n, column));
  const oids = [...new Set(columns.map((c) => c.table).filter(Boolean))];
  const origins = new Map((oids.length
    ? await tx.unsafe(RELATION_INFO.replace('WHICH', 'c.oid = ANY($1::oid[])'), [oids])
    : []).map((r) => [r.oid, r]));

  let unresolved = false;
  const masks = columns.map((c) => {
    if (isRedacted('', c.name)) return true;
    const rel = origins.get(String(c.table));
    const source = rel && rel.columns?.[c.number];
    if (source && hidden(rel, source)) return true;
    if (source && rel.kind !== 'v') return false;
    unresolved = true;
    return null;
  });
  // SHOW and EXPLAIN return no table data and can't be planned.
  if (!unresolved || !/^\s*(select|with|values|table)\b/i.test(text)) return masks.map(Boolean);

  const [row] = await tx.unsafe(`EXPLAIN (VERBOSE, COSTS OFF, FORMAT JSON) ${text}`, [], { simple: false });
  const json = row['QUERY PLAN'];
  const root = (typeof json === 'string' ? JSON.parse(json) : json)[0].Plan;
  const nodes = planNodes(root);

  const scans = nodes.filter((n) => n['Relation Name'] && n.Alias);
  const infos = scans.length
    ? await tx.unsafe(
      RELATION_INFO.replace('WHICH', `(c.relnamespace::regnamespace::text, c.relname) IN (
        SELECT quote_ident(s), r FROM unnest($1::text[], $2::text[]) AS t(s, r))`),
      [scans.map((n) => n.Schema), scans.map((n) => n['Relation Name'])],
    )
    : [];
  const byAlias = new Map();
  for (const n of scans) {
    const info = infos.find((r) => r.schema === n.Schema && r.name === n['Relation Name']);
    if (!info) { byAlias.set(n.Alias, { any: true, renamed: true }); continue; }
    const names = Object.values(info.columns || {});
    // `users u(a, b)` renames columns, and the plan prints the new names.
    const renamed = info.names.some((name) => {
      const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const m = new RegExp(`${esc}\\s+(?:as\\s+)?([^\\s(),.;]+)\\s*\\(`, 'gi');
      return [...normalized.matchAll(m)].some((x) => !NOT_ALIAS.has(x[1].toLowerCase()));
    });
    byAlias.set(n.Alias, {
      columns: new Set(names),
      hidden: new Set(names.filter((c) => hidden(info, c))),
      any: names.some((c) => hidden(info, c)),
      renamed,
    });
  }

  // { direct: reads a redacted column, unclear: the source isn't spelled out }
  const inspect = (expr) => {
    const code = expr.replace(/'(?:[^']|'')*'/g, "''").replace(/\bcount\([^()]*\)/g, '');
    let direct = false;
    let unclear = /\b(?:SubPlan|InitPlan)\b|\$\d/.test(code);
    for (const [, a, c] of code.matchAll(REF)) {
      const rel = byAlias.get(unquote(a));
      const column = unquote(c);
      if (!rel) unclear = true;
      else if (c === '*' || rel.renamed) direct ||= rel.any;
      else if (rel.columns.has(column)) direct ||= rel.hidden.has(column);
      else if (!SYSTEM_COLUMNS.has(column)) direct ||= rel.any;
    }
    for (const rel of byAlias.values()) {
      if (direct || !rel.any) continue;
      if (rel.renamed) direct = BARE.test(code);
      else direct = [...code.matchAll(BARE)].some(([, name]) => rel.hidden.has(unquote(name)));
      BARE.lastIndex = 0;
    }
    return { direct, unclear };
  };
  const readsHidden = nodes.some((n) => nodeText(n).some((t) => inspect(t).direct));
  const merged = nodes.some((n) => MERGES_ROWS.has(n['Node Type']));
  return masks.map((m, i) => {
    if (m !== null) return m;
    const expr = root.Output?.[i];
    if (expr === undefined || merged) return readsHidden;
    const { direct, unclear } = inspect(expr);
    return direct || (unclear && readsHidden);
  });
}

module.exports = { redactedColumns };
