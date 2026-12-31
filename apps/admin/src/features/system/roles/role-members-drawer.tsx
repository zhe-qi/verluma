import { installed as departmentsInstalled } from '@/app/modules/departments.gen'
import { Can } from '@/components/can'
import { DataTable } from '@/components/data-table'
import { RowAction, RowActions } from '@/components/row-actions'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import { ListTableDisplayControl } from '@/components/shells/list-table-display'
import { RecordStatusBadge } from '@/components/status-badge'
import { TableSearchInput } from '@/components/table-search-input'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { useKeywordPagination } from '@/hooks/use-list-pagination'
import { useListTable } from '@/hooks/use-list-table'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import { displayRoleName } from '@/lib/preset-labels'
import { updateSelectedIds } from '@/lib/selected-ids'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { type AdminColumnDef } from '@/lib/table'
import { m } from '@/paraglide/messages.js'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronLeft, ChevronRight, UserMinus, UserPlus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'

import { type Role, type RoleMember } from '@verluma/contract'
import { requiresDepartment } from '@verluma/contract/permissions'

interface RoleMembersDrawerProps {
  readonly role: Role | null
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onOpenChangeComplete?: (open: boolean) => void
}

/**
 * 角色成员管理抽屉：统一承载「当前成员分页列表 + 批量移出 + 批量添加」，
 * 关闭动画结束后才清空选中角色，避免抽屉退场时内容闪空。
 */
export function RoleMembersDrawer({
  role,
  open,
  onOpenChange,
  onOpenChangeComplete,
}: RoleMembersDrawerProps) {
  return (
    <DetailDrawerShell
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
      title={role ? m.roles_members_title({ name: displayRoleName(role) }) : m.roles_members()}
      description={role ? m.roles_member_code({ code: role.code }) : undefined}
      contentClassName="sm:max-w-2xl"
    >
      {role ? <RoleMembersContent key={role.id} role={role} /> : null}
    </DetailDrawerShell>
  )
}

// 与 RoleMemberIdsInputSchema 的单次提交上限一致，超限时保留原选择。
function useMemberSelection() {
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  function toggle(ids: string[], checked: boolean) {
    const next = updateSelectedIds(selectedIds, ids, checked)
    if (next.length > 100) {
      toast.error(m.users_batch_select_limit())
      return
    }
    setSelectedIds(next)
  }
  return { selectedIds, toggle, clear: () => setSelectedIds([]) }
}

interface RoleMembersContentProps {
  readonly role: Role
}

