# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [3.9.1] - 2027-01-01

Security release. If you use `pglens mcp`, update now and restart your agents:
3.8.0 to 3.9.0 are affected.

### Security

- An agent could read columns meant to come back as `[redacted]` by renaming
  them (`password_hash AS x`) or computing from them (`row_to_json(u)`). Each
  result column is now traced to the table it came from, and values that
  Postgres quotes in conversion errors are hidden too.
- The check that blocks functions such as `pg_terminate_backend` and
  `pg_read_file` missed quoted names and comments before the parenthesis. It now
  sees through both, and also blocks functions that run a string as SQL. AI
  mode's automatic row count uses the same check.

### Fixed

- Editing a connection to point at another database no longer redirects agent
  requests already waiting on it. Each request records the database it was
  written for, and pglens refuses to estimate or run it anywhere else. Requests
  queued by 3.9.0 or earlier don't record one, so they have to be proposed again.
- An agent request no longer stays on "running" forever when pglens stops while
  it runs. Stopping pglens normally waits for it to finish; after a crash, the
  next start marks it failed and says to check the database.
- Settings changed by an approved request (`SET`, `SET ROLE`, temporary tables)
  no longer carry over to later queries. Each request runs on its own database
  connection, closed afterwards.
- The SQL editor no longer passes `SET`, temporary tables or advisory locks on to
  later queries. In auto-commit mode, a `BEGIN` without a `COMMIT` in the same run
  is rolled back with an error; use Transaction mode to keep one open.
- `pglens mcp` no longer loads a whole result into memory to return its first
  rows. For a result cut at the cap, `row_count` is now the number of rows
  returned, not the total.

## [3.9.0] - 2027-01-01

Security release. If you use `pglens mcp`, update now: 3.8.0 and 3.8.1 are
affected.

### Security

- A coding agent could write to the database without approval through the MCP
  `query` tool. A `COMMIT` hidden from pglens behind a carriage return in a
  comment, or a `$` in a name, ended the read-only transaction, so a function
  called after it could write. pglens now reads both the way Postgres does, and
  sends agent SQL so that Postgres refuses more than one statement at a time.

### Added

- **Estimate rows** on an agent request shows how many rows the query planner
  expects each write to touch, before you approve it. It only plans the SQL;
  it never runs it.

### Fixed

- A failed agent request is only called rolled back when it was. A failed
  `CREATE INDEX CONCURRENTLY` can leave an invalid index, and a request that
  committed but whose result could not be saved was reported as failed.
- The slow query view no longer fails with "Expected string, received null"
  when the login lacks `pg_read_all_stats`. Postgres returns other roles'
  statements with a null `queryid` and hidden text; those rows now show as
  "Hidden: run by another role" with their timings, and a note above the
  table says how many there are. Explain and Copy stay off for them.

## [3.8.1] - 2026-12-05

### Fixed

- Agents can propose `CREATE INDEX CONCURRENTLY`, `DROP INDEX CONCURRENTLY`,
  `REINDEX CONCURRENTLY` and `VACUUM`. Postgres refuses these inside a
  transaction, so approving one failed. A proposal that is one such statement
  now runs outside a transaction; mixing one with other statements is refused
  when the agent proposes it.

### Changed

- npm description and keywords lead with coding agents, and `package.json`
  carries `mcpName` so pglens can be listed on the official MCP registry.

## [3.8.0] - 2026-12-05

Coding agents. Give Claude Code, Cursor, Codex or any MCP client read-only
access to one database, and approve every write it proposes before it runs.

### Added

- **`pglens mcp`** serves one saved connection to a coding agent over the Model
  Context Protocol (stdio). Tools: `list_tables`, `describe_table` (columns,
  keys, foreign keys both ways, indexes) and `query`. Pick the database with
  `--connection <name|id>` or `--url`, and the schema with `--schema`.
- **Reads are read-only by construction.** Every query runs in a `READ ONLY`
  transaction that is always rolled back, after a check that allows one
  `SELECT`/`WITH`/`EXPLAIN`/`SHOW`/`VALUES`/`TABLE` statement and rejects
  side-effecting functions. 15-second timeout, at most 1,000 rows.
  Credential-like columns and the AI-mode redaction list come back as
  `[redacted]`. Every call is logged (`pglens logs`).
- **Approve-before-write.** `propose_write` (SQL + reason) queues a change on
  the new **Agent requests** page, with a pending count in the sidebar. Approve
  runs all of it in one transaction on the saved connection; a failure rolls it
  all back. Reject sends the agent an optional note. `proposal_status` follows
  a proposal after the 45-second wait in `propose_write`.

### Fixed

- postgres.js printed a deprecation warning for the `timeout` pool option on
  every connection. The option is gone; it only duplicated `idle_timeout`.

## [3.7.0] - 2026-10-27

Self-hosting. Run pglens on your own server and open it on a subdomain such as
`https://db.example.com`, behind a reverse proxy that handles HTTPS (Caddy,
nginx, Traefik). Local installs behave exactly as before.

### Added

- **Docker image** at `ghcr.io/tsvillain/pglens` for `linux/amd64` and
  `linux/arm64`, published on every release and tagged `latest`, `MAJOR.MINOR`
  and the full version. It runs as a non-root user, keeps connections, passwords,
  query history and the auth token in a volume at `/home/node/.pglens`, and
  prints the sign-in link to `docker logs`.
- **`PGLENS_PUBLIC_URL`**. Set it to the public origin. pglens then accepts
  that hostname (every other hostname still gets a 403), marks the auth cookie
  `Secure` when the URL is `https`, and prints that URL. Origins only; a path
  such as `/pglens` is rejected at startup.
- **`PGLENS_PORT`** pins the port. If it's taken, pglens exits with an error
  instead of picking a random port the proxy doesn't know about.
