import { Can } from '@/components/can'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DataTable } from '@/components/data-table'
import { RowAction, RowActions } from '@/components/row-actions'
import { ListPageShell, toPaginationState } from '@/components/shells/list-page-shell'
import { StatusBadge, type StatusTone } from '@/components/status-badge'
import { TableSearchInput } from '@/components/table-search-input'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { Separator } from '@/components/ui/separator'
import { useDetailDrawer } from '@/hooks/use-detail-drawer'
import { useListPagination } from '@/hooks/use-list-pagination'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table'
import { Eye, Pencil, Pin, Plus, Send, Trash2, Undo2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

import { type Notice, type NoticeStatus, type NoticeType } from '@verluma/contract'

import { NoticeDetailDrawer } from './notice-detail-drawer'
import { NoticeFormDialog } from './notice-form-dialog'
import {
  NOTICE_STATUS_META,
  NOTICE_STATUS_OPTIONS,
  NOTICE_TARGET_SCOPE_META,
  NOTICE_TYPE_META,
  NOTICE_TYPE_OPTIONS,
} from './notice-meta'

const ALL_FILTER_VALUE = '__all__'

/** 公告发布状态语义：草稿中性、已发布完成、已撤回危险；与详情抽屉的 Badge 变体保持一致。 */
const NOTICE_STATUS_TONES: Record<NoticeStatus, StatusTone> = {
  draft: 'neutral',
  published: 'success',
  revoked: 'danger',
}

type PendingActionKind = 'publish' | 'revoke' | 'delete'

interface PendingAction {
  readonly kind: PendingActionKind
  readonly notice: Notice
}

const CONFIRM_META: Record<
  PendingActionKind,
  { readonly title: string; readonly confirmText: string }
> = {
  publish: { title: '确认发布公告', confirmText: '确认发布' },
  revoke: { title: '确认撤回公告', confirmText: '确认撤回' },
  delete: { title: '确认删除公告', confirmText: '确认删除' },
}

function describeConfirm(action: PendingAction): string {
  if (action.kind === 'publish') {
    return `发布后公告将对目标受众可见，确定发布「${action.notice.title}」吗？`
  }
  if (action.kind === 'revoke') {
    return `撤回后公告将不再对受众展示，确定撤回「${action.notice.title}」吗？`
  }
  return `删除后不可恢复，确定删除公告「${action.notice.title}」吗？`
}

/**
 * 系统公告管理页：列表筛选、新建 / 编辑草稿、发布 / 撤回 / 删除确认与详情抽屉。
 */
export function NoticesPage() {
  const queryClient = useQueryClient()
  const listPagination = useListPagination()
  const [keyword, setKeyword] = useState('')
  const [noticeType, setNoticeType] = useState<NoticeType | undefined>(undefined)
  const [status, setStatus] = useState<NoticeStatus | undefined>(undefined)
  const [formOpen, setFormOpen] = useState(false)
  const [editingNotice, setEditingNotice] = useState<Notice | null>(null)
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null)
  const detailDrawer = useDetailDrawer<Notice>()

  const listQuery = useQuery({
    ...orpc.notices.list.queryOptions({
      input: {
        page: listPagination.page,
        pageSize: listPagination.pageSize,
        keyword: keyword || undefined,
        noticeType,
        status,
      },
    }),
    placeholderData: keepPreviousData,
  })

  function refreshAfterMutation() {
    void queryClient.invalidateQueries({ queryKey: orpc.notices.list.key() })
    void queryClient.invalidateQueries({ queryKey: orpc.notifications.unreadSummary.key() })
    void queryClient.invalidateQueries({ queryKey: orpc.notifications.listNotices.key() })
  }

  const publishMutation = useMutation({
    mutationFn: (id: string) => orpcClient.notices.publish({ id }),
    onSuccess: () => {
      toast.success('公告已发布')
      setPendingAction(null)
      refreshAfterMutation()
    },
    onError: (err) => applyServerError(err),
  })

  const revokeMutation = useMutation({
    mutationFn: (id: string) => orpcClient.notices.revoke({ id }),
    onSuccess: () => {
      toast.success('公告已撤回')
      setPendingAction(null)
      refreshAfterMutation()
    },
    onError: (err) => applyServerError(err),
  })

  const removeMutation = useMutation({
    mutationFn: (id: string) => orpcClient.notices.remove({ id }),
    onSuccess: () => {
      toast.success('公告已删除')
      setPendingAction(null)
      refreshAfterMutation()
    },
    onError: (err) => applyServerError(err),
  })

  function openCreateDialog() {
    setEditingNotice(null)
    setFormOpen(true)
  }

  function openEditDialog(notice: Notice) {
    setEditingNotice(notice)
    setFormOpen(true)
  }

  function requestAction(kind: PendingActionKind, notice: Notice) {
    setPendingAction({ kind, notice })
  }

  function handleEditFromDetail(notice: Notice) {
    detailDrawer.onOpenChange(false)
    openEditDialog(notice)
  }

  function handlePublishFromDetail(notice: Notice) {
    detailDrawer.onOpenChange(false)
    requestAction('publish', notice)
  }

  function handleRevokeFromDetail(notice: Notice) {
    detailDrawer.onOpenChange(false)
    requestAction('revoke', notice)
  }

  const columns: ColumnDef<Notice>[] = [
    {
      accessorKey: 'title',
      header: '标题',
      meta: { className: 'min-w-56' },
      cell: ({ row }) => (
        <div className="flex min-w-0 items-center gap-1.5">
          {row.original.isPinned && (
            <Pin className="text-muted-foreground size-3.5 shrink-0" aria-label="置顶公告" />
          )}
          <span className="min-w-0 flex-1 truncate font-medium" title={row.original.title}>
            {row.original.title}
          </span>
        </div>
      ),
    },
    {
      accessorKey: 'noticeType',
      header: '公告类型',
      meta: { className: 'w-28 text-center' },
      cell: ({ row }) => {
        const meta = NOTICE_TYPE_META[row.original.noticeType]
        return <Badge variant={meta.badgeVariant}>{meta.label}</Badge>
      },
    },
    {
      accessorKey: 'status',
      header: '发布状态',
      meta: { className: 'w-28 text-center' },
      cell: ({ row }) => {
        const meta = NOTICE_STATUS_META[row.original.status]
        return (
          <StatusBadge tone={NOTICE_STATUS_TONES[row.original.status]}>{meta.label}</StatusBadge>
        )
      },
    },
    {
      accessorKey: 'targetScope',
      header: '受众范围',
      meta: { className: 'w-40 text-center' },
      cell: ({ row }) => {
        const meta = NOTICE_TARGET_SCOPE_META[row.original.targetScope]
        const count =
          row.original.targetScope === 'departments'
            ? row.original.targetDepartmentIds.length
            : row.original.targetScope === 'roles'
              ? row.original.targetRoleIds.length
              : 0
        return (
          <Badge variant="outline">
            {meta.label}
            {count > 0 ? `（${count}）` : ''}
          </Badge>
        )
      },
    },
    {
      accessorKey: 'readCount',
      header: '已读人数',
      meta: { className: 'w-24 text-end' },
      cell: ({ row }) => <span className="tabular-nums">{row.original.readCount}</span>,
    },
    {
      accessorKey: 'publishedAt',
      header: '发布时间',
      meta: { className: 'w-[168px] text-center' },
      cell: ({ row }) =>
        row.original.publishedAt ? (
          <time className="text-muted-foreground text-xs tabular-nums">
            {formatDateTime(row.original.publishedAt)}
          </time>
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
    {
      id: 'actions',
      header: '操作',
      meta: { className: 'w-40 text-end' },
      cell: ({ row }) => (
        <RowActions>
          <RowAction label="查看" icon={Eye} onClick={() => detailDrawer.show(row.original)} />
          <Can permission="notice:write">
            {row.original.status === 'draft' && (
              <>
                <RowAction
                  label="编辑"
                  icon={Pencil}
                  onClick={() => openEditDialog(row.original)}
                />
                <RowAction
                  label="发布"
                  icon={Send}
                  onClick={() => requestAction('publish', row.original)}
                />
                <Separator orientation="vertical" className="mx-0.5 h-4" />
                <RowAction
                  label="删除"
                  icon={Trash2}
                  tone="destructive"
                  onClick={() => requestAction('delete', row.original)}
                />
              </>
            )}
            {row.original.status === 'published' && (
              <RowAction
                label="撤回"
                icon={Undo2}
                onClick={() => requestAction('revoke', row.original)}
              />
            )}
            {row.original.status === 'revoked' && (
              <>
                <Separator orientation="vertical" className="mx-0.5 h-4" />
                <RowAction
                  label="删除"
                  icon={Trash2}
                  tone="destructive"
                  onClick={() => requestAction('delete', row.original)}
                />
              </>
            )}
          </Can>
        </RowActions>
      ),
    },
  ]

  const items = listQuery.data?.items ?? EMPTY_ARRAY
  const table = useReactTable({ data: items, columns, getCoreRowModel: getCoreRowModel() })

  const isActionPending =
    publishMutation.isPending || revokeMutation.isPending || removeMutation.isPending
  const confirmMeta = pendingAction ? CONFIRM_META[pendingAction.kind] : null

  return (
    <>
      <ListPageShell
        actions={
          <Can permission="notice:write">
            <Button onClick={openCreateDialog}>
              <Plus className="size-4" />
              新建公告
            </Button>
          </Can>
        }
        filters={
          <>
            <TableSearchInput
              value={keyword}
              onChange={(value) => {
                setKeyword(value)
                listPagination.resetPage()
              }}
              placeholder="搜索公告标题或正文..."
            />
            <Combobox
              value={noticeType ?? ALL_FILTER_VALUE}
              onValueChange={(value) => {
                setNoticeType(value === ALL_FILTER_VALUE ? undefined : (value as NoticeType))
                listPagination.resetPage()
              }}
              options={[
                { value: ALL_FILTER_VALUE, label: '全部类型' },
                ...NOTICE_TYPE_OPTIONS.map((option) => ({
                  value: option.value,
                  label: option.label,
                })),
              ]}
              aria-label="按公告类型筛选"
              className="min-w-32"
            />
            <Combobox
              value={status ?? ALL_FILTER_VALUE}
              onValueChange={(value) => {
                setStatus(value === ALL_FILTER_VALUE ? undefined : (value as NoticeStatus))
                listPagination.resetPage()
              }}
              options={[
                { value: ALL_FILTER_VALUE, label: '全部状态' },
                ...NOTICE_STATUS_OPTIONS.map((option) => ({
                  value: option.value,
                  label: option.label,
                })),
              ]}
              aria-label="按公告状态筛选"
              className="min-w-32"
            />
          </>
        }
        isLoading={listQuery.isLoading}
        isRefreshing={listQuery.isFetching && !listQuery.isLoading}
        isError={listQuery.isError}
        onRetry={() => void listQuery.refetch()}
        isEmpty={!listQuery.isLoading && items.length === 0}
        emptyTitle="暂无公告"
        emptyDescription="当前筛选条件下没有匹配的系统公告，可尝试调整筛选条件或新建公告。"
        pagination={toPaginationState(
          listQuery.data?.pagination,
          listPagination.page,
          listPagination.setPage,
          listPagination.handlePageSizeChange,
        )}
      >
        <DataTable table={table} />
      </ListPageShell>

      <NoticeFormDialog open={formOpen} onOpenChange={setFormOpen} notice={editingNotice} />

      <NoticeDetailDrawer
        open={detailDrawer.open}
        onOpenChange={detailDrawer.onOpenChange}
        onOpenChangeComplete={detailDrawer.onOpenChangeComplete}
        notice={detailDrawer.selected}
        onEdit={handleEditFromDetail}
        onPublish={handlePublishFromDetail}
        onRevoke={handleRevokeFromDetail}
      />

      <ConfirmDialog
        open={pendingAction !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingAction(null)
          }
        }}
        destructive={pendingAction?.kind === 'delete'}
        title={confirmMeta?.title ?? '确认操作'}
        desc={pendingAction ? describeConfirm(pendingAction) : ''}
        confirmText={confirmMeta?.confirmText}
        isLoading={isActionPending}
        handleConfirm={() => {
          if (!pendingAction) {
            return
          }
          const id = pendingAction.notice.id
          if (pendingAction.kind === 'publish') {
            publishMutation.mutate(id)
          } else if (pendingAction.kind === 'revoke') {
            revokeMutation.mutate(id)
          } else {
            removeMutation.mutate(id)
          }
        }}
      />
    </>
  )
}
