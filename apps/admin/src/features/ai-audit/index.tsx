import {
  approvalLabels,
  approvalTones,
  executionTones,
  executionLabels,
  riskLabels,
} from '@/components/ai-elements/execution-labels'
import { HiddenHistory } from '@/components/ai-elements/tool'
import { getToolLabel } from '@/components/ai-elements/tool-result-cards'
import { Can } from '@/components/can'
import { DataTable } from '@/components/data-table'
import { ListFilterSelect } from '@/components/list-filter-select'
import { RowAction, RowActions } from '@/components/row-actions'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import {
  getListQueryState,
  ListPageShell,
  toPaginationState,
} from '@/components/shells/list-page-shell'
import { StatusBadge } from '@/components/status-badge'
import { TableSearchInput } from '@/components/table-search-input'
import { Badge } from '@/components/ui/badge'
import { buttonVariants } from '@/components/ui/button'
import { AuditLogDetailDrawer } from '@/features/system/audit-logs/audit-log-detail-drawer'
import { useDetailDrawer } from '@/hooks/use-detail-drawer'
import { useKeywordPagination } from '@/hooks/use-list-pagination'
import { useListTable } from '@/hooks/use-list-table'
import { useListPagination } from '@/hooks/use-pagination'
import { formatDateTime } from '@/lib/format-date'
import { orpc } from '@/lib/orpc'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { type AdminColumnDef } from '@/lib/table'
import { m } from '@/paraglide/messages.js'
import { authAccessKey, useAuthStore } from '@/stores/auth-store'
import { Tabs } from '@base-ui/react/tabs'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { Link, useNavigate, useSearch } from '@tanstack/react-router'
import { FileSearch } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import type { z } from 'zod'

import {
  AI_APPROVAL_STATUSES,
  AI_CONVERSATION_STATUSES,
  AI_TOOL_EXECUTION_STATUSES,
  AI_TOOL_RISK_TIERS,
  UuidSchema,
  type ListAiAuditConversationsOutputSchema,
  type ListAiAuditConversationsInput,
  type ListAiAuditToolExecutionsInput,
} from '@verluma/contract'

import { AuditExecutionCard, AuditLogLinks, type AuditExecution } from './audit-execution'
import { ConversationReplay } from './conversation-replay'

type AuditConversation = z.infer<typeof ListAiAuditConversationsOutputSchema>['items'][number]
type AuditFilters = Pick<
  ListAiAuditToolExecutionsInput,
  'riskTier' | 'approvalStatus' | 'executionStatus'
>

const conversationLabels: Record<AuditConversation['status'], () => string> = {
  active: m.ai_audit_conversation_active,
  archived: m.ai_audit_conversation_archived,
}

export function AiAuditPage() {
  const access = useAuthStore(({ auth }) => authAccessKey(auth.user))
  return (
    <Can permission="ai:audit:read">
      <AiAuditViews key={access} />
    </Can>
  )
}

