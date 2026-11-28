import { CodeValue } from '@/components/code-value'
import { DataTable } from '@/components/data-table'
import { ListFilterSelect } from '@/components/list-filter-select'
import { RowAction, RowActions } from '@/components/row-actions'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import { ListPageShell, toPaginationState } from '@/components/shells/list-page-shell'
import { StatusBadge } from '@/components/status-badge'
import { TableSearchInput } from '@/components/table-search-input'
import { Badge } from '@/components/ui/badge'
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from '@/components/ui/code-block'
import { useDetailDrawer } from '@/hooks/use-detail-drawer'
import { useListPagination } from '@/hooks/use-list-pagination'
import { formatDateTime } from '@/lib/format-date'
import { orpc } from '@/lib/orpc'
import { computeSnapshotDiff } from '@/lib/snapshot-diff'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import {
  getCoreRowModel,
  useReactTable,
  type CellContext,
  type ColumnDef,
} from '@tanstack/react-table'
import { FileDiff } from 'lucide-react'
import { createContext, startTransition, useContext, useState, ViewTransition } from 'react'

import {
  LOGIN_LOG_EVENTS,
  LOGIN_LOG_STATUSES,
  type AuditLog,
  type LoginLog,
  type LoginLogEvent,
  type LoginLogStatus,
} from '@verluma/contract'

const LOGIN_EVENT_LABELS: Record<LoginLogEvent, () => string> = {
  login_success: m.audit_logs_event_login_success,
  login_failed: m.audit_logs_event_login_failed,
  account_disabled: m.audit_logs_event_account_disabled,
  account_locked: m.audit_logs_event_account_locked,
  session_revoked: m.audit_logs_event_session_revoked,
  logout: m.audit_logs_event_logout,
}

function getLoginEventOptions() {
  return LOGIN_LOG_EVENTS.map((value) => ({
    value,
    label: LOGIN_EVENT_LABELS[value](),
  }))
}

const LOGIN_STATUS_LABELS: Record<LoginLogStatus, () => string> = {
  success: m.audit_logs_status_success,
  failed: m.audit_logs_status_failed,
}

function getLoginStatusOptions() {
  return LOGIN_LOG_STATUSES.map((value) => ({
    value,
    label: LOGIN_STATUS_LABELS[value](),
  }))
}

type AuditTab = 'operations' | 'login'

const AUDIT_TABS: ReadonlyArray<{ readonly value: AuditTab; readonly label: () => string }> = [
  { value: 'operations', label: m.audit_logs_tab_operations },
  { value: 'login', label: m.audit_logs_tab_login },
]

interface AuditTabsProps {
  readonly activeTab: AuditTab
  readonly onTabChange: (tab: AuditTab) => void
}