- **`pglens serve`** is now a documented command that runs the server in the
  foreground, for Docker, systemd or any process manager. Invalid `PGLENS_*`
  values print a clear error and exit 1.
- README section "Self-hosting on a server": Docker, Caddy and nginx examples,
  systemd unit, settings table, and access and security notes.

### Fixed

- With `PGLENS_BIND=0.0.0.0` the printed URL was `http://0.0.0.0:…`, which a
  browser can't open. It's now `http://127.0.0.1:…`.

### Changed

- **GitHub Releases is the primary release channel; npm is a mirror.** The
  release workflow publishes the GitHub release first, then the same tarball to
  npm (when an `NPM_TOKEN` secret is set), so npm is never ahead of GitHub.
- **Update check reads GitHub Releases first**, the same source `pglens update`
  and the installer use, and falls back to npm only when GitHub can't answer
  (for example its unauthenticated rate limit). Still once a day, still off with
  `PGLENS_NO_UPDATE_CHECK=1`.
- **Health probe moved to `/api/health`** (was `/api/v3/health`). Update any
  external monitors that hit the old path.

### Removed

- **`errorMessage` field from API error responses.** It mirrored
  `error.message` for the old vanilla client; read `error.message` instead.
- `cors` dependency (it was configured to send no CORS headers, so it did nothing).
- Unused frontend dev dependencies: `@tanstack/router-devtools`,
  `@testing-library/react`, `@testing-library/dom`.

## [3.6.0] - 2026-10-23

AI mode (Beta). Ask a question in plain English and get PostgreSQL written
against your live schema, then review it in the Advanced-mode editor before it
runs. Bring your own key for Anthropic (Claude) or OpenAI, or use a local
Ollama model so nothing leaves your machine. Keys live in the OS keychain next
to connection passwords. AI mode stays dormant until you add a key or pick
Ollama, and `PGLENS_AI_DISABLED=1` hides it entirely.

### Added

- **Schema-aware NL→SQL** (`POST /api/ai/nl2sql`). The prompt is grounded on
  the tables relevant to the question (scored by name, plus one foreign-key hop
  so joins survive), with column types, keys and real values: enum labels from
  `pg_enum` and most-common values for low-cardinality text columns from
  `pg_stats` (catalog only, no table scan). Filter literals must come from
  those values, and free text such as names matches with `ILIKE '%…%'`. The
  schema context is capped, so a large database can't blow the token budget.
  Prompt contract: `nl2sql-v6`.
- **Self-checking answers.** Generated SQL is planned with `EXPLAIN` (never
  `ANALYZE`) to catch invented tables and columns, and the Postgres error goes
  back to the model for up to two repairs. Read-only SQL then gets a row-count
  probe: a 0-row result triggers one rewrite, which is kept only if it finds
  rows. The panel shows "Matches ~N rows right now" or a 0-row warning.
- **Three providers, BYOK.** Anthropic via `@anthropic-ai/sdk`
  (`claude-opus-5-5`, adaptive thinking, structured output, server-side refusal
  fallback); OpenAI via Chat Completions with a strict JSON schema (`gpt-4o`);
  Ollama via a local daemon (`llama3.1`, configurable host, no key). Settings
  live in `~/.pglens/ai.json`; `GET`/`PUT /api/ai/config` read and update them.
- **AI panel** in the right rail, labeled Beta. Generated SQL opens in the
  Query editor, where Run and "Save as view" work as usual. When the model has
  to guess (for example reading "delivered" as `status = 'shipped'`), the SQL
  comes with an amber **Assumption** line. Each answer has an expandable
  details row: model, number of calls and why, time, tokens, what was sent and
  what was withheld. Picking an 8b-class Ollama model shows an accuracy warning.
- **Data controls.** A "Share sample rows and recent queries" setting (on by
  default) decides whether sample rows, common column values and recent
  queries go to the model; off means table and column names only. Values from
  credential-like columns (password, hash, token, API key, secret, SSN, card
  number, …) are never sent. A **Never send data from** list adds your own
  rules: `table`, `table.column` or `*.column`. Past queries that mention a
  withheld name are dropped too.
- **Write gate.** Read-only by default. With writes off, a statement that
  writes, runs DDL, uses `SELECT … INTO`, or calls a side-effecting built-in
  (`pg_terminate_backend`, `dblink`, `pg_read_file`, `lo_*`, `setval`,
  `pg_sleep`, …) is rejected. With writes on, the panel flags it.
- **AI eval harness** (`test/eval/`, manual, not in CI). A fixture schema full
  of traps (British-spelled enum, mixed-case identifiers, case-varied names,
  singular table names) and 25 prompts graded by comparing result sets with
  golden SQL: `node test/eval/run.js --provider anthropic|openai|ollama`.
  Measured on this release: `claude-opus-5-5` 22/25 (all three misses return
  the right rows with an extra column) and declines all 3 out-of-scope
  questions; `llama3.1:8b` also 22/25, but answers 2 of the 3 questions it
  should decline.
- One structured `ai.nl2sql` log line per request (provider, model, prompt
  version, calls, tokens, latency, outcome) in `~/.pglens/logs`. Prompts and
  SQL are not logged; a Postgres validation error message is.

### Security

- The row-count probe is the only model SQL pglens runs without a click. It
  runs as `SELECT count(*) FROM (…)` in a `READ ONLY` transaction with a 3 s
  `statement_timeout`, and only after the statement passes the write gate.
- Closing the panel or reloading cancels model calls still in flight.
- Patched transitive advisories in `body-parser`, `proxy-addr` and `qs` (an
  `overrides` entry pins `qs` to `^6.16.1`).

### Fixed

- The schema visualizer and ERD editor crashed with "n.columns is not
  iterable" if the Query page had been opened first. The two shared a cache
  entry but stored different shapes. Affects 3.5.x.

## [3.5.1] - 2026-09-14

### Added

