import { z } from 'zod'

import { downloadBlob } from '@/lib/download'

const ConnectionSchema = z.object({
  id: z.string(),
  name: z.string(),
  host: z.string().optional(),
  port: z.number().optional(),
  database: z.string().optional(),
  username: z.string().optional(),
  connectionString: z.string().optional(),
  sslMode: z.string().optional(),
  schema: z.string().optional(),
  type: z.string().optional(),
})
export type Connection = z.infer<typeof ConnectionSchema>

const ConnectionsResponse = z.object({
  connections: z.array(ConnectionSchema),
})

const TableSchema = z.object({
  name: z.string(),
  type: z.enum(['table', 'view']),
})
export type Table = z.infer<typeof TableSchema>

const TablesResponse = z.object({
  tables: z.array(TableSchema),
})

const SchemasResponse = z.object({
  schemas: z.array(z.string()),
})

// Server returns the envelope: { error: { code, message, hint? } }
const ApiErrorResponse = z.object({
  error: z
    .object({
      code: z.string().optional(),
      message: z.string(),
      hint: z.string().optional(),
    })
    .optional(),
})

export class ApiError extends Error {
  status: number
  code?: string
  hint?: string
  constructor(opts: { message: string; status: number; code?: string; hint?: string }) {
    super(opts.message)
    this.status = opts.status
    this.code = opts.code
    this.hint = opts.hint
  }
}

function parseErrorBody(body: unknown, status: number): ApiError {
  if (typeof body !== 'object' || body == null) {
    return new ApiError({ message: `HTTP ${status}`, status })
  }
  const parsed = ApiErrorResponse.safeParse(body)
  if (!parsed.success) {
    return new ApiError({ message: `HTTP ${status}`, status })
  }
  const { error } = parsed.data
  if (error) {
    return new ApiError({
      message: error.message,
      status,
      code: error.code,
      hint: error.hint,
    })
  }
  return new ApiError({ message: `HTTP ${status}`, status })
}

interface FetchOptions {
  connectionId?: string
  signal?: AbortSignal
}

async function api<T>(
  path: string,
  schema: z.ZodSchema<T>,
  opts: FetchOptions = {},
): Promise<T> {
  const headers: Record<string, string> = {}
  if (opts.connectionId) headers['x-connection-id'] = opts.connectionId

  // `credentials: 'same-origin'` is the default but stated explicitly so the
  // pglens_token cookie always rides along.
  const res = await fetch(path, {
    headers,
    signal: opts.signal,
    credentials: 'same-origin',
  })
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    throw parseErrorBody(body, res.status)
  }
  return schema.parse(await res.json())
}

export function listConnections(signal?: AbortSignal) {
  return api('/api/connections', ConnectionsResponse, { signal })
}

const ConnectResponse = z.object({
  connected: z.boolean(),
  connectionId: z.string().optional(),
  name: z.string().optional(),
  error: z.string().optional(),
})

const UpdateConnectionResponse = z.object({
  updated: z.boolean(),
  connectionId: z.string().optional(),
  name: z.string().optional(),
  error: z.string().optional(),
})

export interface ConnectPayload {
  url: string
  sslMode?: 'prefer' | 'require' | 'disable' | 'verify-ca' | 'verify-full'
  name?: string
  schema?: string
}

async function postJson<T>(
  path: string,
  body: unknown,
  schema: z.ZodSchema<T>,
  method: 'POST' | 'PUT' | 'PATCH' = 'POST',
  connectionId?: string,
): Promise<T> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (connectionId) headers['x-connection-id'] = connectionId
  const res = await fetch(path, {
    method,
    headers,
    body: JSON.stringify(body),
    credentials: 'same-origin',
  })
  const json = await res.json().catch(() => null)
  if (!res.ok) throw parseErrorBody(json, res.status)
  return schema.parse(json)
}

// DELETE with the standard error envelope. Parses the body only when a schema
// is given (most deletes return nothing the caller needs).
async function del<T = void>(path: string, schema?: z.ZodSchema<T>): Promise<T> {
  const res = await fetch(path, { method: 'DELETE', credentials: 'same-origin' })
  const json = await res.json().catch(() => null)
  if (!res.ok) throw parseErrorBody(json, res.status)
  return (schema ? schema.parse(json) : undefined) as T
}

export function connect(payload: ConnectPayload) {
  return postJson('/api/connect', payload, ConnectResponse)
}

// One statement's result set — a multi-statement script yields one of these
// per statement, each its own result tab.
const StatementResultSchema = z.object({
  rows: z.array(z.record(z.string(), z.unknown())),
  fields: z.array(
    z.object({ name: z.string(), dataTypeID: z.number().optional() }),
  ),
  rowCount: z.number().nullable(),
  // The completed command tag (SELECT / INSERT / UPDATE / …), used to label the
  // result tab. Null for servers/statements that don't report one.
  command: z.string().nullable().optional(),
  durationMs: z.number(),
})
export type StatementResult = z.infer<typeof StatementResultSchema>

// EXPLAIN ANALYZE timing breakdown. `plan` is the raw FORMAT JSON plan, kept
// for the (future) visualizer.
const ExplainTimingSchema = z.object({
  planningMs: z.number().nullable(),
  executionMs: z.number().nullable(),
  plan: z.unknown().nullable(),
})
export type ExplainTiming = z.infer<typeof ExplainTimingSchema>

const QueryResponse = z.object({
  results: z.array(StatementResultSchema),
  durationMs: z.number(),
  timing: ExplainTimingSchema.optional(),
})
export type QueryResult = z.infer<typeof QueryResponse>

export interface RunQueryOptions {
  /** EXPLAIN the (single) statement instead of returning rows (§5.4 / §6.3). */
  explain?: boolean
  /**
   * Only meaningful with `explain`. Defaults to true (EXPLAIN ANALYZE, which
   * runs the statement). `false` requests a plain EXPLAIN — planner estimates
   * only, nothing executes — the §6.3 EXPLAIN ⇄ EXPLAIN ANALYZE toggle.
   */
  analyze?: boolean
}

// Send `analyze` only alongside `explain`, and only when overriding the
// server's default (ANALYZE) — i.e. when explicitly false.
function explainBody(options: RunQueryOptions) {
  if (!options.explain) return { explain: undefined, analyze: undefined }
  return { explain: true, analyze: options.analyze === false ? false : undefined }
}