/** 操作日志 / 登录日志的分段切换控件，保持与列表卡片同处一行。 */
function AuditTabs({ activeTab, onTabChange }: AuditTabsProps) {
  return (
    <div
      role="tablist"
      aria-label={m.audit_logs_tab_aria()}
      className="border-border bg-muted/40 inline-flex items-center gap-0.5 rounded-lg border p-0.5"
    >
      {AUDIT_TABS.map((tab) => (
        <button
          key={tab.value}
          type="button"
          role="tab"
          aria-selected={activeTab === tab.value}
          onClick={() => onTabChange(tab.value)}
          className={cn(
            'focus-visible:ring-ring/50 rounded-md px-3 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-3',
            activeTab === tab.value
              ? 'bg-background text-foreground shadow-sm'
              : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {tab.label()}
        </button>
      ))}
    </div>
  )
}

export function AuditLogsPage() {
  const [activeTab, setActiveTab] = useState<AuditTab>('operations')

  return activeTab === 'login' ? (
    <LoginLogsTab activeTab={activeTab} onTabChange={setActiveTab} />
  ) : (
    <OperationLogsTab activeTab={activeTab} onTabChange={setActiveTab} />
  )
}

const AuditDrawerContext = createContext<{
  readonly sharedLogId: string | undefined
  readonly show: (log: AuditLog) => void
} | null>(null)

// flexRender 按组件引用识别单元格，抽屉开关时保留同一行的 DOM 与按钮焦点。
function AuditTraceCell({ row }: CellContext<AuditLog, unknown>) {
  const drawer = useContext(AuditDrawerContext)
  const { id, traceId } = row.original
  const label = (
    <code className="text-muted-foreground inline-block text-xs tabular-nums">{traceId}</code>
  )
  return drawer?.sharedLogId === id ? (
    label
  ) : (
    <ViewTransition name={`audit-log-${id}`} default="none" share="audit-log-trace">
      {label}
    </ViewTransition>
  )
}

function AuditDiffCell({ row }: CellContext<AuditLog, unknown>) {
  const drawer = useContext(AuditDrawerContext)
  return (
    <RowActions>
      <RowAction
        label={m.audit_logs_view_diff()}
        icon={FileDiff}
        onClick={() => startTransition(() => drawer?.show(row.original))}
      />
    </RowActions>
  )
}

function OperationLogsTab({ activeTab, onTabChange }: AuditTabsProps) {
  const listPagination = useListPagination()
  const [keyword, setKeyword] = useState('')
  const logDrawer = useDetailDrawer<AuditLog>()
  const selectedLog = logDrawer.selected
  const sharedLogId = logDrawer.open ? selectedLog?.id : undefined
  const snapshotDiff = selectedLog
    ? computeSnapshotDiff(selectedLog.beforeSnapshot, selectedLog.afterSnapshot)
    : undefined

  const listQuery = useQuery({
    ...orpc.auditLogs.list.queryOptions({
      input: {
        page: listPagination.page,
        pageSize: listPagination.pageSize,
        keyword: keyword || undefined,
      },
    }),
    placeholderData: keepPreviousData,
  })

  const columns: ColumnDef<AuditLog>[] = [
    {
      accessorKey: 'createdAt',
      header: m.audit_logs_col_operated_at(),
      meta: { className: 'w-[168px] text-center' },
      cell: ({ row }) => (
        <time className="text-muted-foreground text-xs tabular-nums">
          {formatDateTime(row.original.createdAt)}
        </time>
      ),
    },
    { accessorKey: 'actorName', header: m.audit_logs_col_actor(), meta: { className: 'w-40' } },
    {
      accessorKey: 'action',
      header: m.audit_logs_col_action(),
      meta: { className: 'w-32 text-center' },
      cell: ({ row }) => <Badge variant="outline">{row.original.action}</Badge>,
    },
    {
      accessorKey: 'resourceType',
      header: m.audit_logs_col_resource_type(),
      meta: { className: 'w-40' },
      cell: ({ row }) => <CodeValue>{row.original.resourceType}</CodeValue>,
    },
    {
      accessorKey: 'traceId',
      header: m.audit_logs_col_trace_id(),
      meta: { className: 'min-w-56' },
      cell: AuditTraceCell,
    },
    {
      id: 'actions',
      header: m.audit_logs_col_snapshot(),
      meta: { className: 'w-28 text-end' },
      cell: AuditDiffCell,
    },
  ]

  const items = listQuery.data?.items ?? EMPTY_ARRAY
  const table = useReactTable({
    data: items,
    columns,
    getRowId: (row) => row.id,
    getCoreRowModel: getCoreRowModel(),
  })

  return (
    <>
      <ListPageShell
        filters={
          <>
            <AuditTabs activeTab={activeTab} onTabChange={onTabChange} />
            <TableSearchInput
              value={keyword}
              onChange={(value) => {
                setKeyword(value)
                listPagination.resetPage()
              }}
              placeholder={m.audit_logs_search_placeholder()}
            />
          </>
        }
        isLoading={listQuery.isLoading}
        isRefreshing={listQuery.isFetching && !listQuery.isLoading}
        isError={listQuery.isError}
        onRetry={() => void listQuery.refetch()}
        isEmpty={!listQuery.isLoading && items.length === 0}
        pagination={toPaginationState(
          listQuery.data?.pagination,
          listPagination.page,
          listPagination.setPage,
          listPagination.handlePageSizeChange,
        )}
      >
        <AuditDrawerContext value={{ sharedLogId, show: logDrawer.show }}>
          <DataTable table={table} />
        </AuditDrawerContext>
      </ListPageShell>

      <DetailDrawerShell
        open={logDrawer.open}
        onOpenChange={(open) => startTransition(() => logDrawer.onOpenChange(open))}
        onOpenChangeComplete={logDrawer.onOpenChangeComplete}
        contentClassName="sm:max-w-5xl"
        title={m.audit_logs_drawer_title()}
        keepMounted
        description={
          selectedLog && (
            <>
              {m.audit_logs_trace_id_label()}
              {sharedLogId ? (
                <ViewTransition
                  name={`audit-log-${sharedLogId}`}
                  default="none"
                  share="audit-log-trace"
                >
                  <code className="inline-block tabular-nums">{selectedLog.traceId}</code>
                </ViewTransition>
              ) : (
                <code className="inline-block tabular-nums">{selectedLog.traceId}</code>
              )}
            </>
          )
        }
      >
        {selectedLog && snapshotDiff && (
          <div className="space-y-5">
            <dl className="border-border bg-muted/30 grid grid-cols-2 gap-y-2 rounded-lg border p-3 text-xs">
              <dt className="text-muted-foreground">{m.audit_logs_detail_actor()}</dt>
              <dd className="font-medium">{selectedLog.actorName}</dd>
              <dt className="text-muted-foreground">{m.audit_logs_detail_action_resource()}</dt>
              <dd className="font-mono">
                {selectedLog.action} · {selectedLog.resourceType}
              </dd>
              <dt className="text-muted-foreground">{m.audit_logs_detail_resource_id()}</dt>
              <dd className="font-mono tabular-nums">{selectedLog.resourceId ?? '—'}</dd>
              <dt className="text-muted-foreground">{m.audit_logs_detail_source_ip()}</dt>
              <dd className="font-mono tabular-nums">{selectedLog.ipAddress ?? '—'}</dd>
            </dl>

            <div className="text-muted-foreground text-xs">
              {snapshotDiff.removedCount === 0 && snapshotDiff.addedCount === 0
                ? m.audit_logs_diff_identical()
                : m.audit_logs_diff_summary({
                    removed: snapshotDiff.removedCount,
                    added: snapshotDiff.addedCount,
                  })}
            </div>

            <div className="grid gap-4 lg:grid-cols-2">
              <CodeBlock>
                <CodeBlockHeader>
                  <CodeBlockTitle>{m.audit_logs_before()}</CodeBlockTitle>
                  <CodeBlockActions>
                    <CodeBlockCopyButton value={snapshotDiff.beforeText} />
                  </CodeBlockActions>
                </CodeBlockHeader>
                <CodeBlockContent lineNumbers wrap className="max-h-96">
                  {snapshotDiff.before.map((line, index) => (
                    <CodeBlockLine key={index} variant={line.changed ? 'removed' : 'default'}>
                      {line.text}
                    </CodeBlockLine>
                  ))}
                </CodeBlockContent>
              </CodeBlock>
              <CodeBlock>
                <CodeBlockHeader>
                  <CodeBlockTitle>{m.audit_logs_after()}</CodeBlockTitle>
                  <CodeBlockActions>
                    <CodeBlockCopyButton value={snapshotDiff.afterText} />
                  </CodeBlockActions>
                </CodeBlockHeader>
                <CodeBlockContent lineNumbers wrap className="max-h-96">
                  {snapshotDiff.after.map((line, index) => (
                    <CodeBlockLine key={index} variant={line.changed ? 'added' : 'default'}>
                      {line.text}
                    </CodeBlockLine>
                  ))}
                </CodeBlockContent>
              </CodeBlock>
            </div>
          </div>
        )}
      </DetailDrawerShell>
    </>
  )
}

function LoginLogsTab({ activeTab, onTabChange }: AuditTabsProps) {
  const listPagination = useListPagination()
  const [keyword, setKeyword] = useState('')
  const [eventType, setEventType] = useState<LoginLogEvent | undefined>(undefined)
  const [status, setStatus] = useState<LoginLogStatus | undefined>(undefined)

  const listQuery = useQuery({
    ...orpc.auditLogs.listLoginLogs.queryOptions({
      input: {
        page: listPagination.page,
        pageSize: listPagination.pageSize,
        keyword: keyword || undefined,
        eventType,
        status,
      },
    }),
    placeholderData: keepPreviousData,
  })

  const columns: ColumnDef<LoginLog>[] = [
    {
      accessorKey: 'username',
      header: m.audit_logs_login_col_account(),
      meta: { className: 'w-40' },
      cell: ({ row }) =>
        row.original.username ? (
          <CodeValue>{row.original.username}</CodeValue>
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
    {
      accessorKey: 'userName',
      header: m.audit_logs_login_col_user_name(),
      meta: { className: 'w-32' },
      cell: ({ row }) => row.original.userName ?? '—',
    },
    {
      accessorKey: 'eventType',
      header: m.audit_logs_login_col_event(),
      meta: { className: 'w-32 text-center' },
      cell: ({ row }) => (
        <Badge variant={row.original.eventType === 'login_success' ? 'secondary' : 'outline'}>
          {LOGIN_EVENT_LABELS[row.original.eventType]()}
        </Badge>
      ),
    },
    {
      accessorKey: 'status',
      header: m.audit_logs_login_col_result(),
      meta: { className: 'w-24 text-center' },
      cell: ({ row }) => (
        <StatusBadge tone={row.original.status === 'success' ? 'success' : 'danger'}>
          {LOGIN_STATUS_LABELS[row.original.status]()}
        </StatusBadge>
      ),
    },
    {
      accessorKey: 'failureReason',
      header: m.audit_logs_login_col_failure_reason(),
      cell: ({ row }) =>
        row.original.failureReason ? (
          <span className="block w-full truncate" title={row.original.failureReason}>
            {row.original.failureReason}
          </span>
        ) : (
          '—'
        ),
    },
    {
      accessorKey: 'ipAddress',
      header: m.audit_logs_login_col_ip(),
      meta: { className: 'w-36' },
      cell: ({ row }) =>
        row.original.ipAddress ? (
          <CodeValue>{row.original.ipAddress}</CodeValue>
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
    {
      accessorKey: 'userAgent',
      header: m.audit_logs_login_col_user_agent(),
      meta: { className: 'w-64' },
      cell: ({ row }) =>
        row.original.userAgent ? (
          <span
            className="text-muted-foreground block max-w-56 truncate text-xs"
            title={row.original.userAgent}
          >
            {row.original.userAgent}
          </span>
        ) : (
          '—'
        ),
    },
    {
      accessorKey: 'traceId',
      header: m.audit_logs_login_col_trace_id(),
      meta: { className: 'w-56' },
      cell: ({ row }) => (
        <code className="text-muted-foreground text-xs tabular-nums">{row.original.traceId}</code>
      ),
    },
    {
      accessorKey: 'createdAt',
      header: m.audit_logs_login_col_time(),
      meta: { className: 'w-[168px] text-center' },
      cell: ({ row }) => (
        <time className="text-muted-foreground text-xs tabular-nums">
          {formatDateTime(row.original.createdAt)}
        </time>
      ),
    },
  ]

  const items = listQuery.data?.items ?? EMPTY_ARRAY
  const table = useReactTable({ data: items, columns, getCoreRowModel: getCoreRowModel() })

  return (
    <ListPageShell
      filters={
        <>
          <AuditTabs activeTab={activeTab} onTabChange={onTabChange} />
          <TableSearchInput
            value={keyword}
            onChange={(value) => {
              setKeyword(value)
              listPagination.resetPage()
            }}
            placeholder={m.audit_logs_login_search_placeholder()}
          />
          <ListFilterSelect<LoginLogEvent>
            value={eventType}
            onValueChange={(value) => {
              setEventType(value)
              listPagination.resetPage()
            }}
            options={getLoginEventOptions()}
            allLabel={m.audit_logs_login_all_events()}
          />
          <ListFilterSelect<LoginLogStatus>
            value={status}
            onValueChange={(value) => {
              setStatus(value)
              listPagination.resetPage()
            }}
            options={getLoginStatusOptions()}
            allLabel={m.audit_logs_login_all_results()}
          />
        </>
      }
      isLoading={listQuery.isLoading}
      isRefreshing={listQuery.isFetching && !listQuery.isLoading}
      isError={listQuery.isError}
      onRetry={() => void listQuery.refetch()}
      isEmpty={!listQuery.isLoading && items.length === 0}
      emptyTitle={m.audit_logs_login_empty_title()}
      emptyDescription={m.audit_logs_login_empty_description()}
      pagination={toPaginationState(
        listQuery.data?.pagination,
        listPagination.page,
        listPagination.setPage,
        listPagination.handlePageSizeChange,
      )}
    >
      <DataTable table={table} />
    </ListPageShell>
  )
}
