import { CodeValue } from '@/components/code-value'
import { DataTable } from '@/components/data-table'
import { ListFilterSelect } from '@/components/list-filter-select'
import { RowAction, RowActions } from '@/components/row-actions'
import {
  getListQueryState,
  ListPageShell,
  toPaginationState,
} from '@/components/shells/list-page-shell'
import { StatusBadge } from '@/components/status-badge'
import { TableSearchInput } from '@/components/table-search-input'
import { Badge } from '@/components/ui/badge'
import { useLinkedDetailDrawer } from '@/hooks/use-linked-detail-drawer'
import { useRouteKeywordPagination } from '@/hooks/use-list-pagination'
import { useListTable } from '@/hooks/use-list-table'
import { formatDateTime } from '@/lib/format-date'
import { orpc } from '@/lib/orpc'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { type AdminCellContext, type AdminColumnDef } from '@/lib/table'
import { m } from '@/paraglide/messages.js'
import { Tabs } from '@base-ui/react/tabs'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { FileDiff } from 'lucide-react'
import {
  createContext,
  startTransition,
  useContext,
  useLayoutEffect,
  useRef,
  ViewTransition,
  type ReactNode,
} from 'react'

import {
  LOGIN_LOG_EVENTS,
  LOGIN_LOG_STATUSES,
  type AuditLogSummary,
  type LoginLog,
  type LoginLogEvent,
  type LoginLogStatus,
} from '@verluma/contract'

import { AuditLogDetailDrawer } from './audit-log-detail-drawer'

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

export function AuditLogsPage() {
  const { filters, changeAuditTab } = useRouteKeywordPagination()
  const activeTab = filters.tab ?? 'operations'
  const activeButton = useRef<HTMLElement>(null)
  const focusTab = useRef<AuditTab | null>(null)
  // 两类列表会重新挂载工具栏。仅从页签切换时恢复焦点，直达链接不抢焦点。
  useLayoutEffect(() => {
    if (focusTab.current === activeTab) {
      activeButton.current?.focus({ preventScroll: true })
    }
    focusTab.current = null
  }, [activeTab])

  const tabBar = (
    <Tabs.List
      activateOnFocus
      aria-label={m.audit_logs_tab_aria()}
      className="border-border bg-muted/40 inline-flex h-9 gap-0.5 rounded-lg border p-0.5"
    >
      {AUDIT_TABS.map(({ value, label }) => (
        <Tabs.Tab
          key={value}
          value={value}
          ref={value === activeTab ? activeButton : undefined}
          className="focus-visible:ring-ring/50 text-muted-foreground hover:text-foreground data-active:bg-background data-active:text-foreground inline-flex items-center rounded-md px-3 text-sm font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-3 data-active:shadow-sm"
        >
          {label()}
        </Tabs.Tab>
      ))}
    </Tabs.List>
  )
  const Tab = activeTab === 'login' ? LoginLogsTab : OperationLogsTab
  return (
    <Tabs.Root
      value={activeTab}
      onValueChange={(tab: AuditTab) => {
        focusTab.current = tab
        changeAuditTab(tab)
      }}
      className="flex min-h-0 flex-1 flex-col"
    >
      <Tabs.Panel value={activeTab} className="flex min-h-0 flex-1 flex-col" tabIndex={-1}>
        <Tab tabBar={tabBar} />
      </Tabs.Panel>
    </Tabs.Root>
  )
}

const AuditDrawerContext = createContext<{
  readonly sharedLogId: string | undefined
  readonly show: (log: AuditLogSummary) => void
} | null>(null)