export function runQuery(
  connectionId: string,
  sql: string,
  params?: unknown[],
  options: RunQueryOptions = {},
): Promise<QueryResult> {
  return postJson('/api/query', { sql, params, ...explainBody(options) },
    QueryResponse, 'POST', connectionId)
}

// ---- Transaction mode --------------------------------------------------------

const TxQueryResponse = QueryResponse.extend({ txOpen: z.boolean() })
export type TxQueryResult = z.infer<typeof TxQueryResponse>

/**
 * Run a statement (or multi-statement script) inside the tab's transaction.
 * BEGIN runs implicitly on the first call for a tab; the same dedicated backend
 * serves every subsequent statement until commit/rollback. `txOpen` reflects
 * whether the tab still holds a transaction afterward.
 */
export function runTxQuery(
  connectionId: string,
  tabId: string,
  sql: string,
  params?: unknown[],
  options: RunQueryOptions = {},
): Promise<TxQueryResult> {
  return postJson('/api/tx/query', { tabId, sql, params, ...explainBody(options) },
    TxQueryResponse, 'POST', connectionId)
}

const TxControlResponse = z.object({
  committed: z.boolean().optional(),
  rolledBack: z.boolean().optional(),
  hadTransaction: z.boolean(),
})

function txControl(
  action: 'commit' | 'rollback',
  connectionId: string,
  tabId: string,
) {
  return postJson(`/api/tx/${action}`, { tabId }, TxControlResponse, 'POST', connectionId)
}

export function commitTx(connectionId: string, tabId: string) {
  return txControl('commit', connectionId, tabId)
}

export function rollbackTx(connectionId: string, tabId: string) {
  return txControl('rollback', connectionId, tabId)
}

const FormatResponse = z.object({ sql: z.string() })

/**
 * Pretty-print SQL server-side. No connection needed — the
 * server formatter is a pure text transform.
 */
export async function formatSql(sql: string): Promise<string> {
  const { sql: formatted } = await postJson('/api/format', { sql }, FormatResponse)
  return formatted
}

export function updateConnectionApi(id: string, payload: ConnectPayload) {
  return postJson(
    `/api/connections/${encodeURIComponent(id)}`,
    payload,
    UpdateConnectionResponse,
    'PUT',
  )
}

const PatchSchemaResponse = z.object({ updated: z.boolean() })

export function patchSchema(connectionId: string, schema: string) {
  return postJson(
    `/api/connections/${encodeURIComponent(connectionId)}/schema`,
    { schema },
    PatchSchemaResponse,
    'PATCH',
  )
}

const DisconnectResponse = z.object({ connected: z.boolean() })

export function disconnect(connectionId: string) {
  return postJson('/api/disconnect', { connectionId }, DisconnectResponse, 'POST', connectionId)
}

export interface BackupProgress {
  bytes: number
  currentTable?: string
}

/**
 * Stream /api/export to disk while reporting progress. The server emits
 * `-- Table structure for table "..."` markers between sections, so we
 * peek into the decoded text to surface the current table name.
 */
export async function downloadBackup(
  connectionId: string,
  fileName = 'pglens_backup.sql',
  onProgress?: (p: BackupProgress) => void,
  signal?: AbortSignal,
) {
  const res = await fetch('/api/export', {
    headers: { 'x-connection-id': connectionId },
    credentials: 'same-origin',
    signal,
  })
  if (!res.ok) {
    const json = await res.json().catch(() => null)
    throw parseErrorBody(json, res.status)
  }
  if (!res.body) {
    // Fallback for environments without ReadableStream.
    const blob = await res.blob()
    downloadBlob(blob, fileName)
    onProgress?.({ bytes: blob.size })
    return
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const chunks: BlobPart[] = []
  let bytes = 0
  let textBuffer = ''
  let currentTable: string | undefined
  const tableMarker = /Table structure for table "([^"]+)"/g

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    bytes += value.byteLength

    textBuffer += decoder.decode(value, { stream: true })
    let m: RegExpExecArray | null
    let last: string | undefined
    while ((m = tableMarker.exec(textBuffer)) !== null) last = m[1]
    if (last) currentTable = last
    // Trim so the buffer doesn't grow unbounded over a long export.
    if (textBuffer.length > 8192) textBuffer = textBuffer.slice(-4096)

    onProgress?.({ bytes, currentTable })
  }

  downloadBlob(new Blob(chunks, { type: 'application/sql' }), fileName)
  onProgress?.({ bytes, currentTable })
}

export type ExportFormat = 'csv' | 'json' | 'sql'

const EXPORT_EXTENSION: Record<ExportFormat, string> = {
  csv: 'csv',
  json: 'json',
  sql: 'sql',
}

export interface ExportProgress {
  bytes: number
}

export interface ExportTableOptions {
  filter?: FilterGroup | null
  sort?: SortEntry[] | null
  /** Subset of columns to include, in order. Omit/empty ⇒ all columns. */
  columns?: string[] | null
  limit?: number
}

/**
 * Stream a single table's rows to disk in the chosen format, respecting the
 * supplied filter, sort, and column subset. The body is read incrementally so
 * the browser never has to hold the whole table at once for large exports.
 */
export async function exportTableData(
  connectionId: string,
  tableName: string,
  format: ExportFormat,
  options: ExportTableOptions = {},
  onProgress?: (p: ExportProgress) => void,
  signal?: AbortSignal,
): Promise<ExportProgress> {
  const qs = new URLSearchParams()
  qs.set('format', format)
  if (options.filter && options.filter.children.length > 0) {
    qs.set('filter', JSON.stringify(options.filter))
  }
  if (options.sort && options.sort.length > 0) {
    qs.set('sort', JSON.stringify(options.sort))
  }
  if (options.columns && options.columns.length > 0) {
    qs.set('columns', JSON.stringify(options.columns))
  }
  if (options.limit) qs.set('limit', String(options.limit))

  const res = await fetch(
    `/api/tables/${encodeURIComponent(tableName)}/export?${qs.toString()}`,
    {
      headers: { 'x-connection-id': connectionId },
      credentials: 'same-origin',
      signal,
    },
  )
  if (!res.ok) {
    const json = await res.json().catch(() => null)
    throw parseErrorBody(json, res.status)
  }

  const fileName = `${tableName}.${EXPORT_EXTENSION[format]}`
  const contentType = res.headers.get('Content-Type') ?? 'application/octet-stream'

  if (!res.body) {
    // Fallback for environments without ReadableStream.
    const blob = await res.blob()
    downloadBlob(blob, fileName)
    onProgress?.({ bytes: blob.size })
    return { bytes: blob.size }
  }

  const reader = res.body.getReader()
  const chunks: BlobPart[] = []
  let bytes = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    bytes += value.byteLength
    onProgress?.({ bytes })
  }

  downloadBlob(new Blob(chunks, { type: contentType }), fileName)
  onProgress?.({ bytes })
  return { bytes }
}