function AiAuditViews() {
  const search = useSearch({ from: '/_authenticated/audit/ai', shouldThrow: false })
  const navigate = useNavigate({ from: '/audit/ai' })
  const tab = search?.tab ?? 'conversations'
  const log = useDetailDrawer<string>()
  const logDrawer = (
    <AuditLogDetailDrawer
      logId={log.selected ?? undefined}
      open={log.open}
      onOpenChange={log.onOpenChange}
      onOpenChangeComplete={log.onOpenChangeComplete}
      showAiSource={false}
    />
  )
  const toolbar = (
    <Tabs.List
      aria-label={m.nav_ai_audit()}
      className="bg-muted/60 inline-flex h-9 max-w-full gap-1 rounded-lg p-1"
    >
      <Tabs.Tab
        value="conversations"
        className="text-muted-foreground data-active:bg-background data-active:text-foreground inline-flex items-center rounded-md px-3 text-sm font-medium data-active:shadow-sm"
      >
        {m.ai_audit_tab_conversations()}
      </Tabs.Tab>
      <Tabs.Tab
        value="tools"
        className="text-muted-foreground data-active:bg-background data-active:text-foreground inline-flex items-center rounded-md px-3 text-sm font-medium data-active:shadow-sm"
      >
        {m.ai_audit_tab_tools()}
      </Tabs.Tab>
    </Tabs.List>
  )

  return (
    <>
      <Tabs.Root
        value={tab}
        onValueChange={(value) =>
          void navigate({ search: { tab: value === 'tools' ? 'tools' : undefined } })
        }
        className="flex min-h-0 flex-1 flex-col"
      >
        <Tabs.Panel value={tab} className="flex min-h-0 flex-1 flex-col">
          {tab === 'tools' ? (
            <ToolsTab
              toolbar={toolbar}
              onOpenLog={log.show}
              logDrawer={search?.conversationId ? null : logDrawer}
            />
          ) : (
            <ConversationsTab
              toolbar={toolbar}
              onOpen={(conversationId) => void navigate({ search: { conversationId } })}
            />
          )}
        </Tabs.Panel>
      </Tabs.Root>
      {search?.conversationId ? (
        <ConversationReplay
          key={search.conversationId}
          conversationId={search.conversationId}
          executionId={search.executionId}
          auditLogId={search.auditLogId}
          onClose={() => void navigate({ search: { tab: search.tab }, replace: true })}
          onOpenLog={log.show}
        >
          {logDrawer}
        </ConversationReplay>
      ) : (
        tab === 'conversations' && logDrawer
      )}
    </>
  )
}

function ConversationsTab({
  toolbar,
  onOpen,
}: {
  readonly toolbar: ReactNode
  readonly onOpen: (id: string) => void
}) {
  const { listPagination, keyword, changeKeyword } = useKeywordPagination()
  const [status, setStatus] = useState<ListAiAuditConversationsInput['status']>()
  const { page, pageSize, setPage, resetPage, handlePageSizeChange } = listPagination
  const query = useQuery({
    ...orpc.ai.listAuditConversations.queryOptions({
      input: { page, pageSize, keyword: keyword.trim() || undefined, status },
    }),
    placeholderData: keepPreviousData,
  })
  const items = query.data?.items ?? EMPTY_ARRAY
  const columns: AdminColumnDef<AuditConversation>[] = [
    {
      accessorKey: 'title',
      header: m.ai_audit_conversation_title(),
      meta: { className: 'min-w-40' },
    },
    {
      accessorKey: 'userId',
      header: m.ai_audit_actor_id(),
      cell: ({ row }) => <code className="text-xs tabular-nums">{row.original.userId}</code>,
    },
    {
      accessorKey: 'departmentId',
      header: m.ai_audit_department_id(),
      cell: ({ row }) => (
        <code className="text-xs tabular-nums">{row.original.departmentId ?? '—'}</code>
      ),
    },
    {
      accessorKey: 'status',
      header: m.ai_tool_field_status(),
      cell: ({ row }) => (
        <StatusBadge tone={row.original.status === 'active' ? 'success' : 'neutral'}>
          {conversationLabels[row.original.status]()}
        </StatusBadge>
      ),
    },
    {
      accessorKey: 'lastMessageAt',
      header: m.ai_audit_last_message(),
      meta: { className: 'w-44' },
      cell: ({ row }) => (
        <time className="text-xs tabular-nums">{formatDateTime(row.original.lastMessageAt)}</time>
      ),
    },
    {
      id: 'actions',
      header: m.ai_audit_replay(),
      cell: ({ row }) => (
        <RowActions>
          <RowAction
            label={m.ai_audit_replay()}
            icon={FileSearch}
            onClick={() => onOpen(row.original.id)}
          />
        </RowActions>
      ),
    },
  ]
  const { table, display } = useListTable('ai-audit-conversations', {
    data: items,
    columns,
    getRowId: (row) => row.id,
  })

  return (
    <ListPageShell
      tableDisplay={display}
      filters={
        <>
          {toolbar}
          <TableSearchInput
            value={keyword}
            onChange={changeKeyword}
            placeholder={m.ai_audit_search_conversations()}
          />
          <ListFilterSelect
            value={status}
            onValueChange={(value) => {
              setStatus(value)
              resetPage()
            }}
            options={AI_CONVERSATION_STATUSES.map((value) => ({
              value,
              label: conversationLabels[value](),
            }))}
            allLabel={m.ai_audit_all_conversations()}
          />
        </>
      }
      {...getListQueryState(query, items.length)}
      pagination={toPaginationState(query.data?.pagination, page, setPage, handlePageSizeChange)}
    >
      <DataTable table={table} />
    </ListPageShell>
  )
}