- Cloud extension points for the upcoming pglens-cloud service: an auth provider hook, a
  remote-sync adapter, and a connection-source adapter. Each defaults to today's exact local
  behavior — nothing is registered by default, OSS install is unchanged.
- `pglens update` and `pglens uninstall` CLI commands.
- A tag-triggered GitHub Actions release workflow that builds the frontend, packs an npm
  tarball, and publishes it to GitHub Releases with sha256 checksums.
- DCO sign-off requirement for contributions (see CONTRIBUTING.md).
- MIT LICENSE file.

### Changed

- The install script (now maintained in the pglens-website repo) supports `PGLENS_VERSION`
  pinning and verifies the downloaded release tarball's checksum before installing.

## [3.5.0] - 2026-06-25

Smart features. The five no-code "wow": schema diff & migration generator, an editable visual ERD,
a JSONB explorer, an extensions panel, and a chart panel. Like the Phase 3
generators, nothing destructive runs without review — generated DDL opens in
the editor behind the Run button.

### Added

- **Schema diff & migration generator**. A new "Diff &
  migrate" tool (`GET /api/schema-diff?source=<id>&target=<id>`) that
  introspects two connected databases — each at its configured schema — and
  produces a structured diff plus a **forward** (source→target) and
  **backward** (target→source) migration. The analytical core is pure and
  unit-tested (`src/db/schemaDiff.js`): Postgres renders the constraint/index
  DDL via `pg_get_constraintdef`/`pg_get_indexdef`, while `diffSchemas` and
  `buildMigration` (the reverse is just the same builder with arguments
  swapped) run on plain snapshots. Generated statements are ordered for
  dependency safety (create tables / add columns before altering; drop FKs and
  indexes before the columns under them; non-FK constraints before FKs; drops
  last) and each carries a `destructive` flag (DROP table/column/constraint/
  index and column-type changes) so the UI highlights them red. Like the index
  assistant, **nothing is executed**: the migration goes to the editor behind
  the Run button, opened against the connection it targets.
  - _Deferred:_ diffing a live DB against a `.sql` baseline file (needs a DDL
    parser), Flyway/Alembic/Knex/Prisma output formats, and cross-schema-name
    diffs — all noted in the module header.