export function listSchemas(connectionId: string, signal?: AbortSignal) {
  return api('/api/schemas', SchemasResponse, { connectionId, signal })
}

export function listTables(connectionId: string, signal?: AbortSignal) {
  return api('/api/tables', TablesResponse, { connectionId, signal })
}

const ColumnMetaSchema = z.object({
  dataType: z.string(),
  // Real Postgres type name (e.g. `int4`, `_text`, enum name). Older
  // servers without this field still parse via `.optional()`.
  udtName: z.string().optional(),
  isNullable: z.boolean().optional(),
  hasDefault: z.boolean().optional(),
  // Raw default expression, surfaced so the insert form can ghost it. Older
  // servers without the field still parse via `.nullish()`.
  defaultValue: z.string().nullish(),
  isPrimaryKey: z.boolean(),
  isForeignKey: z.boolean(),
  foreignKeyRef: z
    .object({ table: z.string(), column: z.string() })
    .nullable(),
  isUnique: z.boolean(),
})
export type ColumnMeta = z.infer<typeof ColumnMetaSchema>

const TableDataResponse = z.object({
  rows: z.array(z.record(z.string(), z.unknown())),
  totalCount: z.number(),
  page: z.number(),
  limit: z.number(),
  isApproximate: z.boolean(),
  nextCursor: z.union([z.string(), z.number(), z.null()]).nullable(),
  hasPrimaryKey: z.boolean(),
  columns: z.record(z.string(), ColumnMetaSchema),
})
export type TableData = z.infer<typeof TableDataResponse>

export type FilterOp =
  | 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'
  | 'like' | 'ilike' | 'in' | 'nin'
  | 'is_null' | 'is_not_null'
  | 'jsonb_contains' | 'has_key' | 'array_overlaps'

export interface FilterCondition {
  type: 'condition'
  column: string
  op: FilterOp
  // JSONB key path (object keys) for path conditions from the explorer; the
  // server compares the text at `column #>> path`.
  path?: string[]
  value?: unknown
}

export interface FilterGroup {
  type: 'group'
  combinator: 'and' | 'or'
  children: Array<FilterCondition | FilterGroup>
}

export interface SortEntry {
  column: string
  direction: 'asc' | 'desc'
}

export interface TableQueryParams {
  page?: number
  limit?: number
  sort?: SortEntry[] | null
  filter?: FilterGroup | null
}

const SchemaColumnSchema = z.object({
  name: z.string(),
  type: z.string(),
  maxLength: z.number().nullable(),
  isNullable: z.boolean(),
  isPrimaryKey: z.boolean(),
  isUnique: z.boolean(),
  isForeignKey: z.boolean(),
  foreignKeyRef: z
    .object({ table: z.string(), column: z.string(), name: z.string().optional() })
    .nullable(),
})
export type SchemaColumn = z.infer<typeof SchemaColumnSchema>

const SchemaTableSchema = z.object({
  name: z.string(),
  columns: z.array(SchemaColumnSchema),
})
export type SchemaTable = z.infer<typeof SchemaTableSchema>

const SchemaResponse = z.object({
  schema: z.record(z.string(), SchemaTableSchema),
})

export function getDatabaseSchema(connectionId: string, signal?: AbortSignal) {
  return api('/api/schema', SchemaResponse, { connectionId, signal })
}

// ---- Saved views ------------------------------------------------------------

const FilterConditionApi = z.object({
  type: z.literal('condition'),
  column: z.string(),
  op: z.string(),
  path: z.array(z.string()).optional(),
  value: z.unknown().optional(),
})
type FilterGroupApi = {
  type: 'group'
  combinator: 'and' | 'or'
  children: Array<z.infer<typeof FilterConditionApi> | FilterGroupApi>
}
const FilterGroupApiSchema: z.ZodType<FilterGroupApi> = z.lazy(() =>
  z.object({
    type: z.literal('group'),
    combinator: z.enum(['and', 'or']),
    children: z.array(z.union([FilterConditionApi, FilterGroupApiSchema])),
  }),
)

const SortEntryApi = z.object({
  column: z.string(),
  direction: z.enum(['asc', 'desc', 'ASC', 'DESC']),
})

