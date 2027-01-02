import { ConfirmDialog } from '@/components/confirm-dialog'
import { DataTable } from '@/components/data-table'
import { ListEmptyState } from '@/components/list-empty-state'
import { ListFilterSelect } from '@/components/list-filter-select'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import { ListPaginationBar, toPaginationState } from '@/components/shells/list-page-shell'
import { ListTableDisplayControl } from '@/components/shells/list-table-display'
import { ResponsiveListToolbar } from '@/components/shells/responsive-list-toolbar'
import { TableSearchInput } from '@/components/table-search-input'
import { Button } from '@/components/ui/button'
import { useKeywordPagination } from '@/hooks/use-list-pagination'
import { useListTable } from '@/hooks/use-list-table'
import { formatDateTime } from '@/lib/format-date'
import type { AdminColumnDef } from '@/lib/table'
import { m } from '@/paraglide/messages.js'
import { authAccessKey, useAuthStore } from '@/stores/auth-store'
import { createStore, useSelector } from '@tanstack/react-store'
import { History, Trash2 } from 'lucide-react'
import { useState } from 'react'

const kinds = {
  search: m.context_engine_workspace_search,
  trace: m.context_engine_trace,
  compare: m.context_engine_compare_title,
  assessment: m.context_engine_workspace_assess,
  evaluation: m.context_engine_quality,
  replay: m.context_engine_replay,
}
export type RunSummary = {
  kind: keyof typeof kinds
  runId: string
  elapsedMs: number
  count?: number
}
export type RecordedRun = RunSummary & { at: string }

// 各页面离开即卸载，跨页只保留当前账号的运行摘要。
const runsStore = createStore<RecordedRun[]>([])
function clearRuns() {
  runsStore.setState(() => [])
}
const unsubscribe = useAuthStore.subscribe(({ auth }, previous) => {
  if (authAccessKey(auth.user) !== authAccessKey(previous.auth.user)) {
    clearRuns()
  }
})
if (import.meta.hot) {
  import.meta.hot.dispose(unsubscribe)
}

export function recordRun({ runId, kind, count, elapsedMs }: RunSummary) {
  const at = new Date().toISOString()
  runsStore.setState((previous) => [
    { runId, kind, count, elapsedMs, at },
    ...previous.slice(0, 29),
  ])
}

export function HistoryButton({ historyLink }: { historyLink?: () => void }) {
  const [open, setOpen] = useState(false)
  const runs = useSelector(runsStore)
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <History />
        {m.context_engine_history()}
      </Button>
      <DetailDrawerShell
        open={open || !!historyLink}
        onOpenChange={(next) => {
          setOpen(next)
          if (!next) {
            historyLink?.()
          }
        }}
        title={m.context_engine_history()}
        description={m.context_engine_history_hint()}
        contentClassName="sm:max-w-4xl"
      >
        <RunHistory runs={runs} clear={clearRuns} />
      </DetailDrawerShell>
    </>
  )
}

export function RunHistory({ runs, clear }: { runs: RecordedRun[]; clear: () => void }) {
  const [kind, setKind] = useState<RunSummary['kind']>()
  const [confirming, setConfirming] = useState(false)
  const { keyword, changeKeyword, listPagination } = useKeywordPagination()
  const { page, pageSize } = listPagination
  const query = keyword.trim().toLowerCase()
  const filtered = runs.filter(
    (run) => (!kind || run.kind === kind) && run.runId.toLowerCase().includes(query),
  )
  const columns: AdminColumnDef<RecordedRun>[] = [
    {
      accessorKey: 'at',
      header: m.context_engine_run_time(),
      meta: { className: 'w-[168px] text-center' },
      cell: ({ row }) => (
        <time dateTime={row.original.at} className="text-muted-foreground text-xs tabular-nums">
          {formatDateTime(row.original.at)}
        </time>
      ),
    },
    {
      accessorKey: 'kind',
      header: m.context_engine_run_kind(),
      meta: { className: 'w-32 text-center' },
      cell: ({ row }) => kinds[row.original.kind](),
    },
    {
      accessorKey: 'runId',
      header: m.context_engine_run_ref(),
      cell: ({ row }) => (
        <code className="text-muted-foreground text-xs tabular-nums">{row.original.runId}</code>
      ),
    },
    {
      accessorKey: 'elapsedMs',
      header: m.context_engine_eval_duration(),
      meta: { className: 'w-32 text-end tabular-nums' },
      cell: ({ row }) => Math.round(row.original.elapsedMs) + ' ms',
    },
    {
      accessorKey: 'count',
      header: m.context_engine_run_count(),
      meta: { className: 'w-28 text-end tabular-nums' },
      cell: ({ row }) => row.original.count ?? '—',
    },
  ]
  const { table, display } = useListTable('context-history', {
    columns,
    data: filtered.slice((page - 1) * pageSize, page * pageSize),
  })
  function reset() {
    changeKeyword('')
    setKind(undefined)
  }
  return (
    <>
      <div className="@container/history space-y-4">
        <ResponsiveListToolbar
          filters={null}
          display={<ListTableDisplayControl display={display} />}
          search={
            <TableSearchInput
              className="@max-md/history:[&_input:placeholder-shown]:pe-3"
              value={keyword}
              onChange={changeKeyword}
              debounceMs={0}
              placeholder={m.context_engine_history_search()}
            />
          }
          inlineFilters={
            <ListFilterSelect
              className="min-w-28"
              allLabel={m.context_engine_history_types()}
              options={(Object.keys(kinds) as RunSummary['kind'][]).map((value) => ({
                value,
                label: kinds[value](),
              }))}
              value={kind}
              onValueChange={(value) => {
                setKind(value)
                listPagination.resetPage()
              }}
            />
          }
          actions={
            <Button
              variant="outline"
              size="lg"
              disabled={!runs.length}
              onClick={() => setConfirming(true)}
            >
              <Trash2 />
              {m.context_engine_clear()}
            </Button>
          }
        />
        <div
          data-slot="list-table-content"
          className="overflow-hidden rounded-xl border @max-md/history:[&_td]:px-2 @max-md/history:[&_th]:px-2"
        >
          <DataTable table={table} display={display} />
          {filtered.length ? (
            <ListPaginationBar
              isCardScroll={false}
              pagination={toPaginationState({ total: filtered.length, pageSize }, listPagination)}
            />
          ) : keyword || kind ? (
            <ListEmptyState illustration="search" title={m.list_no_match()}>
              <Button size="sm" variant="outline" onClick={reset}>
                {m.list_clear_search()}
              </Button>
            </ListEmptyState>
          ) : (
            <ListEmptyState title={m.context_engine_history_none()} />
          )}
        </div>
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={m.context_engine_history_clear()}
        desc={m.context_engine_history_clear_hint()}
        destructive
        confirmText={m.context_engine_clear()}
        handleConfirm={() => {
          clear()
          reset()
          setConfirming(false)
        }}
      />
    </>
  )
}
