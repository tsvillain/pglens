import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Bot, Check, Eye, RefreshCw, X } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/CopyButton'
import { Loading, Spinner } from '@/components/ui/spinner'
import {
  approveAgentProposal, listAgentProposals, previewAgentProposal, rejectAgentProposal, type AgentProposal, type RowEstimate,
} from '@/lib/api'
import { cn } from '@/lib/utils'

// ponytail: keyword match, so a string literal 'drop' also warns. It's a
// nudge to read carefully, not a gate.
const DESTRUCTIVE = /\b(drop|truncate|delete|alter)\b/i

export const AGENT_PROPOSALS_KEY = ['agent-proposals']

/** Shared by this page and the sidebar badge: one poll, one cache entry. */
export function useAgentProposals() {
  return useQuery({
    queryKey: AGENT_PROPOSALS_KEY,
    queryFn: ({ signal }) => listAgentProposals(signal),
    refetchInterval: 3000,
  })
}

function ago(iso: string) {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return new Date(iso).toLocaleDateString()
}

function Sql({ sql }: { sql: string }) {
  return (
    <div className="rounded-md border border-border bg-muted/40">
      <div className="flex justify-end border-b border-border px-1 py-0.5">
        <CopyButton text={sql} label="Copy SQL" />
      </div>
      <pre className="max-h-80 overflow-auto whitespace-pre-wrap px-4 py-3 font-mono text-xs leading-relaxed">{sql}</pre>
    </div>
  )
}

function summarize(results: { command: string | null; rowCount: number }[]) {
  return results.map((r) => `${r.command ?? 'statement'} ${r.rowCount}`).join(' · ')
}

function estimateText(e: RowEstimate) {
  if (e.rows === null) return `${e.command}: no estimate`
  return `${e.command} ~${e.rows.toLocaleString()} ${e.rows === 1 ? 'row' : 'rows'}${e.table ? ` in ${e.table}` : ''}`
}

function Where({ p }: { p: AgentProposal }) {
  return (
    <span className="text-xs text-muted-foreground">
      {p.connectionName ?? 'connection'} · {p.schema ?? 'public'} · {ago(p.createdAt)}
    </span>
  )
}

function PendingCard({ p }: { p: AgentProposal }) {
  const qc = useQueryClient()
  const [rejecting, setRejecting] = useState(false)
  const [note, setNote] = useState('')
  const refresh = () => qc.invalidateQueries({ queryKey: AGENT_PROPOSALS_KEY })

  const approve = useMutation({ mutationFn: () => approveAgentProposal(p.id), onSettled: refresh })
  const reject = useMutation({ mutationFn: () => rejectAgentProposal(p.id, note), onSettled: refresh })
  const preview = useMutation({ mutationFn: () => previewAgentProposal(p.id) })
  const busy = approve.isPending || reject.isPending || preview.isPending || p.status === 'running'
  const error = approve.error ?? reject.error ?? preview.error

  return (
    <li className="space-y-3 rounded-lg border border-border p-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <p className="text-sm">{p.reason}</p>
          <Where p={p} />
        </div>
        {p.status === 'running' && <Spinner aria-label="Running" />}
      </div>

      {DESTRUCTIVE.test(p.sql) && (
        <div className="flex items-center gap-2 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          Drops, deletes or alters objects. Read it before you run it.
        </div>
      )}

      <Sql sql={p.sql} />

      {preview.data && (
        <p className="text-xs text-muted-foreground">
          {preview.data.error
            ? <span className="text-destructive">Planner error: {preview.data.error}</span>
            : preview.data.estimates?.length
              ? `Planner estimate: ${preview.data.estimates.map(estimateText).join(' · ')}. An estimate, not a count.`
              : 'Nothing to estimate.'}
        </p>
      )}

      {error && (
        <p className="text-xs text-destructive">
          {error.message}
          {'hint' in error && error.hint ? ` ${error.hint as string}` : ''}
        </p>
      )}

      {rejecting ? (
        <div className="space-y-2">
          <textarea
            autoFocus
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={2000}
            rows={2}
            placeholder="Optional note for the agent: what to change"
            className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
          />
          <div className="flex gap-2">
            <Button size="sm" variant="destructive" disabled={busy} onClick={() => reject.mutate()}>
              {reject.isPending ? <Spinner aria-label="Rejecting" /> : <X className="h-3.5 w-3.5" />}
              Reject
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRejecting(false)}>Cancel</Button>
          </div>
        </div>
      ) : (
        <div className="flex gap-2">
          <Button size="sm" disabled={busy} onClick={() => approve.mutate()}>
            {approve.isPending ? <Spinner aria-label="Running" /> : <Check className="h-3.5 w-3.5" />}
            Approve and run
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => preview.mutate()}
            title="Asks the query planner. Runs nothing."
          >
            {preview.isPending ? <Spinner aria-label="Estimating" /> : <Eye className="h-3.5 w-3.5" />}
            Estimate rows
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => setRejecting(true)}>
            Reject…
          </Button>
        </div>
      )}
    </li>
  )
}

