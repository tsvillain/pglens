/**
 * SQL script splitting for Advanced-mode multi-statement results.
 *
 * Postgres' extended query protocol — the one that carries bound parameters —
 * runs exactly one statement per round-trip. To return "multiple result tabs
 * from multi-statement queries" we split a script into its individual
 * statements here and execute each separately, yielding one result per tab.
 *
 * This is a lexical splitter, not a full parser. It walks the text tracking the
 * constructs in which a `;` is NOT a statement separator:
 *   - single-quoted strings    '...'         ('' escapes a quote)
 *   - escape strings           E'...\n'      (backslash escapes)
 *   - quoted identifiers       "..."         ("" escapes a quote)
 *   - dollar-quoted bodies     $tag$...$tag$ (function bodies, etc.)
 *   - line comments            -- ... \n  (or \r, as in Postgres)
 *   - block comments           /* ... *​/    (nest in Postgres)
 * Everything else is statement text; a bare `;` ends a statement.
 *
 * Statements are returned trimmed, with the trailing `;` removed. Blank and
 * comment-only statements are dropped, so `SELECT 1;;`, a trailing `;`, and a
 * `-- note` line never produce empty results.
 */

/**
 * If `sql[i]` opens a dollar-quote (`$$` or `$tag$`), return the full tag
 * (e.g. `$$` or `$body$`); otherwise null. A tag follows identifier rules, so
 * `$1` (a positional parameter) is not a dollar-quote.
 */
function matchDollarTag(sql, i) {
  if (sql[i] !== '$') return null;
  if (sql[i + 1] === '$') return '$$';
  if (!/[A-Za-z_\u0080-\uffff]/.test(sql[i + 1] || '')) return null;
  let j = i + 2;
  while (j < sql.length && /[A-Za-z0-9_\u0080-\uffff]/.test(sql[j])) j++;
  return sql[j] === '$' ? sql.slice(i, j + 1) : null;
}

// Postgres identifiers: any non-ASCII character counts as a letter, and `$` is
// allowed after the first one, so `a$b$` is a name and not a dollar-quote.
const IDENT = /[A-Za-z_\u0080-\uffff][A-Za-z0-9_$\u0080-\uffff]*/y;

/** Index of the newline or carriage return ending the line comment at `i`. */
function lineCommentEnd(sql, i) {
  while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') i++;
  return i;
}

/** True when `stmt` contains only whitespace and comments (no real tokens). */
function isCommentOnly(stmt) {
  let i = 0;
  const n = stmt.length;
  while (i < n) {
    const ch = stmt[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '-' && stmt[i + 1] === '-') {
      i = lineCommentEnd(stmt, i);
      continue;
    }
    if (ch === '/' && stmt[i + 1] === '*') {
      const end = stmt.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    return false;
  }
  return true;
}

function pushStatement(out, raw) {
  const trimmed = raw.trim();
  if (trimmed && !isCommentOnly(trimmed)) out.push(trimmed);
}

/**
 * Split a SQL script into individual statements. Returns `[]` when the script
 * is empty or only whitespace/comments.
 */
function splitStatements(sql) {
  const out = [];
  let buf = '';
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];

    // -- line comment
    if (ch === '-' && next === '-') {
      const stop = lineCommentEnd(sql, i);
      buf += sql.slice(i, stop);
      i = stop;
      continue;
    }

    // /* block comment */ (nestable in Postgres)
    if (ch === '/' && next === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql[j] === '/' && sql[j + 1] === '*') { depth++; j += 2; }
        else if (sql[j] === '*' && sql[j + 1] === '/') { depth--; j += 2; }
        else j++;
      }
      buf += sql.slice(i, j);
      i = j;
      continue;
    }

    // identifier or keyword, taken whole so a `$` inside it opens nothing
    IDENT.lastIndex = i;
    const ident = IDENT.exec(sql);
    if (ident) {
      buf += ident[0];
      i += ident[0].length;
      continue;
    }

    // $tag$ dollar-quoted body $tag$
    const tag = matchDollarTag(sql, i);
    if (tag) {
      const close = sql.indexOf(tag, i + tag.length);
      const stop = close === -1 ? n : close + tag.length;
      buf += sql.slice(i, stop);
      i = stop;
      continue;
    }

    // '...' string. A leading standalone E/e enables backslash escapes.
    if (ch === "'") {
      const prev = buf[buf.length - 1] || '';
      const beforePrev = buf[buf.length - 2] || '';
      const isEscape = (prev === 'e' || prev === 'E') && !/[A-Za-z0-9_$\u0080-\uffff]/.test(beforePrev);
      let j = i + 1;
      while (j < n) {
        if (isEscape && sql[j] === '\\') { j += 2; continue; }
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") { j += 2; continue; } // '' escaped quote
          j += 1;
          break;
        }
        j += 1;
      }
      buf += sql.slice(i, j);
      i = j;
      continue;
    }

    // "..." quoted identifier
    if (ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === '"') {
          if (sql[j + 1] === '"') { j += 2; continue; } // "" escaped quote
          j += 1;
          break;
        }
        j += 1;
      }
      buf += sql.slice(i, j);
      i = j;
      continue;
    }

    // ; statement terminator
    if (ch === ';') {
      pushStatement(out, buf);
      buf = '';
      i += 1;
      continue;
    }

    buf += ch;
    i += 1;
  }

  pushStatement(out, buf);
  return out;
}

// Statements Postgres refuses inside a transaction block ("cannot run inside a
// transaction block"). Leading comments are skipped.
const NO_TRANSACTION = /^(?:\s|--[^\n\r]*[\n\r]|\/\*[\s\S]*?\*\/)*(?:(?:CREATE\s+(?:UNIQUE\s+)?|DROP\s+)INDEX\s+CONCURRENTLY|REINDEX\b[^;]*\bCONCURRENTLY|ALTER\s+TABLE\b[^;]*\bDETACH\s+PARTITION\b[^;]*\bCONCURRENTLY|VACUUM\b|(?:CREATE|DROP)\s+DATABASE\b|(?:CREATE|DROP)\s+TABLESPACE\b|ALTER\s+SYSTEM\b)/i;

function needsNoTransaction(stmt) {
  return NO_TRANSACTION.test(stmt);
}

// Statements that open, end or split a transaction themselves. Inside a
// proposal they would break its all-or-nothing run (and a preview's rollback).
const TRANSACTION_CONTROL = /^(?:\s|--[^\n\r]*[\n\r]|\/\*[\s\S]*?\*\/)*(?:BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK|ABORT|PREPARE\s+TRANSACTION|SAVEPOINT|RELEASE)\b/i;

function controlsTransaction(stmt) {
  return TRANSACTION_CONTROL.test(stmt);
}

module.exports = { splitStatements, needsNoTransaction, controlsTransaction };