function ToolsTab({
  toolbar,
  onOpenLog,
  logDrawer,
}: {
  readonly toolbar: ReactNode
  readonly onOpenLog: (id: string) => void
  readonly logDrawer: ReactNode
}) {
  const { page, pageSize, setPage, resetPage, handlePageSizeChange } = useListPagination()
  const [toolName, setToolName] = useState('')
  const [auditLogId, setAuditLogId] = useState('')
  const [filters, setFilters] = useState<AuditFilters>({})
  const [executionId, setExecutionId] = useState<string | null>(null)
  const exactId = UuidSchema.safeParse(auditLogId.trim()).data
  const invalidId = Boolean(auditLogId.trim() && !exactId)
  const query = useQuery({
    ...orpc.ai.listAuditToolExecutions.queryOptions({
      input: {
        page,
        pageSize,
        toolName: toolName.trim().slice(0, 128) || undefined,
        auditLogId: exactId,
        ...filters,
      },
    }),
    refetchOnWindowFocus: 'always',
  })
  const items = query.isError ? EMPTY_ARRAY : (query.data?.items ?? EMPTY_ARRAY)
  const tool =
    query.isSuccess && query.fetchStatus === 'idle'
      ? items.find((item) => item.visibility === 'visible' && item.id === executionId)
      : undefined
  useEffect(() => {
    if (query.fetchStatus === 'idle' && !tool) {
      setExecutionId(null)
    }
  }, [query.fetchStatus, tool])

  function filter<K extends keyof AuditFilters>(key: K, value: AuditFilters[K]) {
    setFilters((previous) => ({ ...previous, [key]: value }))
    resetPage()
  }

  const columns: AdminColumnDef<AuditExecution>[] = [
    {
      id: 'toolName',
      header: m.ai_tools(),
      meta: { className: 'min-w-44' },
      cell: ({ row }) =>
        row.original.visibility === 'visible' ? (
          <>
            <span className="block">{getToolLabel(row.original.toolName)}</span>
            <code className="text-muted-foreground text-xs">{row.original.toolName}</code>
          </>
        ) : (
          <HiddenHistory />
        ),
    },
    {
      id: 'risk',
      header: m.ai_audit_risk(),
      cell: ({ row }) =>
        row.original.visibility === 'visible' && (
          <Badge variant="outline">{riskLabels[row.original.riskTier]()}</Badge>
        ),
    },
    {
      id: 'approval',
      header: m.ai_audit_approval_status(),
      cell: ({ row }) =>
        row.original.visibility === 'visible' && (
          <StatusBadge tone={approvalTones[row.original.approvalStatus]}>
            {approvalLabels[row.original.approvalStatus]()}
          </StatusBadge>
        ),
    },
    {
      id: 'execution',
      header: m.ai_audit_execution_status(),
      cell: ({ row }) =>
        row.original.visibility === 'visible' && (
          <StatusBadge tone={executionTones[row.original.executionStatus]}>
            {executionLabels[row.original.executionStatus]()}
          </StatusBadge>
        ),
    },
    {
      id: 'time',
      header: m.ai_audit_created_at(),
      cell: ({ row }) =>
        row.original.visibility === 'visible' && (
          <time className="text-xs tabular-nums">{formatDateTime(row.original.createdAt)}</time>
        ),
    },
    {
      id: 'auditLogs',
      header: m.ai_audit_related_logs(),
      cell: ({ row }) =>
        row.original.visibility === 'visible' && (
          <AuditLogLinks ids={row.original.auditLogIds} onOpen={onOpenLog} />
        ),
    },
    {
      id: 'actions',
      header: m.ai_audit_tool_detail(),
      cell: ({ row }) => {
        const item = row.original
        return (
          item.visibility === 'visible' && (
            <RowActions>
              <RowAction
                label={m.ai_audit_tool_detail()}
                icon={FileSearch}
                onClick={() => setExecutionId(item.id)}
              />
            </RowActions>
          )
        )
      },
    },
  ]
  const { table, display } = useListTable('ai-audit-tools', {
    data: items,
    columns,
    getRowId: (row, index) => (row.visibility === 'visible' ? row.id : String(index)),
  })

  return (
    <>
      <ListPageShell
        tableDisplay={display}
        filters={
          <>
            {toolbar}
            <TableSearchInput
              value={toolName}
              onChange={(value) => {
                setToolName(value)
                resetPage()
              }}
              placeholder={m.ai_audit_search_tool()}
            />
            <ListFilterSelect
              value={filters.approvalStatus}
              onValueChange={(value) => filter('approvalStatus', value)}
              allLabel={m.ai_audit_all_approvals()}
              options={AI_APPROVAL_STATUSES.map((value) => ({
                value,
                label: approvalLabels[value](),
              }))}
            />
          </>
        }
        filterPanel={
          <>
            <Can permission="audit:read">
              <div>
                <TableSearchInput
                  value={auditLogId}
                  onChange={(value) => {
                    setAuditLogId(value)
                    resetPage()
                  }}
                  placeholder={m.ai_audit_search_log_id()}
                  className="sm:w-full"
                />
                {invalidId && (
                  <p role="status" className="text-muted-foreground mt-1 text-xs">
                    {m.ai_audit_log_id_invalid()}
                  </p>
                )}
              </div>
            </Can>
            <ListFilterSelect
              value={filters.riskTier}
              onValueChange={(value) => filter('riskTier', value)}
              allLabel={m.ai_audit_all_risks()}
              options={AI_TOOL_RISK_TIERS.map((value) => ({ value, label: riskLabels[value]() }))}
              className="w-full"
            />
            <ListFilterSelect
              value={filters.executionStatus}
              onValueChange={(value) => filter('executionStatus', value)}
              allLabel={m.ai_audit_all_executions()}
              options={AI_TOOL_EXECUTION_STATUSES.map((value) => ({
                value,
                label: executionLabels[value](),
              }))}
              className="w-full"
            />
          </>
        }
        filterCount={
          Number(Boolean(auditLogId)) +
          Number(Boolean(filters.riskTier)) +
          Number(Boolean(filters.executionStatus))
        }
        onResetFilters={() => {
          setAuditLogId('')
          setFilters(({ approvalStatus }) => ({ approvalStatus }))
          resetPage()
        }}
        {...getListQueryState(query, items.length)}
        pagination={toPaginationState(query.data?.pagination, page, setPage, handlePageSizeChange)}
      >
        <DataTable table={table} />
      </ListPageShell>
      <DetailDrawerShell
        open={executionId !== null}
        onOpenChange={(open) => {
          if (!open) {
            setExecutionId(null)
          }
        }}
        title={m.ai_audit_tool_detail()}
        footer={
          tool?.visibility === 'visible' && (
            <Link
              className={buttonVariants({ variant: 'outline' })}
              to="/audit/ai"
              search={{ conversationId: tool.conversationId }}
              onClick={() => setExecutionId(null)}
            >
              {m.ai_audit_replay()}
            </Link>
          )
        }
      >
        {tool?.visibility === 'visible' && (
          <AuditExecutionCard execution={tool} onOpenLog={onOpenLog} />
        )}
        {executionId !== null && logDrawer}
      </DetailDrawerShell>
      {executionId === null && logDrawer}
    </>
  )
}