const BADGE: Record<string, string> = {
  applied: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400',
  failed: 'bg-destructive/15 text-destructive',
  rejected: 'bg-muted text-muted-foreground',
}

function HistoryRow({ p }: { p: AgentProposal }) {
  return (
    <li className="space-y-2 border-b border-border py-3 last:border-0">
      <div className="flex items-center gap-2">
        <span className={cn('rounded px-1.5 py-0.5 text-[11px] font-medium', BADGE[p.status])}>{p.status}</span>
        <span className="min-w-0 flex-1 truncate text-sm">{p.reason}</span>
        <Where p={p} />
      </div>
      <p className="text-xs text-muted-foreground">
        {p.status === 'applied' && p.results && summarize(p.results)}
        {p.status === 'failed' && (p.rolledBack
          ? `Rolled back: ${p.error}`
          : `Failed: ${p.error}. Not confirmed as rolled back; check the database before retrying.`)}
        {p.status === 'rejected' && (p.note ? `Note: ${p.note}` : 'No note')}
      </p>
      <details>
        <summary className="cursor-pointer text-xs text-muted-foreground">SQL</summary>
        <div className="mt-2"><Sql sql={p.sql} /></div>
      </details>
    </li>
  )
}

export function AgentRequests() {
  const q = useAgentProposals()
  const all = q.data?.proposals ?? []
  const open = all.filter((p) => p.status === 'pending' || p.status === 'running')
  const done = all.filter((p) => p.status !== 'pending' && p.status !== 'running')

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex items-center justify-between border-b border-border px-6 py-3">
        <div>
          <h1 className="text-lg font-semibold">Agent requests</h1>
          <p className="text-xs text-muted-foreground">
            Writes proposed by coding agents through <code className="font-mono">pglens mcp</code>. Nothing runs until you approve it.
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={() => q.refetch()} disabled={q.isFetching} title="Refresh">
          {q.isFetching ? <Spinner aria-label="Refreshing" /> : <RefreshCw className="h-3.5 w-3.5" />}
          Refresh
        </Button>
      </header>

      <div className="min-h-0 flex-1 space-y-8 overflow-auto px-6 py-4">
        {q.isLoading && <div className="py-10 text-center text-sm text-muted-foreground"><Loading>Loading…</Loading></div>}
        {q.error && <p className="text-sm text-destructive">{q.error.message}</p>}

        {q.data && all.length === 0 && (
          <div className="mx-auto max-w-lg space-y-3 py-10 text-sm text-muted-foreground">
            <Bot className="h-6 w-6" />
            <p className="text-foreground">No requests yet.</p>
            <p>Give your coding agent read-only access to a saved connection. When it needs to change data or schema, its SQL lands here for you to approve.</p>
            <pre className="rounded-md bg-muted px-3 py-2 font-mono text-xs text-foreground">claude mcp add pglens -- pglens mcp --connection &lt;name&gt;</pre>
          </div>
        )}

        {open.length > 0 && (
          <section className="space-y-3">
            <h2 className="text-sm font-medium">Waiting for you ({open.length})</h2>
            <ul className="space-y-3">{open.map((p) => <PendingCard key={p.id} p={p} />)}</ul>
          </section>
        )}

        {done.length > 0 && (
          <section>
            <h2 className="text-sm font-medium">History</h2>
            <ul>{done.map((p) => <HistoryRow key={p.id} p={p} />)}</ul>
          </section>
        )}
      </div>
    </div>
  )
}
