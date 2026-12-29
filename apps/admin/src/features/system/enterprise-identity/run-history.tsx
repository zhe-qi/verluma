import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { formatDateTime } from '@/lib/format-date'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useInfiniteQuery } from '@tanstack/react-query'
import { History, RefreshCw, RotateCcw } from 'lucide-react'
import { useState } from 'react'

import type { EnterpriseHistory } from '@verluma/contract'

import { RunStatus, SyncReport } from './sync-report'

export type Batch = EnterpriseHistory['items'][number]
const triggers = new Map([
  ['timer', m.enterprise_identity_timer()],
  ['stream', m.enterprise_identity_stream()],
  ['callback', m.enterprise_identity_callback()],
  ['unknown', m.enterprise_identity_unknown_trigger()],
  ['manual', m.enterprise_identity_reconcile()],
  ['preview', m.enterprise_identity_preview()],
  ['apply', m.enterprise_identity_apply()],
  ['resume', m.enterprise_identity_resume()],
])

export function RunHistory({
  id,
  disabled,
  onRestore,
  onResume,
  onReconcile,
}: {
  id: string
  disabled: boolean
  onRestore: (batch: Batch) => void
  onResume: (version: string) => void
  onReconcile?: (subjectId: string) => void
}) {
  const [expanded, setExpanded] = useState<string | null>(null)
  const history = useInfiniteQuery({
    ...orpc.enterpriseIdentity.history.infiniteOptions({
      input: (before: string | undefined) => ({ id, before }),
      initialPageParam: undefined,
      getNextPageParam: (page) => page.next ?? undefined,
    }),
    gcTime: 0,
  })
  const items = history.data?.pages.flatMap((page) => page.items) ?? []
  return (
    <Card className="min-w-0 gap-3 px-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 font-semibold">
          <History className="size-4" />
          {m.enterprise_identity_history()}
        </h2>
        <Button
          type="button"
          variant="outline"
          disabled={disabled || history.isFetching}
          onClick={() => void history.refetch()}
        >
          <RefreshCw />
          {m.enterprise_identity_refresh_history()}
        </Button>
      </div>
      {history.isPending && <p role="status">{m.common_loading()}</p>}
      {history.isError && (
        <p role="alert" className="text-destructive">
          {m.list_load_failed()}
        </p>
      )}
      {history.isSuccess && !items.length && (
        <p className="text-muted-foreground text-sm">{m.enterprise_identity_no_history()}</p>
      )}
      <div className="max-h-[60vh] min-w-0 divide-y overflow-auto overscroll-contain pe-1">
        {items.map((batch) => (
          <article key={batch.version} className="grid min-w-0 gap-2 py-3 text-sm tabular-nums">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-semibold">
                {m.enterprise_identity_version({ version: batch.version })}
              </h3>
              <RunStatus state={batch.state} />
              <span>{triggers.get(batch.trigger) ?? batch.trigger}</span>
              <span className="text-muted-foreground ms-auto text-xs">
                {formatDateTime(batch.createdAt)}
              </span>
            </div>
            {batch.mapping && (
              <p className="text-muted-foreground text-xs wrap-anywhere">
                {m.enterprise_identity_root_ids()} · {batch.mapping.roots.join(' / ')}
                <br />
                {m.enterprise_identity_draft_summary({
                  departments: batch.mapping.departments.length,
                  rules: batch.mapping.rules.length,
                })}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-muted-foreground me-auto">
                {m.enterprise_identity_progress({ done: batch.processed, total: batch.total })}
              </span>
              {batch.mapping && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={disabled}
                  onClick={() => onRestore(batch)}
                >
                  {m.enterprise_identity_restore()}
                </Button>
              )}
              {batch.resumable && (
                <Button
                  type="button"
                  size="sm"
                  disabled={disabled}
                  onClick={() => onResume(batch.version)}
                >
                  <RotateCcw />
                  {m.enterprise_identity_resume()}
                </Button>
              )}
            </div>
            {batch.reason && <p className="text-destructive wrap-anywhere">{batch.reason}</p>}
            {batch.summary.length > 0 && (
              <div className="min-w-0 space-y-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-expanded={batch.version === expanded}
                  onClick={() => setExpanded(batch.version === expanded ? null : batch.version)}
                >
                  {m.enterprise_identity_show_batch({ count: batch.summary.length })}
                </Button>
                {batch.version === expanded && (
                  <SyncReport
                    result={{ state: batch.state, summary: batch.summary }}
                    onReconcile={onReconcile}
                    disabled={disabled}
                  />
                )}
              </div>
            )}
          </article>
        ))}
      </div>
      {history.hasNextPage && (
        <Button
          type="button"
          variant="outline"
          disabled={history.isFetching}
          onClick={() => void history.fetchNextPage()}
        >
          {m.enterprise_identity_more_history()}
        </Button>
      )}
    </Card>
  )
}