function RoleMembersContent({ role }: RoleMembersContentProps) {
  const queryClient = useQueryClient()
  const { listPagination, keyword, changeKeyword } = useKeywordPagination()
  const { selectedIds, toggle, clear } = useMemberSelection()
  const [addOpen, setAddOpen] = useState(false)

  const listQuery = useQuery(
    orpc.roles.listMembers.queryOptions({
      input: {
        id: role.id,
        page: listPagination.page,
        pageSize: listPagination.pageSize,
        keyword: keyword || undefined,
      },
    }),
  )

  const items = listQuery.data?.items ?? EMPTY_ARRAY
  const total = listQuery.data?.pagination.total ?? 0
  const totalPages = listQuery.data?.pagination.totalPages ?? 0
  const { page, setPage } = listPagination
  useEffect(() => {
    if (listQuery.isSuccess && !listQuery.isFetching && page > Math.max(1, totalPages)) {
      setPage(Math.max(1, totalPages))
    }
  }, [page, setPage, totalPages, listQuery.isSuccess, listQuery.isFetching])

  const departmentRole = requiresDepartment(role)
  const removable = items.filter((member) => member.hasManualGlobalGrant)
  const allSelected =
    removable.length > 0 && removable.every((member) => selectedIds.includes(member.id))

  const removeMutation = useMutation({
    mutationFn: (userIds: string[]) => orpcClient.roles.removeMembers({ id: role.id, userIds }),
    onSuccess: (data) => {
      toast.success(m.roles_members_removed({ count: data.removedCount }))
      clear()
      void queryClient.invalidateQueries({ queryKey: orpc.roles.listMembers.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.users.list.key() })
    },
    onError: (err) => applyServerError(err),
  })

  const columns: AdminColumnDef<RoleMember>[] = [
    {
      id: 'select',
      header: () => (
        <Checkbox
          aria-label={m.roles_select_all_members()}
          disabled={!removable.length}
          checked={allSelected}
          indeterminate={
            !allSelected && removable.some((member) => selectedIds.includes(member.id))
          }
          onCheckedChange={(value) =>
            toggle(
              removable.map((member) => member.id),
              Boolean(value),
            )
          }
        />
      ),
      meta: { className: 'w-10 text-center' },
      cell: ({ row }) => (
        <Checkbox
          aria-label={m.roles_select_member({ name: row.original.name })}
          disabled={!row.original.hasManualGlobalGrant}
          checked={row.original.hasManualGlobalGrant && selectedIds.includes(row.original.id)}
          onCheckedChange={(value) => toggle([row.original.id], Boolean(value))}
        />
      ),
    },
    {
      accessorKey: 'name',
      header: m.roles_member_col(),
      meta: { className: 'min-w-40' },
      cell: ({ row }) => (
        <div className="space-y-0.5">
          <div className="font-medium">{row.original.name}</div>
          <div className="text-muted-foreground font-mono text-xs">{row.original.username}</div>
        </div>
      ),
    },
    ...(departmentsInstalled
      ? [
          {
            accessorKey: 'departmentName',
            header: m.roles_department_col(),
            meta: { className: 'w-40' },
            cell: ({ row }) => row.original.departmentName ?? '—',
          } satisfies AdminColumnDef<RoleMember>,
        ]
      : []),
    {
      accessorKey: 'status',
      header: m.roles_col_status(),
      meta: { className: 'w-24 text-center' },
      cell: ({ row }) => <RecordStatusBadge status={row.original.status} />,
    },
    {
      accessorKey: 'assignedAt',
      header: m.roles_assigned_col(),
      meta: { className: 'w-[168px] text-center' },
      cell: ({ row }) => (
        <time className="text-muted-foreground text-xs tabular-nums">
          {formatDateTime(row.original.assignedAt)}
        </time>
      ),
    },
    {
      id: 'actions',
      header: m.roles_col_actions(),
      cell: ({ row }) => (
        <RowActions>
          <Can permission="role:write">
            <RowAction
              label={m.roles_remove_member()}
              icon={UserMinus}
              tone="destructive"
              disabled={!row.original.hasManualGlobalGrant || removeMutation.isPending}
              disabledReason={
                !row.original.hasManualGlobalGrant ? m.roles_indirect_grant() : undefined
              }
              onClick={() => removeMutation.mutate([row.original.id])}
            />
          </Can>
        </RowActions>
      ),
    },
  ]

  const { table, display } = useListTable('role-members', { data: items, columns })

  return (
    <div
      className="space-y-3"
      inert={removeMutation.isPending}
      aria-busy={removeMutation.isPending}
    >
      {departmentsInstalled && (
        <p className="text-muted-foreground text-sm">
          {departmentRole ? m.roles_department_grants_hint() : m.roles_global_grants_hint()}
        </p>
      )}
      <div data-slot="list-toolbar" className="flex flex-wrap items-center justify-between gap-2">
        <TableSearchInput
          value={keyword}
          onChange={(value) => {
            clear()
            changeKeyword(value)
          }}
          placeholder={m.roles_members_search()}
          className="sm:w-64"
        />
        <div className="flex flex-wrap items-center gap-2">
          <ListTableDisplayControl display={display} />
          <Can permission="role:write">
            <Button
              size="lg"
              variant="outline"
              disabled={departmentRole || role.status !== 'active'}
              onClick={() => setAddOpen(true)}
            >
              <UserPlus />
              {m.roles_add_members()}
            </Button>
          </Can>
          <Can permission="role:write">
            <Button
              size="lg"
              variant="destructive"
              disabled={selectedIds.length === 0 || removeMutation.isPending}
              onClick={() => removeMutation.mutate(selectedIds)}
            >
              <UserMinus />
              {selectedIds.length > 0
                ? m.roles_batch_remove_members_count({ count: selectedIds.length })
                : m.roles_batch_remove_members()}
            </Button>
          </Can>
        </div>
      </div>

      {listQuery.isLoading ? (
        <p className="text-muted-foreground py-8 text-center text-sm">
          {m.roles_members_loading()}
        </p>
      ) : listQuery.isError ? (
        <div className="flex flex-col items-center gap-2 py-8 text-center">
          <p className="text-muted-foreground text-sm">{m.roles_members_load_failed()}</p>
          <Button variant="outline" size="sm" onClick={() => void listQuery.refetch()}>
            {m.roles_reload()}
          </Button>
        </div>
      ) : items.length === 0 ? (
        <p className="text-muted-foreground py-8 text-center text-sm">{m.roles_members_empty()}</p>
      ) : (
        <>
          <div className="border-border overflow-hidden rounded-md border">
            <DataTable table={table} display={display} />
          </div>

          <div className="flex items-center justify-between text-xs">
            <span className="text-muted-foreground tabular-nums">
              {m.roles_total_rows({ count: total })}
            </span>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={listPagination.page <= 1}
                onClick={() => listPagination.setPage(listPagination.page - 1)}
              >
                <ChevronLeft className="size-3.5" />
                {m.roles_prev_page()}
              </Button>
              <span className="text-muted-foreground tabular-nums">
                {m.roles_page_indicator({
                  page: listPagination.page,
                  pages: Math.max(1, totalPages),
                })}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={listPagination.page >= totalPages}
                onClick={() => listPagination.setPage(listPagination.page + 1)}
              >
                {m.roles_next_page()}
                <ChevronRight className="size-3.5" />
              </Button>
            </div>
          </div>
        </>
      )}

      <RoleAddMembersDialog role={role} open={addOpen} onOpenChange={setAddOpen} />
    </div>
  )
}

