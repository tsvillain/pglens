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
 * Lex SQL into [type, text] tokens: comment, string, quoted (identifier), word,
 * or other (one character). Joining the texts gives back the input.
 */
function* tokens(sql) {
  const n = sql.length;
  let i = 0;
  let prev = ''; // the word directly before this token
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    let type = 'other';
    let end = i + 1;
    let tag;

    if (ch === '-' && next === '-') {
      type = 'comment';
      end = lineCommentEnd(sql, i);
    } else if (ch === '/' && next === '*') {
      // nestable in Postgres
      type = 'comment';
      let depth = 1;
      end = i + 2;
      while (end < n && depth > 0) {
        if (sql[end] === '/' && sql[end + 1] === '*') { depth++; end += 2; }
        else if (sql[end] === '*' && sql[end + 1] === '/') { depth--; end += 2; }
        else end++;
      }
    } else if (ch === "'" || ch === '"') {
      type = ch === "'" ? 'string' : 'quoted';
      // A standalone E/e prefix enables backslash escapes.
      const escapes = ch === "'" && /^e$/i.test(prev);
      while (end < n) {
        if (escapes && sql[end] === '\\') { end += 2; continue; }
        if (sql[end] === ch) {
          if (sql[end + 1] === ch) { end += 2; continue; } // doubled = escaped
          end += 1;
          break;
        }
        end += 1;
      }
    } else if ((tag = matchDollarTag(sql, i))) {
      type = 'string';
      const close = sql.indexOf(tag, i + tag.length);
      end = close === -1 ? n : close + tag.length;
    } else {
      // Taken whole, so a `$` inside an identifier opens nothing.
      IDENT.lastIndex = i;
      const word = IDENT.exec(sql);
      if (word) {
        type = 'word';
        end = i + word[0].length;
      }
    }

    const text = sql.slice(i, end);
    yield [type, text];
    prev = type === 'word' ? text : '';
    i = end;
  }
}

/**
 * Split a SQL script into individual statements. Returns `[]` when the script
 * is empty or only whitespace/comments.
 */
function splitStatements(sql) {
  const out = [];
  let buf = '';
  for (const [type, text] of tokens(sql)) {
    if (type === 'other' && text === ';') {
      pushStatement(out, buf);
      buf = '';
    } else {
      buf += text;
    }
  }
  pushStatement(out, buf);
  return out;
}

/**
 * The same SQL with comments blanked and identifiers unquoted, for keyword and
 * function-name checks: a quoted name, or a comment before the `(`, is still a call.
 * For matching only, never to run.
 */
function normalizeForMatch(sql) {
  let out = '';
  for (const [type, text] of tokens(sql)) {
    if (type === 'comment') out += ' ';
    else if (type === 'quoted') out += text.replace(/^"|"$/g, '').replace(/""/g, '"');
    else out += text;
  }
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

module.exports = { splitStatements, normalizeForMatch, needsNoTransaction, controlsTransaction };