// flexRender 按组件引用识别单元格，抽屉开关时保留同一行的 DOM 与按钮焦点。
function AuditTraceCell({ row }: AdminCellContext<AuditLogSummary, unknown>) {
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

function AuditDiffCell({ row }: AdminCellContext<AuditLogSummary, unknown>) {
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

function OperationLogsTab({ tabBar }: { tabBar: ReactNode }) {
  const { listPagination, keyword, changeKeyword, filters, changeFilters } =
    useRouteKeywordPagination()
  const listQuery = useQuery({
    ...orpc.auditLogs.list.queryOptions({
      input: {
        page: listPagination.page,
        pageSize: listPagination.pageSize,
        ...(keyword ? { keyword } : {}),
      },
    }),
    placeholderData: keepPreviousData,
  })

  const items = listQuery.data?.items ?? EMPTY_ARRAY
  const logDrawer = useLinkedDetailDrawer(items)
  const selectedLog = items.find((item) => item.id === logDrawer.id)
  const sharedLogId = logDrawer.drawerProps.open ? selectedLog?.id : undefined
  const columns: AdminColumnDef<AuditLogSummary>[] = [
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
      cell: AuditDiffCell,
    },
  ]

  const { table, display } = useListTable('audit-operations', {
    data: items,
    columns,
    getRowId: (row) => row.id,
  })

  return (
    <>
      <ListPageShell
        aiSearch={{
          pathname: '/system/audit-logs',
          filters,
          changeFilters,
          query: listQuery,
          blocked: logDrawer.drawerProps.open,
        }}
        onClearSearch={keyword ? () => changeKeyword('') : undefined}
        tableDisplay={display}
        filters={
          <>
            {tabBar}
            <TableSearchInput
              value={keyword}
              onChange={changeKeyword}
              placeholder={m.audit_logs_search_placeholder()}
            />
          </>
        }
        {...getListQueryState(listQuery, items.length)}
        pagination={toPaginationState(
          listQuery.data?.pagination,
          listPagination.page,
          listPagination.setPage,
          listPagination.handlePageSizeChange,
        )}
      >
        <AuditDrawerContext value={{ sharedLogId, show: logDrawer.show }}>
          <DataTable table={table} getRowProps={logDrawer.getRowProps} />
        </AuditDrawerContext>
      </ListPageShell>

      <AuditLogDetailDrawer
        logId={logDrawer.id}
        {...logDrawer.drawerProps}
        trace={
          selectedLog && (
            <>
              {m.audit_logs_trace_id_label()}
              {sharedLogId ? (
                // 切换记录时卸载旧转场，让原列表行重新使用对应名称。
                <ViewTransition
                  key={sharedLogId}
                  name={`audit-log-${sharedLogId}`}
                  default="none"
                  share="audit-log-trace"
                >
                  <code className="inline-block max-w-full wrap-anywhere tabular-nums">
                    {selectedLog.traceId}
                  </code>
                </ViewTransition>
              ) : (
                <code className="inline-block max-w-full wrap-anywhere tabular-nums">
                  {selectedLog.traceId}
                </code>
              )}
            </>
          )
        }
        keepMounted
      />
    </>
  )
}

function LoginLogsTab({ tabBar }: { tabBar: ReactNode }) {
  const { listPagination, keyword, changeKeyword, filters, changeFilters } =
    useRouteKeywordPagination()
  const { eventType, loginStatus: status } = filters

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

  const columns: AdminColumnDef<LoginLog>[] = [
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
  const { table, display } = useListTable('audit-logins', { data: items, columns })

  return (
    <ListPageShell
      aiSearch={{ pathname: '/system/audit-logs', filters, changeFilters, query: listQuery }}
      onClearSearch={
        keyword || eventType || status
          ? () =>
              changeFilters({ keyword: undefined, eventType: undefined, loginStatus: undefined })
          : undefined
      }
      tableDisplay={display}
      filters={
        <>
          {tabBar}
          <TableSearchInput
            value={keyword}
            onChange={changeKeyword}
            placeholder={m.audit_logs_login_search_placeholder()}
          />
          <ListFilterSelect<LoginLogEvent>
            value={eventType}
            onValueChange={(value) => {
              changeFilters({ eventType: value })
            }}
            options={getLoginEventOptions()}
            allLabel={m.audit_logs_login_all_events()}
          />
          <ListFilterSelect<LoginLogStatus>
            value={status}
            onValueChange={(value) => {
              changeFilters({ loginStatus: value })
            }}
            options={getLoginStatusOptions()}
            allLabel={m.audit_logs_login_all_results()}
          />
        </>
      }
      {...getListQueryState(listQuery, items.length)}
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