- **Visual ERD editor**. The schema graph is now editable: drag
  a column's handle onto another column to add a foreign key, click the **+** on
  a table to add a column, click any column to edit its type / NOT NULL or
  drop it. Edits accumulate as a **Pending changes** list (each removable) and
  the canvas reflects them live — added columns tint green, new FKs draw as
  dashed edges. **Generate SQL** turns the edits into reviewable DDL and
  **Auto-layout** re-runs the force-directed (dagre) placement. The DDL is built
  server-side from _structured_ ops, never SQL fragments from the UI
  (`src/db/schemaEdit.js`, `POST /api/schema/ddl`): every identifier is escaped
  through the canonical escaper, column types and DEFAULT expressions pass a
  conservative allowlist that blocks statement injection, and each statement
  carries a `destructive` flag. Like the schema-diff and index-assistant
  generators, **nothing is executed** — the SQL opens in the editor behind the
  Run button. Scope is "edit what's in your DB": no CREATE TABLE.
  - _Deferred:_ column rename in the UI (the op/DDL exist server-side, but
    renaming mutates a column's identity and complicates re-editing), a real
    type/expression parser (complex DEFAULTs and exotic type spellings are
    turned away), and adding nodes for tables created in the DB mid-edit — all
    noted in the source.

- **JSONB explorer**. For any `jsonb`/`json` column, sample N
  rows and infer the key set with each key's observed type(s) and how often it
  appears (`src/db/jsonbSchema.js`, `GET /api/.../jsonb-schema`). The inferred
  paths render as a tree (`JsonbExplorer.tsx`); clicking a key adds a
  Postgres-native predicate to the filter bar — `->>'key'` comparisons plus the
  containment / existence operators (`@>`, `?`, `#>>`). All of it goes through
  the structured filter spec parsed server-side (`src/db/filter.js`), never SQL
  fragments from the UI, and every predicate is parameterized.

- **Extensions panel**. A new Operations page listing the
  server's available extensions (`pg_available_extensions`, popular ones first)
  with installed vs. default version and superuser status. One-click
  **CREATE EXTENSION IF NOT EXISTS** install and a confirmed
  **DROP EXTENSION** uninstall — `RESTRICT`, never `CASCADE`
  (`src/db/extensions.js`, `GET /operations/extensions`,
  `POST .../install|drop`). Names are validated against server availability and
  quoted through the canonical identifier escaper; privilege / dependency
  failures map to readable hints, and the DDL is shown for review (Copy = "Show
  SQL").

- **Chart panel**. A **Chart** view on any query result or
  no-code table page plots the rows already in hand — line, bar, or scatter —
  with no re-query. Columns are classified numeric / temporal / categorical to
  auto-suggest 2–3 chart types with sensible default axes
  (`chartSuggest.ts`); chart type and either axis are overridable. Renders
  client-side via recharts (`ChartPanel.tsx`).
  - _Deferred:_ saving a chart as part of a view (views persist widths / filter
    / sort; no chart-config slot yet).

## [3.4.0] - 2026-06-23

Phase 3 (part 2) — Postgres-native operations. The EXPLAIN plan visualizer
and index assistant turn pglens into the tool you open when something is
slow. Both read only from the server's own catalogs and stat views; the
only SQL either generates is a `DROP INDEX` shown for review, never run for
you.

### Added

- **EXPLAIN plan visualizer**. A tree view of an
  `EXPLAIN (FORMAT JSON)` plan with each node's cost, planned vs. actual
  rows, and — under `EXPLAIN (ANALYZE, BUFFERS)` — its real timing. The
  analytical core is a pure, heavily unit-tested parser
  (`explainPlan.ts`) that the `ExplainPlan` component only renders: it
  computes **exclusive** (self) time and cost per node by subtracting
  children, multiplies `Actual Total Time`/`Actual Rows` by `Actual Loops`
  to recover real totals from Postgres's per-loop averages, and derives the
  planner's row **misestimate factor and direction** (over/under). A
  heatmap colors nodes by exclusive time, rows, or cost (green → red) so
  the costly node lights up rather than its parents, and every node type
  carries a plain-English tooltip. A toggle switches between plain
  `EXPLAIN` and `EXPLAIN (ANALYZE, BUFFERS)`. Reachable from (a) the
  Advanced-mode Explain toggle, (b) a no-code query's "Show SQL" panel, and
  (c) the slow-query drilldown — each hands the plan to the same parser via
  `ExplainPlanDialog`, with a raw-JSON escape hatch. Unrecognized input
  falls back to the raw view instead of throwing.
- **Index assistant**. A new Operations sub-panel
  (`GET /api/operations/indexes`) of read-only advice derived from the
  catalogs, assembled in one round trip with each section isolated so a
  role missing one stat view still gets the rest:
  - **Unused indexes** — `pg_stat_user_indexes` where `idx_scan = 0`,
    largest first, excluding primary-key / unique / exclusion / invalid
    indexes (dropping those changes semantics, not just reclaims space).
  - **Duplicate indexes** — groups of exactly-redundant indexes (same
    table, columns, opclasses, collations, expression, predicate, and
    access method); keep one, drop the rest.
  - **Sequential-scan-heavy tables** — `pg_stat_user_tables` where seq
    scans outnumber index scans on a table ≥ 10K live rows: the
    catalog-only proxy for a missing index.

  Every removable index carries a `DROP INDEX` DDL built through the app's
  identifier escaper, shown for the user to review and run in the editor —
  the module never executes it. The column-level `CREATE INDEX`
  recommender and `pgstattuple` bloat checks are deferred (they need hypopg
  / a full-relation scan); the seq-scan section stands in until hypopg
  integration lands.

## [3.3.0] - 2026-06-18

Phase 3 (part 1) — Postgres-native operations. A new **Operations** sidebar
section makes pglens the tool you open when the database is busy or broken:
a live activity dashboard over the server's own stat views, and a slow-query
view backed by `pg_stat_statements`. Everything is read-only introspection
of system catalogs — no caller-supplied SQL reaches the server — except the
explicit, privileged actions (cancel/terminate a backend, enable/reset
`pg_stat_statements`).

### Added

- **Live activity dashboard**. `GET /api/operations/overview`
  assembles the panel in one round trip, each reader isolated so a section a
  role can't see (e.g. replication) comes back as `{ data: null, error }`
  while the rest renders. Sections: **active sessions** (`pg_stat_activity`,
  with state, wait event, truncated query, age — excluding pglens's own
  polling backend); **locks & blocking** (`pg_blocking_pids()`) as
  blocker → blocked chains; **replication** (`pg_stat_replication`, lag in
  bytes and seconds); **database & table sizes** (top 20 relations with
  heap / index / toast bytes broken out); and **connection count** vs.
  `max_connections` with an 80% warning threshold. Two privileged
  per-backend actions — **cancel query** (`pg_cancel_backend`) and
  **terminate session** (`pg_terminate_backend`) — via
  `POST /api/operations/cancel` and `/terminate`. The client polls every
  few seconds while the panel is open.
- **Slow query view**. `GET /api/operations/statements`
  surfaces the top `pg_stat_statements` aggregates for the current database,
  sortable by `total_exec_time` / `mean_exec_time` / `calls` (the sort key
  is mapped through a fixed server-side allowlist, never interpolated). The
  payload is a small **state machine** the client renders without parsing
  error strings: `not_installed` (offers the
  `CREATE EXTENSION pg_stat_statements` DDL preview when available),
  `not_loaded` (created but absent from `shared_preload_libraries`), or
  `ready`. Each row carries an **estimated p95** execution time —
  `pg_stat_statements` records only mean/stddev/min/max, so p95 is modeled
  as `mean + 1.6449·stddev` clamped to `[mean, max]` — plus call count,
  timing spread, and shared/local/temp block IO. One-click **enable**
  (`POST .../statements/enable`) and **reset**
  (`POST .../statements/reset`, `pg_stat_statements_reset()`), both
  requiring a privileged role. Requires PostgreSQL 13+ (the `*_exec_time`
  column names).

## [3.2.0] - 2026-06-10

Phase 2 — Advanced Mode. pglens gains a full SQL surface for engineers who
want one, without compromising the no-code default: a per-tab `[ No-code |
Advanced ]` toggle, a schema-aware Monaco editor, transaction mode, rich
multi-statement results with `EXPLAIN ANALYZE` timing, and per-connection
query history + a saved-query library. Execution stays server-side
parameterized — the Advanced editor rewrites `:name` placeholders to
positional `$n` binds, and no-code never ships raw SQL.

### Added

- **Per-tab No-code ⇄ Advanced toggle**. Each table tab
  carries a `[ No-code | Advanced ]` switch in its header. Flipping to
  Advanced swaps the grid for a Monaco editor pre-seeded with the SELECT
  no-code mode was about to run (filter → `WHERE`, sort → `ORDER BY`,
  page/limit → `LIMIT`/`OFFSET`); the seed is display-only, the server
  still parameterizes on execute. Mode and edited SQL are preserved per
  tab (keyed by tab id, cleared on close) so flipping back and forth keeps
  the query, with a **Reset from no-code** action to re-seed on demand.
  No-code grid/aggregate fetches are gated to no-code mode so Advanced
  does no wasted reads. The shared `SqlConsole` (editor + results + Run)
  is reused by both the toggle and the standalone query runner and follows
  the app light/dark theme.
- **Monaco SQL editor — schema autocomplete, params, format-on-save**
  . Schema-aware completion of tables + columns from
  `/api/schema`, scoped to the query's `FROM`/`JOIN` targets with
  `table.`/`alias.column` lookup; case-sensitive identifiers are inserted
  quoted. A `:name` parameter form below the editor binds values; on run,
  placeholders are rewritten to positional `$n` and shipped as a params
  array so execution stays server-side parameterized (the scanner skips
  `::casts`, strings, quoted idents, comments, dollar-quotes, and array
  slices). Format-on-save (Cmd/Ctrl+S + toolbar) via new `POST /api/format`
  using the JS `sql-formatter` (postgresql dialect) — chosen over the Perl
  `pg-formatter` so a single `npm install` stays sufficient. Completion
  and format providers register once on the Monaco singleton; the focused
  tab publishes its schema to them.
- **Transaction mode**. An `[ Auto-commit | Transaction ]`
  toggle per Advanced tab. In Transaction mode the tab holds one dedicated
  Postgres backend (porsager `reserve()`) for the life of the transaction:
  `BEGIN` runs implicitly on the first query, `COMMIT`/`ROLLBACK` run on
  the same backend, and the tab shows a **T** badge while open; closing a
  tab with an open transaction confirms first and rolls back. A
  session manager (`src/db/tx.js`) keyed by tab id and scoped per install
  by the auth token binds each session to its connection — cross-connection
  reuse and concurrent queries are rejected (`CONFLICT`), a failed
  statement keeps the transaction open so it can be rolled back, and idle
  sessions auto-roll-back after 5 min so a forgotten tab never pins a
  backend. New routes `/api/tx/query`, `/tx/commit`, `/tx/rollback`,
  `/tx/status`; commit invalidates cached metadata so committed DDL is
  visible to pooled reads. Pool-close hooks roll back + release reserved
  backends before `pool.end()` on disconnect/update/shutdown.
- **Query result enhancements**. Multi-statement scripts are
  split server-side (`src/db/statements.js`) and each statement runs on one
  reserved backend via the extended protocol, returning one result per
  statement; `/api/query` and `/api/tx/query` now return `{ results[],
durationMs, timing? }`. `QueryResults` renders a result-tab bar over the
  shared no-code `DataGrid` with client-side multi-column sort and CSV/JSON
  export of the rows in hand. An **EXPLAIN** toggle runs `EXPLAIN (ANALYZE,
BUFFERS, FORMAT JSON)` and shows planning/execution/total timing plus the
  raw plan — Auto-commit wraps the probe in `BEGIN..ROLLBACK` so timing a
  write never mutates data, Transaction mode times it inside the open tx.
  Column type OIDs are surfaced and resolved to type names so result cells
  get the right renderer. Params are restricted to single-statement runs
  (positional params can't span statements) with a clear 400 otherwise.
- **Improved query history & saved queries**. Query
  history is now persisted per connection: the Advanced editor records
  every run (raw SQL, duration, row count, success/error) to
  `~/.pglens/query-history.json` via `GET/POST/DELETE /api/query-history`,
  with a per-connection 200-entry ring buffer. A **History** menu in the
  editor toolbar lists recent runs most-recent-first; click to reload the
  SQL, delete an entry, or clear all. **Saved queries** are a
  per-connection library of raw SQL with folder + tag organization and
  optional description, persisted to `~/.pglens/saved-queries.json` via
  `GET/POST/PUT/DELETE /api/saved-queries` (unique name per connection,
  atomic writes). A **Saved** menu groups queries by folder with
  name/folder/tag filtering, plus save / edit / delete and JSON
  export/import (`POST /api/saved-queries/import`, auto-suffixing name
  collisions). Saved queries support Postman-style `{{variable}}`
  placeholders — a distinct template layer from the editor's `:name`
  bound parameters (§5.2): `{{variables}}` are filled from saved defaults
  and substituted into the SQL on load (the user reviews/edits before
  running), while `:name` stays a server-side `$n` bind.

## [3.1.0] - 2026-05-29

Phase 1 — No-Code Editing Core. pglens moves from "viewer" to "client":
filter, sort, save views, edit, insert, follow foreign keys, aggregate,
and export/import — all without typing SQL. Every action has a working
"Show SQL" disclosure, and no-code UI never sends raw SQL fragments over
the wire; the server parses structured specs into parameterized queries.

### Added

- **Visual filter builder** above every table grid: column + type-aware
  operator (`=`, `!=`, ranges, `LIKE`/`ILIKE`, `IN`, `IS NULL`, jsonb
  `@>`, array `&&`) + value, with a "Show SQL" disclosure of the
  generated `WHERE`. `GET /api/tables/:tableName` accepts a structured
  filter spec parsed server-side into parameterized SQL. Cursor
  pagination falls back to `OFFSET` when a filter is present.
- **Visual multi-column sort builder**: drag-to-reorder `SortBar` chips
  (HTML5 DnD, no new deps) plus shift/cmd/ctrl-click multi-sort on
  grid headers with priority badges. `GET /api/tables/:tableName` gains
  a structured `sort` array parsed via `buildOrderBy` (identifiers
  validated against column metadata, direction whitelisted); the primary
  key is appended as a tie-break. Legacy `sortColumn`/`sortDirection`
  retained for the v2 client.
- **Saved views** — named bundles of filter + sort scoped to a
  `(connection, table)` pair, persisted to `~/.pglens/views.json` with
  atomic writes and a unique-name guard. `GET/POST/PUT/DELETE
/api/views`; listing stays open so the sidebar works with no live
  pool. `ViewBar` with picker, dirty indicator, save / save-as /
  rename / delete; the selected view is URL state (`?view=<uuid>`) for
  deep links, and the sidebar nests views under each table with a count
  badge.
- **Type-aware inline editing**: double-click a cell to edit with a
  per-type widget (boolean toggle, date/datetime picker, JSON/array
  dialog with validation, UUID text + generate, bigint-safe number,
  text). `PATCH /api/tables/:tableName/rows` takes `{ where, set }` and
  emits a parameterized `UPDATE` pinned to the primary key (jsonb
  stringified + cast). Optimistic update with rollback on error,
  per-cell spinner, and auto-dismissing error pill. PK columns are not
  editable.
- **Schema-generated row insert form** via `POST
/api/tables/:tableName/rows` and a parameterized `INSERT` builder
  (`src/db/insert.js`). Each field is tri-state — DEFAULT (omit) / NULL
  / value; an empty payload emits `DEFAULT VALUES`. NOT-NULL-without-
  default columns are required; defaults are ghosted. NOT NULL / CHECK /
  unique violations surface through the standard error envelope.
  Includes "Show SQL" and "Insert & add another".
- **FK click-through navigation**: click any foreign-key cell to slide
  in a side panel with the full referenced row (fetched through the
  existing filtered read endpoint — no backend change). Supports chained
  FK navigation with breadcrumbs, "Show all rows in `<table>` where
  `<col>` = `<val>`" (jumps to the origin table with the equality filter
  pre-applied), and "Edit referenced row" inline. URL-carried FK values
  are type-coerced against column metadata.
- **Per-column aggregations strip** pinned to the bottom of every grid:
  count / sum / avg / min / max / stddev / count distinct /
  count true|false, type-gated and computed server-side against the
  active filter via `GET /api/tables/:tableName/aggregate`
  (`src/db/aggregate.js`, reuses `buildWhere`). Sticky `tfoot` fn picker
  with a Show SQL preview.
- **Per-table data export** to CSV (RFC 4180), JSON, or SQL `INSERT`
  via `GET /api/tables/:tableName/export`, respecting the current
  filter, sort, and a chosen column subset. Rows stream through a
  server-side cursor with drain-aware backpressure, so memory stays flat
  regardless of table size. `ExportMenu` dialog with format toggle,
  per-column picker, and Show SQL.
- **Per-table CSV import wizard**: upload, map CSV columns → table
  columns (auto-guessed by header), choose insert mode (`INSERT`,
  `ON CONFLICT DO NOTHING`, `ON CONFLICT … DO UPDATE`), dry-run preview
  of rows/conflicts, execute in a transaction.

### Changed

- **Neutral off-black dark mode**: replaced the bluish-slate palette
  with neutral grays (background ~`#161616`, surfaces lift to `#1c1c1c`,
  de-tinted borders).
- **Column metadata** returned by the table read now carries `udtName`,
  `isNullable`, `hasDefault`, and the raw default expression, so the
  frontend can pick the right edit/insert widget and ghost defaults.
- **Global DB dump** (`/api/export`) now reuses the shared `sqlLiteral()`
  serializer from `src/db/export.js` instead of a hand-coded copy,
  removing the risk of drift between the global-backup and per-table
  export paths. Output unchanged.

### Fixed

- **Connection store** now syncs the resolved connection id back after
  resolution, fixing stale-id state.

### Known limitations

- FK and enum columns in the inline editor and insert form degrade to a
  text input (with a `→ table.column` hint) until the FK lookup pipeline
  lands.

## [3.0.2] - 2026-05-22

### Fixed

- **`pglens doctor` no longer tells curl users to delete their working install.**
  Doctor had the install model backwards: it treated the curl install under
  `~/.pglens` as a "pre-3.0 leftover to remove" and, because the curl launcher is
  a wrapper script (not a symlink), failed to recognize the running copy as its
  own — so a single healthy install was reported as a stale duplicate. Following
  the cleanup recreated the same install, producing an endless "stale → delete →
  reinstall → stale" loop. The model is now inverted to match how pglens actually
  ships: **the curl install under `~/.pglens` is canonical**, and a
  `npm install -g pglens` copy is the foreign one doctor flags and removes. New
  problem codes: `npm-install`, `shadowed`, `not-on-path`, `no-install`,
  `pre3-leftover` (the genuine `~/.pglens/source` pre-3.0 layout). Data files are
  still never touched.
- **Update notice** now points to the curl installer
  (`curl -fsSL https://pglens.org/install.sh | bash`) instead of
  `npm i -g pglens@latest`, which would have created exactly the npm copy doctor
  flags.
- **Post-install notice** is suppressed during a curl install (the installer sets
  `PGLENS_NO_POSTINSTALL=1` around its `npm install`), so it no longer warns that
  the install "isn't on PATH" before the launcher and `PATH` line are written.

### Changed

- **README** demotes `npm install -g pglens` to "not recommended"; the curl
  script is documented as the supported, canonical install.

## [3.0.1] - 2026-05-22

### Added

- **`pglens doctor`** command: diagnoses install problems — multiple `pglens`
  binaries on `PATH`, a leftover pre-3.0 self-install under `~/.pglens`, and
  orphaned `PATH` entries — and prints exact, data-safe cleanup commands.
- **Post-install notice**: when `npm install` lands behind a shadowing copy,
  a short warning points to `pglens doctor`. Never fails the install; opt out
  with `PGLENS_NO_POSTINSTALL=1` (also skipped in CI).

### Fixed

- **Install scripts** (`install/install.sh`, `install/install.ps1`, deployed to
  pglens.org) now **prepend** `~/.pglens/bin` to `PATH` so the curl-managed copy
  wins over any stray binary; warn if another `pglens` is already on `PATH`;
  install `pglens@latest` so re-running upgrades cleanly; and print correct
  "open a new terminal / `hash -r`" guidance. Also fixed a UTF-8 mojibake (`â`)
  in the success output.

## [3.0.0] - 2026-05-21

Foundation rewrite. The 5K-line vanilla `app.js` is gone, replaced by a
Vite + React 18 + TypeScript (strict) app served at `/` with shadcn/ui +
Tailwind, TanStack Query/Router/Table/Virtual, Zustand, `@xyflow/react`,
Monaco, and Zod. The legacy `/v3/*` prefix used during the strangler-fig
migration 301-redirects to `/` so existing bookmarks keep working.

### Added

- **New React/TS frontend** at `/`: landing connections grid, sidebar
  (connections, schemas, tables search), table viewer (TanStack Table +
  `@tanstack/react-virtual`, page/sort), schema visualizer
  (`@xyflow/react` with `@dagrejs/dagre` hierarchical auto-layout),
  connection dialog (URL + params modes), query runner (lazy-loaded
  Monaco editor, `Cmd/Ctrl+Enter` to run).
- **Per-install auth token** at `~/.pglens/token` (mode 0600). All
  routes except `/api/v3/health` require the token via cookie,
  `x-pglens-token` header, or one-shot `?token=` query param that gets
  swapped for an `HttpOnly` cookie and then stripped via 302.
- **OS keychain secrets** via `keytar` (macOS Keychain / Windows
  Credential Vault / libsecret). Existing `~/.pglens/connections.json`
  records are migrated transparently on first boot; the file becomes
  metadata-only.
- **Structured logging** with `pino` writing daily-rotating JSON lines
  to `~/.pglens/logs/pglens.log.N`.
- **CLI commands**: `pglens logs [-f] [-n N]`, `pglens token`, and the
  existing `pglens url` now embeds the token.
- **Standard error envelope** on every API response:
  `{ error: { code, message, hint? }, errorMessage }`.
- **Zod request validation** on every API route (body / query / params).
- **POST `/api/query`** — advanced-mode raw-SQL escape hatch with
  per-statement `SET search_path` scoped to the active schema.
- **Multi-tab workspace** with a tab bar that mirrors URL navigation;
  open tables, the schema visualizer, and the query runner side-by-side.
- **Spotlight (`Cmd/Ctrl+K`)** for fuzzy table search.
- **Theme switcher** (light / dark / system) persisted to `localStorage`;
  follows OS preference changes when set to system.
- **Asimovian** logo font for the `pglens` wordmark in the sidebar and
  landing page.
- **Schema visualizer upgrades**: dagre hierarchical auto-layout, LR/TB
  direction toggle, hover spotlight (dim non-neighbors, animate
  connected edges), smoothstep edges with arrow markers, filter input
  (tables + columns), node drag, redesigned theme-aware MiniMap with
  hover-synced highlight, `Fit` button.
- **Schema export menu**: SVG (vector), Copy Mermaid ER (with "Copied!"
  feedback), Download `.mmd` file.
- **Streaming backup export** with a bottom-right progress toast
  showing bytes written, current table being dumped, and a cancel
  button.
- **Themed scrollbars** in both light and dark mode (`color-scheme` for
  Firefox + WebKit pseudo-elements).
- **Page-transition loading cues** in the table viewer: top progress
  bar, inline `updating…` spinner, and dimmed grid during refetch.
- **JSON/JSONB cell viewer**: collapsible, syntax-highlighted JSON tree
  in the cell content popup.
- **Unicode spinner** on every loading state with context-specific
  progress text (e.g. which table is loading, what step is running).
- **Quality gates**: 33 backend unit tests via `node:test`, 11 frontend
  unit tests via Vitest + jsdom, env-gated integration tests against
  `postgres:16-alpine` (`docker-compose.test.yml`), Playwright E2E
  spec. GitHub Actions CI matrix on Node 18/20/22 ×
  ubuntu/macOS/Windows for unit tests, with Linux jobs for integration
  - E2E.

### Changed

- **Frontend is now React/TS**, served at `/`. Vite `base: '/'`,
  TanStack Router at root. The legacy `/v3/*` path 301-redirects to `/`
  so old bookmarks keep working.
- **Server binds `127.0.0.1`** by default (override with
  `PGLENS_BIND`), preventing accidental LAN exposure.
- **Identifier escaping**: replaced the `^[a-zA-Z0-9_]+$` regex
  allowlist with a proper Postgres double-quote escaper. Mixed-case,
  Unicode, and quoted identifiers now work everywhere.
- `GET /api/connections` returns a **masked** `connectionString`
  (`postgresql://user:***@host:port/db`) instead of the raw URL.
  Passwords no longer leave the server.
- Edit connection dialog now **prefills** both URL and Parameters
  modes. Submitting the masked URL or leaving the password field blank
  preserves the existing keychain entry (`***` sentinel handled
  server-side).
- Schema dropdown in the sidebar **persists changes** via
  `PATCH /api/connections/:id/schema` and invalidates the dependent
  table + schema queries on switch.
- Switching tables no longer briefly renders the previous table's rows
  (placeholder data is now scoped to the same `tableName`).
- `Select` primitive: native chevron suppressed, replaced with a Lucide
  icon properly centered against the input's full height.
- **Faster table loads**: table metadata (columns, primary key) is now
  cached, and the row-count and data queries run in parallel instead of
  sequentially.

### Removed

- **Legacy vanilla `client/`** (5K-line `app.js` + `styles.css` +
  `index.html`). The directory has been deleted; the new React/TS
  client is now the only frontend.

### Security

- Per-install token gates every route except `/api/v3/health`.
- Server binds `127.0.0.1` by default.
- Connection passwords moved out of plaintext `~/.pglens.*` into the
  OS keychain.
- Token file and connections.json written with mode 0600.
- Constant-time token comparison via `crypto.timingSafeEqual`.

## [2.3.0] - 2026-04-01

### Added

- **Schema Selection**: Browse any schema in your database, not just `public`. Schema is selectable when editing a connection and persisted per connection.
- **Views Support**: Views are now listed alongside tables in the sidebar, dashboard, and spotlight search, distinguished with an eye icon and "view" label.
- **Schema API**: New `GET /api/schemas` endpoint to list available schemas for a connection.
- **Schema Visualization**: Interactive network graph to visualize table relationships within a schema.
- **Import/Export**: Export your database schema and import it into another connection.

### Changed

- Dashboard header now shows both table and view counts (e.g. "12 tables, 3 views").
- All SQL queries use the connection's schema instead of hardcoded `public`.
- Connection cards show schema name when non-public.
- Increased server start and port acquisition timeouts for more reliable startup.

## [2.2.0] - 2026-02-02

### Added

- **Row Numbers**: Table rows now display row numbers for easier navigation and reference.
- **Table Schema Viewer**: View table structure and column definitions directly from the UI.
- **Spotlight Search**: Quick table search with `Cmd+K` / `Ctrl+K` keyboard shortcut for fast navigation.
- **Connection Persistence**: Desktop app now saves connections and restores them on restart.
- **Auto-Updates**: Desktop app automatically checks for updates and notifies when new versions are available.

### Changed

- Cleaner codebase with reduced unnecessary comments.

## [2.1.0] - 2026-01-11

### Added

- **Default Landing Page**: The app now defaults to an "All Connections" grid view on startup.
- **Simplified Sidebar**: Connection management (Edit/Delete) is now centralized on the Landing Page.
- **Smart View Switching**: Table list and search are hidden until a server is explicitly selected.

### Changed

- **Navigation Flow**: "Add Connection" and Logo clicks efficiently return you to the Landing Page.
- **Auto-Connect Disabled**: Adding a new connection returns to the grid instead of auto-opening the server.

### Fixed

- **View Persistence**: Reconnecting to an active server no longer overwrites open tabs with a loading screen.
- **Connection Updates**: Fixed issue where the connection grid would not update immediately after adding a server.

## [2.0.0] - 2026-01-01

### Added

- **Server-Side Sorting**: Table sorting is now performed on the database server, ensuring correct ordering across all data pages.
- **Connection Parameters Mode**: New tabbed interface in connection dialog allowing separate input for Host, Port, User, Password, and Database.
- **Global Loading Overlay**: Blocks user interaction during data fetching to prevent race conditions.
- **Dynamic Port Selection**: Server automatically finds an available port if 54321 is busy.
- **`pglens url` Command**: CLI command to display the currently running server URL.
- **Database Query Timeout**: Enforced 30-second timeout on all database operations.

### Changed

- Connection dialog now defaults to "Parameters" input mode for better usability.
- Switched to offset-based pagination when a custom sort order is active.
- Improved connection error handling and validation.

## [1.1.0] - 2025-11-21

### Added

- Cell content popup dialog for viewing full cell values (double-click any table cell)
- JSON formatting support for JSONB and JSON values in cell content popup with proper indentation
- Timezone selector for date/time values with multi-timezone display
- Select All button in column selector for quick column visibility management
- Copy-to-clipboard functionality in cell content popup

### Fixed

- JSONB columns now display as readable JSON instead of showing as object

### Changed

- Table cells now truncate with ellipsis for better table readability
- Improved cell content viewing experience with dedicated popup dialog

## [1.0.0] - Initial Release

### Added

- PostgreSQL database viewer with web interface
- Table browser with searchable sidebar
- Multi-tab support for viewing multiple tables simultaneously
- Data viewer with pagination (100 rows per page)
- Client-side column sorting
- Column visibility toggle
- Column resizing functionality
- Theme support (light, dark, system)
- Cursor-based pagination for efficient large table navigation
- Automatic primary key detection for optimized pagination
- Refresh data functionality
- PM2 deployment support documentation
- SSL mode configuration via `--sslmode` flag with support for: `disable`, `require`, `prefer`, `verify-ca`, `verify-full`
- Automatic SSL mode recommendations when connection fails
- Enhanced error messages with context-aware suggestions

### Security

- SQL injection prevention via table name sanitization
- Input validation for pagination parameters

[Unreleased]: https://github.com/tsvillain/pglens/compare/v3.9.1...HEAD
[3.9.1]: https://github.com/tsvillain/pglens/compare/v3.9.0...v3.9.1
[3.9.0]: https://github.com/tsvillain/pglens/compare/v3.8.1...v3.9.0
[3.8.1]: https://github.com/tsvillain/pglens/compare/v3.8.0...v3.8.1
[3.8.0]: https://github.com/tsvillain/pglens/compare/v3.7.0...v3.8.0
[3.7.0]: https://github.com/tsvillain/pglens/compare/v3.6.0...v3.7.0
[3.6.0]: https://github.com/tsvillain/pglens/compare/v3.5.1...v3.6.0
[3.5.1]: https://github.com/tsvillain/pglens/compare/v3.5.0...v3.5.1
[3.5.0]: https://github.com/tsvillain/pglens/compare/v3.4.0...v3.5.0
[3.4.0]: https://github.com/tsvillain/pglens/compare/v3.3.0...v3.4.0
[3.3.0]: https://github.com/tsvillain/pglens/compare/v3.2.0...v3.3.0
[3.2.0]: https://github.com/tsvillain/pglens/compare/v3.1.0...v3.2.0
[3.1.0]: https://github.com/tsvillain/pglens/compare/v3.0.2...v3.1.0
[3.0.2]: https://github.com/tsvillain/pglens/compare/v3.0.1...v3.0.2
[3.0.1]: https://github.com/tsvillain/pglens/compare/v3.0.0...v3.0.1
[3.0.0]: https://github.com/tsvillain/pglens/compare/v2.3.0...v3.0.0
[2.3.0]: https://github.com/tsvillain/pglens/compare/v2.2.0...v2.3.0
[2.2.0]: https://github.com/tsvillain/pglens/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/tsvillain/pglens/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/tsvillain/pglens/compare/v1.1.0...v2.0.0
[1.1.0]: https://github.com/tsvillain/pglens/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/tsvillain/pglens/releases/tag/v1.0.0