interface RoleAddMembersDialogProps {
  readonly role: Role
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
}

function RoleAddMembersDialog({ role, open, onOpenChange }: RoleAddMembersDialogProps) {
  const queryClient = useQueryClient()
  const { listPagination, keyword, changeKeyword } = useKeywordPagination()
  const { selectedIds, toggle, clear } = useMemberSelection()

  const usersQuery = useQuery({
    ...orpc.users.list.queryOptions({
      input: {
        page: listPagination.page,
        pageSize: listPagination.pageSize,
        keyword: keyword || undefined,
        status: 'active',
      },
    }),
    enabled: open,
  })

  const items = usersQuery.data?.items ?? EMPTY_ARRAY
  const totalPages = usersQuery.data?.pagination.totalPages ?? 0

  const assignMutation = useMutation({
    mutationFn: (userIds: string[]) => orpcClient.roles.assignMembers({ id: role.id, userIds }),
    onSuccess: (data) => {
      toast.success(m.roles_members_added({ count: data.assignedCount }))
      clear()
      changeKeyword('')
      onOpenChange(false)
      void queryClient.invalidateQueries({ queryKey: orpc.roles.listMembers.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.users.list.key() })
    },
    onError: (err) => applyServerError(err),
  })

  function handleOpenChange(next: boolean) {
    if (assignMutation.isPending) {
      return
    }
    if (!next) {
      clear()
      changeKeyword('')
    }
    onOpenChange(next)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        showCloseButton={!assignMutation.isPending}
        className="max-h-[90dvh] overflow-y-auto sm:max-w-lg"
      >
        <DialogHeader>
          <DialogTitle>{m.roles_add_members_title({ name: displayRoleName(role) })}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3" inert={assignMutation.isPending}>
          <TableSearchInput
            value={keyword}
            onChange={(value) => {
              clear()
              changeKeyword(value)
            }}
            placeholder={m.roles_add_search()}
          />

          <div className="border-border max-h-72 overflow-y-auto rounded-md border p-1.5">
            {usersQuery.isLoading ? (
              <p className="text-muted-foreground py-6 text-center text-sm">
                {m.roles_users_loading()}
              </p>
            ) : usersQuery.isError ? (
              <p className="text-muted-foreground py-6 text-center text-sm">
                {m.roles_users_load_failed()}
              </p>
            ) : items.length === 0 ? (
              <p className="text-muted-foreground py-6 text-center text-sm">
                {m.roles_users_empty()}
              </p>
            ) : (
              items.map((user) => {
                const alreadyMember = user.roleBindings.some(
                  (grant) =>
                    grant.roleId === role.id &&
                    grant.departmentId === null &&
                    grant.source === 'manual' &&
                    grant.sourceId === 'manual',
                )
                return (
                  <label
                    key={user.id}
                    className="hover:bg-muted/50 flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 text-sm"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <Checkbox
                        checked={alreadyMember || selectedIds.includes(user.id)}
                        disabled={alreadyMember || assignMutation.isPending}
                        onCheckedChange={(value) => toggle([user.id], Boolean(value))}
                      />
                      <div className="min-w-0">
                        <p className="truncate font-medium">{user.name}</p>
                        <p className="text-muted-foreground truncate font-mono text-xs">
                          {user.username}
                        </p>
                      </div>
                    </div>
                    {alreadyMember ? (
                      <Badge variant="outline" className="shrink-0">
                        {m.roles_already_member()}
                      </Badge>
                    ) : (
                      departmentsInstalled && (
                        <span className="text-muted-foreground shrink-0 text-xs">
                          {user.departmentName ?? m.roles_no_department()}
                        </span>
                      )
                    )}
                  </label>
                )
              })
            )}
          </div>

          {totalPages > 1 ? (
            <div className="flex items-center justify-end gap-2 text-xs">
              <Button
                size="sm"
                variant="outline"
                disabled={listPagination.page <= 1}
                onClick={() => listPagination.setPage(listPagination.page - 1)}
              >
                <ChevronLeft className="size-3.5" />
                {m.roles_prev_page()}
              </Button>
              <span className="text-muted-foreground tabular-nums">
                {m.roles_page_indicator({
                  page: listPagination.page,
                  pages: totalPages,
                })}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={listPagination.page >= totalPages}
                onClick={() => listPagination.setPage(listPagination.page + 1)}
              >
                {m.roles_next_page()}
                <ChevronRight className="size-3.5" />
              </Button>
            </div>
          ) : null}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={assignMutation.isPending}
            onClick={() => handleOpenChange(false)}
          >
            {m.roles_cancel()}
          </Button>
          <Button
            type="button"
            disabled={selectedIds.length === 0 || assignMutation.isPending}
            onClick={() => assignMutation.mutate(selectedIds)}
          >
            {selectedIds.length > 0
              ? m.roles_add_count({ count: selectedIds.length })
              : m.roles_add()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