const SavedViewSchema = z.object({
  id: z.string(),
  connectionId: z.string(),
  tableName: z.string(),
  name: z.string(),
  filter: FilterGroupApiSchema.nullable().optional(),
  sort: z.array(SortEntryApi).optional(),
  visibleColumns: z.array(z.string()).nullable().optional(),
  columnWidths: z.record(z.string(), z.number()).nullable().optional(),
  timezone: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type SavedView = z.infer<typeof SavedViewSchema>

const ListViewsResponse = z.object({ views: z.array(SavedViewSchema) })
const ViewEnvelope = z.object({ view: SavedViewSchema })

export interface SaveViewPayload {
  connectionId: string
  tableName: string
  name: string
  filter?: FilterGroup | null
  sort?: SortEntry[]
  visibleColumns?: string[] | null
  columnWidths?: Record<string, number> | null
  timezone?: string | null
}

export function listViews(
  params: { connectionId?: string; tableName?: string } = {},
  signal?: AbortSignal,
) {
  const qs = new URLSearchParams()
  if (params.connectionId) qs.set('connectionId', params.connectionId)
  if (params.tableName) qs.set('tableName', params.tableName)
  const q = qs.toString()
  return api(`/api/views${q ? '?' + q : ''}`, ListViewsResponse, { signal })
}

export async function createView(payload: SaveViewPayload): Promise<SavedView> {
  return (await postJson('/api/views', payload, ViewEnvelope)).view
}

export async function updateView(
  id: string,
  patch: Partial<SaveViewPayload>,
): Promise<SavedView> {
  return (await postJson(`/api/views/${encodeURIComponent(id)}`, patch, ViewEnvelope, 'PUT')).view
}

export function deleteView(id: string): Promise<void> {
  return del(`/api/views/${encodeURIComponent(id)}`)
}

// ---- Saved queries -------------------------------------------------------------

const SavedQuerySchema = z.object({
  id: z.string(),
  connectionId: z.string(),
  name: z.string(),
  sql: z.string(),
  description: z.string().nullable().optional(),
  folder: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(),
  // Postman-style `{{variable}}` default values (see lib/sqlTemplate.ts).
  variables: z.record(z.string(), z.string()).nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type SavedQuery = z.infer<typeof SavedQuerySchema>

const ListSavedQueriesResponse = z.object({ savedQueries: z.array(SavedQuerySchema) })
const SavedQueryEnvelope = z.object({ savedQuery: SavedQuerySchema })
const ImportSavedQueriesResponse = z.object({
  savedQueries: z.array(SavedQuerySchema),
  count: z.number(),
})

export interface SaveQueryPayload {
  connectionId: string
  name: string
  sql: string
  description?: string | null
  folder?: string | null
  tags?: string[]
  variables?: Record<string, string> | null
}

/** A single saved query as it travels through export/import JSON. */
export type SaveQueryImport = Omit<SaveQueryPayload, 'connectionId'>

export function listSavedQueries(connectionId: string, signal?: AbortSignal) {
  const qs = new URLSearchParams({ connectionId })
  return api(`/api/saved-queries?${qs.toString()}`, ListSavedQueriesResponse, { signal })
}

export async function createSavedQuery(payload: SaveQueryPayload): Promise<SavedQuery> {
  const { savedQuery } = await postJson('/api/saved-queries', payload, SavedQueryEnvelope)
  return savedQuery
}

export async function updateSavedQuery(
  id: string,
  patch: Partial<SaveQueryPayload>,
): Promise<SavedQuery> {
  const { savedQuery } = await postJson(
    `/api/saved-queries/${encodeURIComponent(id)}`,
    patch,
    SavedQueryEnvelope,
    'PUT',
  )
  return savedQuery
}

export function deleteSavedQuery(id: string): Promise<void> {
  return del(`/api/saved-queries/${encodeURIComponent(id)}`)
}

export async function importSavedQueries(
  connectionId: string,
  savedQueries: SaveQueryImport[],
): Promise<SavedQuery[]> {
  const res = await postJson(
    '/api/saved-queries/import',
    { connectionId, savedQueries },
    ImportSavedQueriesResponse,
  )
  return res.savedQueries
}

// ---- Query history --------------------------------------------------------

const QueryHistoryEntrySchema = z.object({
  id: z.string(),
  connectionId: z.string(),
  sql: z.string(),
  durationMs: z.number().nullable().optional(),
  rowCount: z.number().nullable().optional(),
  success: z.boolean(),
  error: z.string().nullable().optional(),
  executedAt: z.string(),
})
export type QueryHistoryEntry = z.infer<typeof QueryHistoryEntrySchema>

const ListHistoryResponse = z.object({ entries: z.array(QueryHistoryEntrySchema) })
const ClearHistoryResponse = z.object({ cleared: z.boolean(), count: z.number() })

export interface AddHistoryPayload {
  connectionId: string
  sql: string
  durationMs?: number | null
  rowCount?: number | null
  success: boolean
  error?: string | null
}

export function listQueryHistory(
  connectionId: string,
  limit?: number,
  signal?: AbortSignal,
) {
  const qs = new URLSearchParams({ connectionId })
  if (limit) qs.set('limit', String(limit))
  return api(`/api/query-history?${qs.toString()}`, ListHistoryResponse, { signal })
}

export async function addQueryHistory(payload: AddHistoryPayload): Promise<void> {
  // Fire-and-forget from the caller's perspective; we still surface transport
  // errors so a caller that cares can `.catch()` them.
  await fetch('/api/query-history', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    credentials: 'same-origin',
  })
}

export function deleteQueryHistoryEntry(id: string): Promise<void> {
  return del(`/api/query-history/${encodeURIComponent(id)}`)
}

export async function clearQueryHistory(connectionId: string): Promise<number> {
  const qs = new URLSearchParams({ connectionId })
  return (await del(`/api/query-history?${qs.toString()}`, ClearHistoryResponse)).count
}

// ---- Inline row edit --------------------------------------------------------

const UpdateRowResponse = z.object({
  row: z.record(z.string(), z.unknown()),
})

export interface UpdateRowPayload {
  where: Record<string, unknown>
  set: Record<string, unknown>
}

export async function updateRow(
  connectionId: string,
  tableName: string,
  payload: UpdateRowPayload,
): Promise<Record<string, unknown>> {
  return (await postJson(
    `/api/tables/${encodeURIComponent(tableName)}/rows`,
    payload, UpdateRowResponse, 'PATCH', connectionId,
  )).row
}

// ---- Row insert -------------------------------------------------------------

const InsertRowResponse = z.object({
  row: z.record(z.string(), z.unknown()),
})

export interface InsertRowPayload {
  // Only the columns the user filled. Omitted columns take their DEFAULT;
  // an explicit `null` maps to SQL NULL.
  values: Record<string, unknown>
}

export async function insertRow(
  connectionId: string,
  tableName: string,
  payload: InsertRowPayload,
): Promise<Record<string, unknown>> {
  return (await postJson(
    `/api/tables/${encodeURIComponent(tableName)}/rows`,
    payload, InsertRowResponse, 'POST', connectionId,
  )).row
}

// ---- CSV import -------------------------------------------------------------

export type ImportMode = 'insert' | 'skip' | 'update'

export interface ImportPayload {
  /** Target columns, in order. */
  columns: string[]
  /** Each row's cells, aligned to `columns`. */
  rows: unknown[][]
  mode: ImportMode
  /** ON CONFLICT key columns — required when `mode` is 'update'. */
  conflictColumns?: string[]
  /** Blank cell → NULL. Default true server-side. */
  emptyAsNull?: boolean
  /** Count only, then roll back. */
  dryRun?: boolean
}

const ImportResultResponse = z.object({
  dryRun: z.boolean(),
  mode: z.enum(['insert', 'skip', 'update']),
  attempted: z.number(),
  inserted: z.number(),
  updated: z.number(),
  conflicts: z.number(),
  batches: z.number().optional(),
})
export type ImportResult = z.infer<typeof ImportResultResponse>

export function importTableData(
  connectionId: string,
  tableName: string,
  payload: ImportPayload,
): Promise<ImportResult> {
  return postJson(
    `/api/tables/${encodeURIComponent(tableName)}/import`,
    payload, ImportResultResponse, 'POST', connectionId,
  )
}

export function getTableData(
  connectionId: string,
  tableName: string,
  params: TableQueryParams = {},
  signal?: AbortSignal,
) {
  const qs = new URLSearchParams()
  if (params.page) qs.set('page', String(params.page))
  if (params.limit) qs.set('limit', String(params.limit))
  if (params.sort && params.sort.length > 0) {
    qs.set('sort', JSON.stringify(params.sort))
  }
  if (params.filter && params.filter.children.length > 0) {
    qs.set('filter', JSON.stringify(params.filter))
  }
  const query = qs.toString()
  return api(
    `/api/tables/${encodeURIComponent(tableName)}${query ? '?' + query : ''}`,
    TableDataResponse,
    { connectionId, signal },
  )
}

// ---- Per-column aggregations ------------------------------------------------

// `fn` is one of the AggFn values in lib/aggSql; kept as a string here to avoid
// a circular import (aggSql depends on this module for FilterGroup).
export interface AggItem {
  column: string
  fn: string
}

const AggregateResponse = z.object({
  results: z.array(
    z.object({
      column: z.string(),
      fn: z.string(),
      value: z.unknown(),
    }),
  ),
})
export type AggregateResult = z.infer<typeof AggregateResponse>

export function getAggregates(
  connectionId: string,
  tableName: string,
  params: { filter?: FilterGroup | null; aggs: AggItem[] },
  signal?: AbortSignal,
) {
  const qs = new URLSearchParams()
  if (params.filter && params.filter.children.length > 0) {
    qs.set('filter', JSON.stringify(params.filter))
  }
  qs.set('aggs', JSON.stringify(params.aggs))
  return api(
    `/api/tables/${encodeURIComponent(tableName)}/aggregate?${qs.toString()}`,
    AggregateResponse,
    { connectionId, signal },
  )
}

// ---- JSONB schema inference --------------------------------------------------

const JsonbPathSchema = z.object({
  path: z.string(),
  // Object-key chain for the `#>>` accessor; null when the path crosses an
  // array and so isn't directly filterable.
  accessor: z.array(z.string()).nullable(),
  types: z.array(z.string()),
  occurrences: z.number(),
  frequency: z.number(),
  sample: z.unknown(),
})
export type JsonbPath = z.infer<typeof JsonbPathSchema>

const JsonbSchemaResponse = z.object({
  column: z.string(),
  sampleSize: z.number(),
  sampledRows: z.number(),
  paths: z.array(JsonbPathSchema),
})
export type JsonbSchema = z.infer<typeof JsonbSchemaResponse>

export function getJsonbSchema(
  connectionId: string,
  tableName: string,
  column: string,
  sample = 500,
  signal?: AbortSignal,
) {
  const qs = new URLSearchParams({ column, sample: String(sample) })
  return api(
    `/api/tables/${encodeURIComponent(tableName)}/jsonb?${qs.toString()}`,
    JsonbSchemaResponse,
    { connectionId, signal },
  )
}

// ---- Live activity dashboard --------------------------------------------------

// Postgres bigint/numeric values (sizes, LSN lag, epoch seconds) arrive as
// strings through the driver, while int4 counts arrive as numbers. Accept
// either and let the UI coerce with Number() at the point of display.
const Numeric = z.union([z.number(), z.string()]).nullable()

const ActivitySessionSchema = z.object({
  pid: z.number(),
  usename: z.string().nullable(),
  application_name: z.string().nullable().optional(),
  client_addr: z.string().nullable().optional(),
  state: z.string().nullable(),
  wait_event_type: z.string().nullable().optional(),
  wait_event: z.string().nullable().optional(),
  backend_type: z.string().nullable().optional(),
  query: z.string().nullable(),
  backend_start: z.string().nullable().optional(),
  xact_start: z.string().nullable().optional(),
  query_start: z.string().nullable().optional(),
  state_change: z.string().nullable().optional(),
  age_seconds: Numeric.optional(),
  state_age_seconds: Numeric.optional(),
})
export type ActivitySession = z.infer<typeof ActivitySessionSchema>

const BlockingEntrySchema = z.object({
  blocked_pid: z.number(),
  blocked_user: z.string().nullable(),
  blocked_query: z.string().nullable(),
  wait_event_type: z.string().nullable().optional(),
  wait_event: z.string().nullable().optional(),
  blocking_pid: z.number(),
  blocking_user: z.string().nullable(),
  blocking_query: z.string().nullable(),
  blocking_state: z.string().nullable().optional(),
})
export type BlockingEntry = z.infer<typeof BlockingEntrySchema>

const ReplicationEntrySchema = z.object({
  pid: z.number(),
  usename: z.string().nullable().optional(),
  application_name: z.string().nullable().optional(),
  client_addr: z.string().nullable().optional(),
  state: z.string().nullable().optional(),
  sync_state: z.string().nullable().optional(),
  sent_lsn: z.string().nullable().optional(),
  replay_lsn: z.string().nullable().optional(),
  lag_bytes: Numeric.optional(),
  write_lag_seconds: Numeric.optional(),
  flush_lag_seconds: Numeric.optional(),
  replay_lag_seconds: Numeric.optional(),
})
export type ReplicationEntry = z.infer<typeof ReplicationEntrySchema>

const DatabaseSizeSchema = z
  .object({ name: z.string(), bytes: Numeric, pretty: z.string() })
  .nullable()
export type DatabaseSize = z.infer<typeof DatabaseSizeSchema>

const TableSizeSchema = z.object({
  name: z.string(),
  total_bytes: Numeric,
  table_bytes: Numeric,
  index_bytes: Numeric,
  total_pretty: z.string(),
})
export type TableSize = z.infer<typeof TableSizeSchema>

const SizesSchema = z.object({
  database: DatabaseSizeSchema,
  tables: z.array(TableSizeSchema),
})

const ConnectionStatsSchema = z.object({
  total: z.number(),
  active: z.number(),
  idle: z.number(),
  idle_in_transaction: z.number(),
  max: z.number().nullable(),
  reserved: z.number().nullable(),
  level: z.enum(['ok', 'warn']),
})
export type ConnectionStats = z.infer<typeof ConnectionStatsSchema>

// Every dashboard section is `{ data, error }` so one section failing (e.g.
// replication on a restricted role) renders as an inline warning, not a blank
// panel — mirrors getOverview() server-side.
export interface OpsSection<T> {
  data: T | null
  error: string | null
}
function section<T>(schema: z.ZodType<T>) {
  return z.object({ data: schema.nullable(), error: z.string().nullable() })
}

const OperationsOverviewSchema = z.object({
  activity: section(z.array(ActivitySessionSchema)),
  blocking: section(z.array(BlockingEntrySchema)),
  replication: section(z.array(ReplicationEntrySchema)),
  sizes: section(SizesSchema),
  connections: section(ConnectionStatsSchema),
})
export type OperationsOverview = z.infer<typeof OperationsOverviewSchema>

export function getOperationsOverview(connectionId: string, signal?: AbortSignal) {
  return api('/api/operations/overview', OperationsOverviewSchema, { connectionId, signal })
}

const BackendActionResponse = z.object({
  cancelled: z.boolean().optional(),
  terminated: z.boolean().optional(),
})

function backendAction(
  action: 'cancel' | 'terminate',
  connectionId: string,
  pid: number,
) {
  return postJson(`/api/operations/${action}`, { pid }, BackendActionResponse, 'POST', connectionId)
}

/** Cancel the running query on a backend (gentle — keeps the session). */
export function cancelBackend(connectionId: string, pid: number) {
  return backendAction('cancel', connectionId, pid)
}

/** Terminate a whole backend session (hard — drops the connection). */
export function terminateBackend(connectionId: string, pid: number) {
  return backendAction('terminate', connectionId, pid)
}

// ---- Slow query view -----------------------------------------------------------

// One pg_stat_statements aggregate. bigint counters (calls, rows, blocks)
// arrive as strings; the float8 `*_exec_time` values (milliseconds) arrive as
// numbers. `p95_exec_time_est` is derived server-side (mean + 1.6449·stddev,
// clamped) since pg_stat_statements stores no true percentiles.
// `queryid` is null and `hidden` true for a statement run by another role when
// this login lacks pg_read_all_stats: its timings are known, its text is not.
const SlowStatementSchema = z.object({
  queryid: z.string().nullable(),
  hidden: z.boolean().optional(),
  query: z.string().nullable(),
  calls: Numeric,
  total_exec_time: Numeric,
  mean_exec_time: Numeric,
  stddev_exec_time: Numeric,
  min_exec_time: Numeric,
  max_exec_time: Numeric,
  p95_exec_time_est: z.number().nullable(),
  rows: Numeric,
  shared_blks_hit: Numeric,
  shared_blks_read: Numeric,
  shared_blks_dirtied: Numeric.optional(),
  shared_blks_written: Numeric,
  local_blks_hit: Numeric.optional(),
  local_blks_read: Numeric.optional(),
  temp_blks_read: Numeric,
  temp_blks_written: Numeric,
})
export type SlowStatement = z.infer<typeof SlowStatementSchema>

// The list is a small state machine so the UI shows the enable prompt vs. the
// table without parsing error strings — mirrors getStatements() server-side.
const StatementsResponseSchema = z.object({
  status: z.enum(['ready', 'not_installed', 'not_loaded']),
  available: z.boolean(),
  ddl: z.string().optional(),
  statements: z.array(SlowStatementSchema),
})
export type StatementsResponse = z.infer<typeof StatementsResponseSchema>

// Sortable metrics. Mirrors the server-side allowlist.
export type StatementSort = 'total_exec_time' | 'mean_exec_time' | 'calls'

export function getSlowStatements(
  connectionId: string,
  sort: StatementSort,
  limit?: number,
  signal?: AbortSignal,
) {
  const params = new URLSearchParams({ sort })
  if (limit) params.set('limit', String(limit))
  return api(`/api/operations/statements?${params}`, StatementsResponseSchema, {
    connectionId,
    signal,
  })
}

const StatementActionResponse = z.object({
  reset: z.boolean().optional(),
  enabled: z.boolean().optional(),
  installed: z.boolean().optional(),
  available: z.boolean().optional(),
})
export type StatementActionResult = z.infer<typeof StatementActionResponse>

function statementsAction(action: 'enable' | 'reset', connectionId: string) {
  return postJson(`/api/operations/statements/${action}`, {},
    StatementActionResponse, 'POST', connectionId)
}

/** Create pg_stat_statements (idempotent; needs a privileged role). */
export function enableStatements(connectionId: string) {
  return statementsAction('enable', connectionId)
}

/** Discard all collected statistics (the "Reset stats" action). */
export function resetStatements(connectionId: string) {
  return statementsAction('reset', connectionId)
}

// ---- Index assistant -----------------------------------------------------------

// One removable index. `drop_ddl` is generated server-side (properly quoted)
// for the user to review and run in the editor — pglens never runs it directly.
const RemovableIndexSchema = z.object({
  index_name: z.string(),
  indexdef: z.string(),
  size_bytes: Numeric,
  size_pretty: z.string().nullable(),
  idx_scan: Numeric,
  drop_ddl: z.string(),
})
export type RemovableIndex = z.infer<typeof RemovableIndexSchema>

const UnusedIndexSchema = RemovableIndexSchema.extend({
  table_name: z.string(),
})
export type UnusedIndex = z.infer<typeof UnusedIndexSchema>

// A group of exactly-redundant indexes on one table: keep one, drop the rest.
const DuplicateGroupSchema = z.object({
  table_name: z.string(),
  indexes: z.array(RemovableIndexSchema),
})
export type DuplicateGroup = z.infer<typeof DuplicateGroupSchema>

// A table leaning on sequential scans — a missing-index candidate (columns are
// the user's call; see the server module note on hypopg).
const SeqScanTableSchema = z.object({
  table_name: z.string(),
  seq_scan: Numeric,
  seq_tup_read: Numeric,
  idx_scan: Numeric,
  n_live_tup: Numeric,
  size_bytes: Numeric,
  size_pretty: z.string().nullable(),
})
export type SeqScanTable = z.infer<typeof SeqScanTableSchema>

// Each section is `{ data, error }` so one failing (e.g. a role without stat
// visibility) renders inline, not as a blank page — mirrors getAdvice().
const IndexAdviceSchema = z.object({
  unused: section(z.array(UnusedIndexSchema)),
  duplicate: section(z.array(DuplicateGroupSchema)),
  seqScans: section(z.array(SeqScanTableSchema)),
})
export type IndexAdvice = z.infer<typeof IndexAdviceSchema>

export function getIndexAdvice(connectionId: string, signal?: AbortSignal) {
  return api('/api/operations/indexes', IndexAdviceSchema, { connectionId, signal })
}

// ---- Extensions panel -----------------------------------------------------------

const ExtensionSchema = z.object({
  name: z.string(),
  installedVersion: z.string().nullable(),
  defaultVersion: z.string().nullable(),
  comment: z.string().nullable(),
  installed: z.boolean(),
  popular: z.boolean(),
})
export type Extension = z.infer<typeof ExtensionSchema>

// `superuser` is advisory — trusted extensions install for non-superusers too.
const ExtensionsResponse = z.object({
  superuser: z.boolean(),
  extensions: z.array(ExtensionSchema),
})
export type ExtensionsResult = z.infer<typeof ExtensionsResponse>

export function listExtensions(connectionId: string, signal?: AbortSignal) {
  return api('/api/operations/extensions', ExtensionsResponse, { connectionId, signal })
}

const InstallExtensionResponse = z.object({
  installed: z.boolean(),
  installedVersion: z.string().nullable(),
})

/** CREATE EXTENSION IF NOT EXISTS (idempotent; usually needs a privileged role). */
export function installExtension(connectionId: string, name: string) {
  return postJson('/api/operations/extensions/install', { name },
    InstallExtensionResponse, 'POST', connectionId)
}

/** DROP EXTENSION IF EXISTS (RESTRICT — fails if other objects depend on it). */
export function dropExtension(connectionId: string, name: string) {
  return postJson('/api/operations/extensions/drop', { name },
    InstallExtensionResponse, 'POST', connectionId)
}

// ---- Schema diff & migration generator ------------------------------------------

// One generated migration statement. `destructive` (DROP / column-type change)
// is flagged so the UI can render it red; nothing is run for the user — the SQL
// goes to the editor behind the Run button, like the index assistant's DDL.
const MigrationStatementSchema = z.object({
  sql: z.string(),
  destructive: z.boolean(),
  kind: z.string(),
})
export type MigrationStatement = z.infer<typeof MigrationStatementSchema>

const MigrationSchema = z.object({
  statements: z.array(MigrationStatementSchema),
  hasDestructive: z.boolean(),
})
export type Migration = z.infer<typeof MigrationSchema>

const ColumnSnapshotSchema = z.object({
  name: z.string(),
  ordinal: z.number(),
  type: z.string(),
  notNull: z.boolean(),
  default: z.string().nullable(),
})
export type ColumnSnapshot = z.infer<typeof ColumnSnapshotSchema>

// An added/dropped constraint or index carries its name + Postgres-rendered def.
const NamedObjectSchema = z.object({
  name: z.string(),
  definition: z.string(),
  contype: z.string().optional(),
})
const NamedChangeSchema = z.object({
  name: z.string(),
  from: z.object({ definition: z.string(), contype: z.string().optional() }),
  to: z.object({ definition: z.string(), contype: z.string().optional() }),
})
const NamedDiffSchema = z.object({
  added: z.array(NamedObjectSchema),
  dropped: z.array(NamedObjectSchema),
  changed: z.array(NamedChangeSchema),
})

const TableChangeSchema = z.object({
  table: z.string(),
  columns: z.object({
    added: z.array(ColumnSnapshotSchema),
    dropped: z.array(ColumnSnapshotSchema),
    changed: z.array(z.object({
      name: z.string(),
      from: ColumnSnapshotSchema,
      to: ColumnSnapshotSchema,
    })),
  }),
  constraints: NamedDiffSchema,
  indexes: NamedDiffSchema,
})
export type TableChange = z.infer<typeof TableChangeSchema>

const SchemaDiffResponseSchema = z.object({
  source: z.object({ connectionId: z.string(), schema: z.string() }),
  target: z.object({ connectionId: z.string(), schema: z.string() }),
  diff: z.object({
    tables: z.object({ added: z.array(z.string()), dropped: z.array(z.string()) }),
    changed: z.array(TableChangeSchema),
  }),
  forward: MigrationSchema,
  backward: MigrationSchema,
})
export type SchemaDiffResponse = z.infer<typeof SchemaDiffResponseSchema>

export function getSchemaDiff(source: string, target: string, signal?: AbortSignal) {
  const qs = new URLSearchParams({ source, target })
  return api(`/api/schema-diff?${qs.toString()}`, SchemaDiffResponseSchema, { signal })
}

// ---- Visual ERD editor → DDL -----------------------------------------------
// The editor builds a list of structured ops; the server turns them into DDL
// (escaping identifiers) and flags destructive statements. Nothing runs — the
// SQL goes to the editor, like the schema-diff generator. `default: null` means
// DROP DEFAULT; omit it to leave the default alone.
export type SchemaEditOp =
  | { op: 'add_column'; table: string; column: { name: string; type: string; notNull?: boolean; default?: string } }
  | { op: 'alter_column'; table: string; name: string; rename?: string; type?: string; notNull?: boolean; default?: string | null }
  | { op: 'drop_column'; table: string; name: string }
  | { op: 'add_foreign_key'; table: string; column: string; refTable: string; refColumn: string; name?: string }
  | { op: 'drop_foreign_key'; table: string; name: string }

export function generateSchemaDdl(connectionId: string, ops: SchemaEditOp[]) {
  return postJson('/api/schema/ddl', { ops }, MigrationSchema, 'POST', connectionId)
}

// ---- AI mode — schema-aware NL→SQL ---------------------------

export type AiProvider = 'anthropic' | 'openai' | 'ollama'

const AiConfigSchema = z.object({
  // false when PGLENS_AI_DISABLED=1.
  available: z.boolean(),
  // true once the active provider is usable (key stored, or ollama).
  configured: z.boolean(),
  provider: z.enum(['anthropic', 'openai', 'ollama']),
  model: z.string(),
  allowWrites: z.boolean(),
  // Sample rows, column values and query history go to the model when true.
  shareData: z.boolean(),
  // Redaction rules: `table`, `table.column` or `*.column`.
  redact: z.array(z.string()),
  ollamaHost: z.string(),
})
export type AiConfig = z.infer<typeof AiConfigSchema>

export function getAiConfig(signal?: AbortSignal) {
  return api('/api/ai/config', AiConfigSchema, { signal })
}

export interface AiConfigPayload {
  // null/'' clears the active provider's stored key; omit to leave unchanged.
  apiKey?: string | null
  model?: string
  allowWrites?: boolean
  shareData?: boolean
  redact?: string[]
  provider?: AiProvider
  ollamaHost?: string
}

export function setAiConfig(payload: AiConfigPayload) {
  return postJson('/api/ai/config', payload, AiConfigSchema, 'PUT')
}

const NlSqlResponse = z.object({
  sql: z.string(),
  explanation: z.string(),
  // Set when the request is out of scope (not answerable with SQL); `sql` is
  // then empty. null on a normal answer.
  refusal: z.string().nullable(),
  readOnly: z.boolean(),
  // Postgres' message when the generated SQL failed to plan (hallucinated
  // column, etc.) and the repair attempt didn't fix it; null when it planned.
  validationError: z.string().nullable(),
  // Set when the model was unsure and guessed (e.g. "delivered" read as
  // 'shipped'); the SQL is still returned. Absent on refusals.
  assumption: z.string().nullable().optional(),
  // Who answered, how, and what left the machine — for the details row.
  meta: z
    .object({
      provider: z.string().nullable(),
      model: z.string().nullable(),
      requestedModel: z.string().nullable(),
      calls: z.array(
        z.object({
          reason: z.enum(['initial', 'fix_error', 'fix_zero_rows']),
          model: z.string().nullable().optional(),
          kept: z.boolean().optional(),
        }),
      ),
      latencyMs: z.number(),
      sent: z.object({
        tables: z.number().nullable(),
        totalTables: z.number().nullable(),
        sampledTables: z.array(z.string()),
        history: z.number(),
        filter: z.boolean(),
      }),
      hidden: z.object({ tables: z.array(z.string()), columns: z.array(z.string()) }),
    })
    .optional(),
  // Live row count from the server's read-only probe. 0 ⇒ the query is valid
  // but matches nothing right now; null ⇒ probe not applicable / timed out.
  rowCount: z.number().nullable(),
  // Token spend across all attempts (including any repair round-trip). Either
  // field is null when the provider didn't report it.
  usage: z.object({
    inputTokens: z.number().nullable(),
    outputTokens: z.number().nullable(),
  }),
})
export type NlSqlResult = z.infer<typeof NlSqlResponse>

export interface NlSqlOptions {
  /** Focused table for sample-row grounding. */
  table?: string
  /** JSON-encoded filter currently applied in the UI. */
  filter?: string
}

export function generateNlSql(
  connectionId: string,
  prompt: string,
  options: NlSqlOptions = {},
): Promise<NlSqlResult> {
  return postJson(
    '/api/ai/nl2sql',
    { prompt, table: options.table, filter: options.filter },
    NlSqlResponse,
    'POST',
    connectionId,
  )
}

// ---- Agent write proposals (pglens mcp) -------------------------------------------

const StatementResult = z.object({ command: z.string().nullable(), rowCount: z.number() })

const AgentProposalSchema = z.object({
  id: z.string(),
  connectionId: z.string(),
  connectionName: z.string().optional().nullable(),
  schema: z.string().optional(),
  sql: z.string(),
  reason: z.string(),
  status: z.enum(['pending', 'running', 'applied', 'failed', 'rejected']),
  createdAt: z.string(),
  decidedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  note: z.string().nullable().optional(),
  error: z.string().optional(),
  /** Failed only: true when the transaction is known to have rolled back. */
  rolledBack: z.boolean().optional(),
  results: z.array(StatementResult).optional(),
})
export type AgentProposal = z.infer<typeof AgentProposalSchema>

const AgentProposalsResponse = z.object({ proposals: z.array(AgentProposalSchema) })
const AgentProposalResponse = z.object({ proposal: AgentProposalSchema })

export function listAgentProposals(signal?: AbortSignal) {
  return api('/api/agent-proposals', AgentProposalsResponse, { signal })
}

/** Runs the proposal's SQL in one transaction on its connection. */
export function approveAgentProposal(id: string) {
  return postJson(`/api/agent-proposals/${id}/approve`, {}, AgentProposalResponse)
}

const RowEstimateSchema = z.object({ command: z.string(), table: z.string().nullable(), rows: z.number().nullable() })
export type RowEstimate = z.infer<typeof RowEstimateSchema>

const AgentPreviewResponse = z.object({
  /** Planner estimate per statement; rows is null where there is none (DDL, …). */
  estimates: z.array(RowEstimateSchema).nullable(),
  /** The planner rejected the SQL. */
  error: z.string().nullable(),
})

/** Planner row estimates for the proposal's writes. Plans only; runs nothing. */
export function previewAgentProposal(id: string) {
  return postJson(`/api/agent-proposals/${id}/preview`, {}, AgentPreviewResponse)
}

export function rejectAgentProposal(id: string, note?: string) {
  return postJson(`/api/agent-proposals/${id}/reject`, { note }, AgentProposalResponse)
}
