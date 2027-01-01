import { useAiFormRun, useAiListSearch, useAiPageSelection } from '@/app/modules/ai.gen'
import { submitBusinessApproval } from '@/app/modules/approvals.gen'
import { useExternalNoticeHandoff } from '@/app/modules/external-notices.gen'
import { canUseOptionalAction, Can } from '@/components/can'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DataTable } from '@/components/data-table'
import { RowActionList } from '@/components/row-actions'
import {
  getListQueryState,
  ListPageShell,
  toPaginationState,
} from '@/components/shells/list-page-shell'
import { StatusBadge } from '@/components/status-badge'
import { TableSearchInput } from '@/components/table-search-input'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Combobox } from '@/components/ui/combobox'
import type { SavedForm } from '@/config/ai-form'
import { useLinkedDetailDrawer } from '@/hooks/use-linked-detail-drawer'
import { useRouteKeywordPagination } from '@/hooks/use-list-pagination'
import { useListTable } from '@/hooks/use-list-table'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { invalidateNoticeQueries } from '@/lib/notice-query'
import { orpc, orpcClient } from '@/lib/orpc'
import { updateSelectedIds } from '@/lib/selected-ids'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { type AdminColumnDef } from '@/lib/table'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import {
  keepPreviousData,
  noop,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { Eye, Pencil, Pin, Plus, Send, Trash2, Undo2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'

import {
  CreateNoticeBaseSchema,
  type Notice,
  type NoticeSummary,
  type NoticeDetail,
  type NoticeStatus,
  type NoticeType,
} from '@verluma/contract'

import { NoticeDetailDrawer } from './notice-detail-drawer'
import {
  NoticeFormDialog,
  type NoticeDraftEdit,
  type NoticeDraftSubmission,
} from './notice-form-dialog'
import {
  NOTICE_STATUS_META,
  NOTICE_TARGET_SCOPE_META,
  NOTICE_TYPE_META,
  getNoticeStatusOptions,
  getNoticeTypeOptions,
} from './notice-meta'

const ALL_FILTER_VALUE = '__all__'
const draftFields = CreateNoticeBaseSchema.pick({ title: true, content: true }).strict()

type PendingActionKind = 'submit' | 'publish' | 'revoke' | 'delete'

type PublishAction =
  | { kind: 'publish'; notice: NoticeDetail }
  | { kind: 'submit'; notice: NoticeSummary }

type PendingAction = PublishAction | { kind: 'revoke' | 'delete'; notice: NoticeSummary }

const CONFIRM_META: Record<
  PendingActionKind,
  { readonly title: () => string; readonly confirmText: () => string }
> = {
  submit: { title: m.approvals_start_confirm, confirmText: m.approvals_start_confirm },
  publish: {
    title: m.notices_confirm_publish_title,
    confirmText: m.notices_confirm_publish_action,
  },
  revoke: { title: m.notices_confirm_revoke_title, confirmText: m.notices_confirm_revoke_action },
  delete: { title: m.notices_confirm_delete_title, confirmText: m.notices_confirm_delete_action },
}

function describeConfirm(action: PendingAction): string {
  if (action.kind === 'submit') {
    return m.notices_confirm_submit_desc({ title: action.notice.title })
  }
  if (action.kind === 'publish') {
    return m.notices_confirm_publish_desc({ title: action.notice.title })
  }
  if (action.kind === 'revoke') {
    return m.notices_confirm_revoke_desc({ title: action.notice.title })
  }
  return m.notices_confirm_delete_desc({ title: action.notice.title })
}

/**
 * 系统公告管理页：列表筛选、新建 / 编辑草稿、发布 / 撤回 / 删除确认与详情抽屉。
 */
export function NoticesPage() {
  const queryClient = useQueryClient()
  const user = useAuthStore((state) => state.auth.user)
  const canUseAi = canUseOptionalAction(user, 'ai:use')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  useAiPageSelection('/system/notices', canUseAi ? selectedIds : EMPTY_ARRAY)
  const { listPagination, keyword, changeKeyword, filters, changeFilters } =
    useRouteKeywordPagination()
  const { noticeType, noticeStatus: status } = filters
  useEffect(() => {
    setSelectedIds((selected) => (selected.length ? [] : selected))
  }, [keyword, noticeType, status, canUseAi])
  const [formOpen, setFormOpen] = useState(false)
  const [editingId, setEditingId] = useState<string>()
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null)

  const listQuery = useQuery({
    ...orpc.notices.list.queryOptions({
      input: {
        page: listPagination.page,
        pageSize: listPagination.pageSize,
        ...(keyword ? { keyword } : {}),
        ...(noticeType ? { noticeType } : {}),
        ...(status ? { status } : {}),
      },
    }),
    placeholderData: keepPreviousData,
  })

  const approvalRequired = listQuery.data?.approvalRequired
  const canPublish =
    Boolean(listQuery.data) && (!approvalRequired || canUseOptionalAction(user, 'approval:start'))
  const items = listQuery.data?.items ?? EMPTY_ARRAY
  const detailDrawer = useLinkedDetailDrawer(items)
  const [prefill, setPrefill] = useState<Pick<Notice, 'title' | 'content'>>()
  const [handoff, setHandoff] = useState<NoticeDraftEdit>()
  const blocked = formOpen || detailDrawer.drawerProps.open || pendingAction !== null
  useAiListSearch(
    '/system/notices',
    (keyword) => changeKeyword(keyword ?? ''),
    {
      keyword,
      noticeType,
      status,
    },
    listQuery,
    blocked,
  )

  useExternalNoticeHandoff(blocked, (edit) => {
    setHandoff(edit)
    setEditingId(undefined)
    setFormOpen(true)
  })
  const [ending, setEnding] = useState(false)
  const aiForm: { finish: (saved?: SavedForm) => void; notice?: NoticeDraftSubmission } =
    useAiFormRun('/system/notices', {
      required: ['notice:read', 'notice:write'],
      blocked,
      prepare: async (fields) => {
        const draft = draftFields.safeParse(fields)
        if (!draft.success) {
          return
        }
        await import('@/components/rich-text/rich-text-editor')
        return () => {
          setPrefill(draft.data)
          openCreateDialog()
          return true
        }
      },
    })
  // 从详情直接进入编辑时复用同一次查询。编辑期间禁止后台刷新覆盖尚未提交的正文。
  const noticeId = formOpen ? editingId : detailDrawer.id
  const detail = useQuery({
    ...orpc.notices.getById.queryOptions({ input: { id: noticeId ?? '' } }),
    enabled: Boolean(noticeId && (formOpen || detailDrawer.drawerProps.open)),
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  const notice = detail.isSuccess && !detail.isFetching ? detail.data : null

  const publishMutation = useMutation({
    mutationFn: async ({ kind, notice }: PublishAction) => {
      if (kind === 'submit') {
        await submitBusinessApproval(queryClient, 'notice.publish', notice.id)
      } else {
        await orpcClient.notices.publish({ id: notice.id, expectedVersion: notice.version })
      }
    },
    onSuccess: (_, action) => {
      toast.success(
        action.kind === 'submit' ? m.approvals_start_success() : m.notices_toast_published(),
      )
      setPendingAction(null)
      invalidateNoticeQueries(queryClient)
    },
    onError: (err, action) => {
      invalidateNoticeQueries(queryClient)
      setPendingAction(null)
      if (action.kind === 'publish') {
        openDetail(action.notice)
      }
      applyServerError(err)
    },
  })

  const revokeMutation = useMutation({
    mutationFn: (id: string) => orpcClient.notices.revoke({ id }),
    onSuccess: () => {
      toast.success(m.notices_toast_revoked())
      setPendingAction(null)
      invalidateNoticeQueries(queryClient)
    },
    onError: (err) => applyServerError(err),
  })

  const removeMutation = useMutation({
    mutationFn: (id: string) => orpcClient.notices.remove({ id }),
    onSuccess: (_, id) => {
      setSelectedIds((ids) => (ids.includes(id) ? ids.filter((selected) => selected !== id) : ids))
      toast.success(m.notices_toast_deleted())
      setPendingAction(null)
      invalidateNoticeQueries(queryClient)
    },
    onError: (err) => applyServerError(err),
  })

  function openCreateDialog() {
    setEditingId(undefined)
    setFormOpen(true)
  }

  // 富文本组件与详情请求并行加载，失败由懒加载边界处理。
  function openDetail(notice: NoticeSummary) {
    void import('@/components/rich-text/rich-text-content').then(noop, noop)
    detailDrawer.show(notice)
  }

  function openEditDialog(notice: NoticeSummary) {
    void import('@/components/rich-text/rich-text-editor').then(noop, noop)
    setEditingId(notice.id)
    setFormOpen(true)
  }

  function requestAction(kind: Exclude<PendingActionKind, 'publish'>, notice: NoticeSummary) {
    setPendingAction({ kind, notice })
  }

  function handleEditFromDetail(notice: NoticeSummary) {
    detailDrawer.drawerProps.onOpenChange(false)
    openEditDialog(notice)
  }

  function handlePublishFromDetail(notice: NoticeDetail) {
    detailDrawer.drawerProps.onOpenChange(false)
    setPendingAction(approvalRequired ? { kind: 'submit', notice } : { kind: 'publish', notice })
  }

  function handleRevokeFromDetail(notice: NoticeSummary) {
    detailDrawer.drawerProps.onOpenChange(false)
    requestAction('revoke', notice)
  }

  const pageIds = items.map(({ id }) => id)
  const columns: AdminColumnDef<NoticeSummary>[] = [
    ...(canUseAi
      ? [
          {
            id: 'select',
            header: () => (
              <Checkbox
                aria-label={m.ai_select_page()}
                indeterminate={
                  pageIds.some((id) => selectedIds.includes(id)) &&
                  pageIds.some((id) => !selectedIds.includes(id))
                }
                checked={pageIds.length > 0 && pageIds.every((id) => selectedIds.includes(id))}
                onCheckedChange={(checked) =>
                  setSelectedIds((ids) => updateSelectedIds(ids, pageIds, Boolean(checked)))
                }
              />
            ),
            meta: { className: 'w-10 text-center' },
            cell: ({ row }) => (
              <Checkbox
                aria-label={m.ai_select_row({ name: row.original.title })}
                checked={selectedIds.includes(row.original.id)}
                onCheckedChange={(checked) =>
                  setSelectedIds((ids) =>
                    updateSelectedIds(ids, [row.original.id], Boolean(checked)),
                  )
                }
              />
            ),
          } satisfies AdminColumnDef<NoticeSummary>,
        ]
      : []),
    {
      accessorKey: 'title',
      header: m.notices_col_title(),
      meta: { className: 'min-w-56' },
      cell: ({ row }) => (
        <div className="flex min-w-0 items-center gap-1.5">
          {row.original.isPinned && (
            <Pin
              className="text-muted-foreground size-3.5 shrink-0"
              aria-label={m.notices_pinned_aria()}
            />
          )}
          <span className="min-w-0 flex-1 truncate font-medium" title={row.original.title}>
            {row.original.title}
          </span>
        </div>
      ),
    },
    {
      accessorKey: 'noticeType',
      header: m.notices_col_type(),
      meta: { className: 'w-28 text-center' },
      cell: ({ row }) => {
        const meta = NOTICE_TYPE_META[row.original.noticeType]
        return <Badge variant={meta.badgeVariant}>{meta.label()}</Badge>
      },
    },
    {
      accessorKey: 'status',
      header: m.notices_col_status(),
      meta: { className: 'w-28 text-center' },
      cell: ({ row }) => {
        const meta = NOTICE_STATUS_META[row.original.status]
        return <StatusBadge tone={meta.tone}>{meta.label()}</StatusBadge>
      },
    },
    {
      accessorKey: 'targetScope',
      header: m.notices_col_target_scope(),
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
            {meta.label()}
            {count > 0 ? m.notices_scope_count({ count }) : ''}
          </Badge>
        )
      },
    },
    {
      accessorKey: 'readCount',
      header: m.notices_col_read_count(),
      meta: { className: 'w-24 text-end' },
      cell: ({ row }) => <span className="tabular-nums">{row.original.readCount}</span>,
    },
    {
      accessorKey: 'publishedAt',
      header: m.notices_col_published_at(),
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
      header: m.notices_col_actions(),
      cell: ({ row }) => {
        const notice = row.original
        return (
          <Can permission="notice:write">
            {({ allowed }) => (
              <RowActionList
                actions={[
                  {
                    label: m.notices_action_view(),
                    icon: Eye,
                    onClick: () => openDetail(notice),
                  },
                  ...(allowed && notice.status === 'draft'
                    ? [
                        {
                          label: m.notices_action_edit(),
                          icon: Pencil,
                          onClick: () => openEditDialog(notice),
                        },
                        ...(canPublish
                          ? [
                              {
                                label: approvalRequired
                                  ? m.approvals_start_confirm()
                                  : m.notices_action_publish(),
                                icon: Send,
                                onClick: () =>
                                  approvalRequired
                                    ? requestAction('submit', notice)
                                    : openDetail(notice),
                              },
                            ]
                          : []),
                      ]
                    : []),
                  ...(allowed && notice.status === 'published'
                    ? [
                        {
                          label: m.notices_action_revoke(),
                          icon: Undo2,
                          onClick: () => requestAction('revoke', notice),
                        },
                      ]
                    : []),
                  ...(allowed && notice.status !== 'published'
                    ? [
                        {
                          label: m.notices_action_delete(),
                          icon: Trash2,
                          tone: 'destructive' as const,
                          onClick: () => requestAction('delete', notice),
                        },
                      ]
                    : []),
                ]}
              />
            )}
          </Can>
        )
      },
    },
  ]

  const { table, display } = useListTable('notices', { data: items, columns })

  const isActionPending =
    publishMutation.isPending || revokeMutation.isPending || removeMutation.isPending
  const confirmMeta = pendingAction ? CONFIRM_META[pendingAction.kind] : null
  const submission = aiForm.notice

  return (
    <>
      {submission?.review && !formOpen && canUseAi && (
        <section
          className="max-h-[65dvh] space-y-3 overflow-y-auto rounded-md border p-4 text-sm"
          aria-label={m.notices_reference_review()}
        >
          <h2 className="font-medium">{m.notices_reference_review()}</h2>
          <p>{m.dicts_reference_hint()}</p>
          {submission.review.evidence}
          <Button type="button" variant="outline" onClick={submission.review.cancel}>
            {m.common_cancel()}
          </Button>
        </section>
      )}
      {submission?.pending && !formOpen && canUseAi && (
        <Can permission={['notice:read', 'notice:write']} mode="all">
          <div className="flex flex-wrap items-center gap-2 rounded-md border p-3 text-sm">
            <p role="status" className="min-w-0 flex-1 basis-60">
              {submission.checking ? m.ai_receipt_resume() : m.notices_receipt_pending()}
            </p>
            <Button
              type="button"
              variant="outline"
              disabled={submission.checking}
              onClick={submission.check}
            >
              {m.notices_receipt_check()}
            </Button>
            {submission.checked && (
              <Button
                type="button"
                variant="ghost"
                disabled={submission.checking}
                onClick={() => setEnding(true)}
              >
                {m.ai_receipt_close()}
              </Button>
            )}
            <ConfirmDialog
              open={ending && submission.checked}
              onOpenChange={setEnding}
              title={m.ai_receipt_close()}
              desc={m.ai_receipt_close_check()}
              confirmText={m.ai_receipt_close_confirm()}
              handleConfirm={() => {
                setEnding(false)
                submission.close()
              }}
            />
          </div>
        </Can>
      )}
      <ListPageShell
        emptyIllustration="mail"
        onClearSearch={
          keyword || noticeType || status
            ? () =>
                changeFilters({
                  keyword: undefined,
                  noticeType: undefined,
                  noticeStatus: undefined,
                })
            : undefined
        }
        emptyTitle={m.notices_empty_heading()}
        emptyAction={
          <Can permission="notice:write">
            <Button size="sm" onClick={() => openCreateDialog()}>
              <Plus />
              {m.notices_empty_create()}
            </Button>
          </Can>
        }
        tableDisplay={display}
        actions={
          <Can permission="notice:write">
            <Button size="lg" onClick={openCreateDialog}>
              <Plus className="size-4" />
              {m.notices_new()}
            </Button>
          </Can>
        }
        filters={
          <>
            <TableSearchInput
              value={keyword}
              onChange={changeKeyword}
              placeholder={m.notices_search_placeholder()}
            />
            <Combobox
              size="lg"
              value={noticeType ?? ALL_FILTER_VALUE}
              onValueChange={(value) => {
                changeFilters({
                  noticeType: value === ALL_FILTER_VALUE ? undefined : (value as NoticeType),
                })
              }}
              options={[
                { value: ALL_FILTER_VALUE, label: m.notices_all_types() },
                ...getNoticeTypeOptions().map((option) => ({
                  value: option.value,
                  label: option.label,
                })),
              ]}
              aria-label={m.notices_filter_by_type()}
              className="min-w-32"
            />
            <Combobox
              size="lg"
              value={status ?? ALL_FILTER_VALUE}
              onValueChange={(value) => {
                changeFilters({
                  noticeStatus: value === ALL_FILTER_VALUE ? undefined : (value as NoticeStatus),
                })
              }}
              options={[
                { value: ALL_FILTER_VALUE, label: m.notices_all_statuses() },
                ...getNoticeStatusOptions().map((option) => ({
                  value: option.value,
                  label: option.label,
                })),
              ]}
              aria-label={m.notices_filter_by_status()}
              className="min-w-32"
            />
          </>
        }
        {...getListQueryState(listQuery, items.length)}
        selectionActions={
          canUseAi &&
          selectedIds.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 px-4 py-2 text-xs">
              <span role="status">
                {m.notices_selected_count({
                  count: selectedIds.length,
                  other: selectedIds.filter((id) => !pageIds.includes(id)).length,
                })}
              </span>
              <Button variant="ghost" size="xs" onClick={() => setSelectedIds([])}>
                {m.users_clear_selection()}
              </Button>
            </div>
          )
        }
        pagination={toPaginationState(listQuery.data?.pagination, listPagination)}
      >
        <DataTable table={table} getRowProps={detailDrawer.getRowProps} />
      </ListPageShell>

      <Can permission={['notice:read', 'notice:write']} mode="all">
        <NoticeFormDialog
          allowPublishNow={canPublish && !approvalRequired}
          open={formOpen}
          prefill={prefill}
          submission={submission}
          handoff={handoff}
          onOpenChange={(open, saved) => {
            setFormOpen(open)
            if (!open) {
              setHandoff(undefined)
            }
            if (!open && prefill) {
              setPrefill(undefined)
              aiForm.finish(saved)
            }
          }}
          notice={editingId ? notice : null}
          loading={Boolean(editingId && !notice && !detail.isError)}
          failed={Boolean(editingId && (detail.isError || (notice && notice.status !== 'draft')))}
          onRetry={() => void detail.refetch()}
        />
      </Can>

      <NoticeDetailDrawer
        {...detailDrawer.drawerProps}
        notice={detailDrawer.id === notice?.id ? notice : null}
        isLoading={detail.isFetching}
        isError={detail.isError}
        onRetry={() => void detail.refetch()}
        onEdit={handleEditFromDetail}
        publishLabel={
          canPublish
            ? approvalRequired
              ? m.approvals_start_confirm()
              : m.notices_detail_publish()
            : undefined
        }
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
        title={confirmMeta ? confirmMeta.title() : m.notices_confirm_fallback_title()}
        desc={pendingAction ? describeConfirm(pendingAction) : ''}
        confirmText={confirmMeta?.confirmText()}
        isLoading={isActionPending}
        handleConfirm={() => {
          if (!pendingAction) {
            return
          }
          const id = pendingAction.notice.id
          if (pendingAction.kind === 'publish' || pendingAction.kind === 'submit') {
            publishMutation.mutate(pendingAction)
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
