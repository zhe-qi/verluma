import { Can } from '@/components/can'
import { DataTable } from '@/components/data-table'
import { RowAction, RowActions } from '@/components/row-actions'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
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
import { useListPagination } from '@/hooks/use-list-pagination'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table'
import { ChevronLeft, ChevronRight, UserMinus, UserPlus } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

import { type Role, type RoleMember } from '@verluma/contract'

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
      title={role ? `成员管理 · ${role.name}` : '成员管理'}
      description={role ? `角色编码：${role.code}` : undefined}
      contentClassName="sm:max-w-2xl"
    >
      {role ? <RoleMembersContent key={role.id} role={role} /> : null}
    </DetailDrawerShell>
  )
}

interface RoleMembersContentProps {
  readonly role: Role
}

function RoleMembersContent({ role }: RoleMembersContentProps) {
  const queryClient = useQueryClient()
  const listPagination = useListPagination()
  const [keyword, setKeyword] = useState('')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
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
  const allSelected = items.length > 0 && items.every((member) => selectedIds.includes(member.id))

  const removeMutation = useMutation({
    mutationFn: (userIds: string[]) => orpcClient.roles.removeMembers({ id: role.id, userIds }),
    onSuccess: (data) => {
      toast.success(`已移出 ${data.removedCount} 名成员`)
      setSelectedIds([])
      void queryClient.invalidateQueries({ queryKey: orpc.roles.listMembers.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.users.list.key() })
    },
    onError: (err) => applyServerError(err),
  })

  function toggleMember(userId: string, checked: boolean) {
    setSelectedIds((prev) =>
      checked ? [...new Set([...prev, userId])] : prev.filter((id) => id !== userId),
    )
  }

  function toggleAll(checked: boolean) {
    const pageIds = items.map((member) => member.id)
    setSelectedIds((prev) =>
      checked ? [...new Set([...prev, ...pageIds])] : prev.filter((id) => !pageIds.includes(id)),
    )
  }

  const columns: ColumnDef<RoleMember>[] = [
    {
      id: 'select',
      header: () => (
        <Checkbox
          aria-label="全选当前页成员"
          checked={allSelected}
          onCheckedChange={(value) => toggleAll(Boolean(value))}
        />
      ),
      meta: { className: 'w-10 text-center' },
      cell: ({ row }) => (
        <Checkbox
          aria-label={`选择成员 ${row.original.name}`}
          checked={selectedIds.includes(row.original.id)}
          onCheckedChange={(value) => toggleMember(row.original.id, Boolean(value))}
        />
      ),
    },
    {
      accessorKey: 'name',
      header: '成员',
      meta: { className: 'min-w-40' },
      cell: ({ row }) => (
        <div className="space-y-0.5">
          <div className="font-medium">{row.original.name}</div>
          <div className="text-muted-foreground font-mono text-xs">
            {row.original.username ?? '未设置登录账号'}
          </div>
        </div>
      ),
    },
    {
      accessorKey: 'departmentName',
      header: '所属部门',
      meta: { className: 'w-40' },
      cell: ({ row }) => row.original.departmentName ?? '—',
    },
    {
      accessorKey: 'status',
      header: '状态',
      meta: { className: 'w-24 text-center' },
      cell: ({ row }) => <RecordStatusBadge status={row.original.status} />,
    },
    {
      accessorKey: 'assignedAt',
      header: '分配时间',
      meta: { className: 'w-[168px] text-center' },
      cell: ({ row }) => (
        <time className="text-muted-foreground text-xs tabular-nums">
          {formatDateTime(row.original.assignedAt)}
        </time>
      ),
    },
    {
      id: 'actions',
      header: '操作',
      meta: { className: 'w-24 text-end' },
      cell: ({ row }) => (
        <RowActions>
          <Can permission="role:write">
            <RowAction
              label="移出成员"
              icon={UserMinus}
              tone="destructive"
              disabled={removeMutation.isPending}
              onClick={() => removeMutation.mutate([row.original.id])}
            />
          </Can>
        </RowActions>
      ),
    },
  ]

  const table = useReactTable({ data: items, columns, getCoreRowModel: getCoreRowModel() })

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <TableSearchInput
          value={keyword}
          onChange={(value) => {
            setKeyword(value)
            listPagination.resetPage()
          }}
          placeholder="搜索成员姓名、用户名或邮箱..."
          className="sm:w-64"
        />
        <div className="flex flex-wrap items-center gap-2">
          <Can permission="role:write">
            <Button size="sm" variant="outline" onClick={() => setAddOpen(true)}>
              <UserPlus className="size-3.5" />
              批量添加成员
            </Button>
          </Can>
          <Can permission="role:write">
            <Button
              size="sm"
              variant="destructive"
              disabled={selectedIds.length === 0 || removeMutation.isPending}
              onClick={() => removeMutation.mutate(selectedIds)}
            >
              <UserMinus className="size-3.5" />
              批量移出{selectedIds.length > 0 ? `（${selectedIds.length}）` : ''}
            </Button>
          </Can>
        </div>
      </div>

      {listQuery.isLoading ? (
        <p className="text-muted-foreground py-8 text-center text-sm">正在加载成员...</p>
      ) : listQuery.isError ? (
        <div className="flex flex-col items-center gap-2 py-8 text-center">
          <p className="text-muted-foreground text-sm">成员列表加载失败</p>
          <Button variant="outline" size="sm" onClick={() => void listQuery.refetch()}>
            重新加载
          </Button>
        </div>
      ) : items.length === 0 ? (
        <p className="text-muted-foreground py-8 text-center text-sm">
          该角色暂无成员，可通过「批量添加成员」进行分配。
        </p>
      ) : (
        <>
          <div className="border-border overflow-hidden rounded-md border">
            <DataTable table={table} />
          </div>

          <div className="flex items-center justify-between text-xs">
            <span className="text-muted-foreground tabular-nums">共 {total} 条</span>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={listPagination.page <= 1}
                onClick={() => listPagination.setPage(listPagination.page - 1)}
              >
                <ChevronLeft className="size-3.5" />
                上一页
              </Button>
              <span className="text-muted-foreground tabular-nums">
                第 {listPagination.page} / {Math.max(1, totalPages)} 页
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={listPagination.page >= totalPages}
                onClick={() => listPagination.setPage(listPagination.page + 1)}
              >
                下一页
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
  const listPagination = useListPagination()
  const [keyword, setKeyword] = useState('')
  const [selectedIds, setSelectedIds] = useState<string[]>([])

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

  const membersQuery = useQuery({
    ...orpc.roles.listMembers.queryOptions({
      input: { id: role.id, page: 1, pageSize: 100 },
    }),
    enabled: open,
  })

  const existingIds = new Set((membersQuery.data?.items ?? EMPTY_ARRAY).map((member) => member.id))
  const items = usersQuery.data?.items ?? EMPTY_ARRAY
  const totalPages = usersQuery.data?.pagination.totalPages ?? 0

  const assignMutation = useMutation({
    mutationFn: (userIds: string[]) => orpcClient.roles.assignMembers({ id: role.id, userIds }),
    onSuccess: (data) => {
      toast.success(`已添加 ${data.assignedCount} 名成员`)
      setSelectedIds([])
      onOpenChange(false)
      void queryClient.invalidateQueries({ queryKey: orpc.roles.listMembers.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.users.list.key() })
    },
    onError: (err) => applyServerError(err),
  })

  function toggleUser(userId: string, checked: boolean) {
    setSelectedIds((prev) =>
      checked ? [...new Set([...prev, userId])] : prev.filter((id) => id !== userId),
    )
  }

  function handleOpenChange(next: boolean) {
    if (!next) {
      setSelectedIds([])
      setKeyword('')
      listPagination.resetPage()
    }
    onOpenChange(next)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>批量添加成员 · {role.name}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <TableSearchInput
            value={keyword}
            onChange={(value) => {
              setKeyword(value)
              listPagination.resetPage()
            }}
            placeholder="搜索姓名、用户名或邮箱..."
          />

          <div className="border-border max-h-72 overflow-y-auto rounded-md border p-1.5">
            {usersQuery.isLoading ? (
              <p className="text-muted-foreground py-6 text-center text-sm">正在加载用户...</p>
            ) : usersQuery.isError ? (
              <p className="text-muted-foreground py-6 text-center text-sm">用户列表加载失败</p>
            ) : items.length === 0 ? (
              <p className="text-muted-foreground py-6 text-center text-sm">未找到匹配用户</p>
            ) : (
              items.map((user) => {
                const alreadyMember = existingIds.has(user.id)
                return (
                  <label
                    key={user.id}
                    className="hover:bg-muted/50 flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 text-sm"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <Checkbox
                        checked={alreadyMember || selectedIds.includes(user.id)}
                        disabled={alreadyMember}
                        onCheckedChange={(value) => toggleUser(user.id, Boolean(value))}
                      />
                      <div className="min-w-0">
                        <p className="truncate font-medium">{user.name}</p>
                        <p className="text-muted-foreground truncate font-mono text-xs">
                          {user.username ?? '未设置登录账号'}
                        </p>
                      </div>
                    </div>
                    {alreadyMember ? (
                      <Badge variant="outline" className="shrink-0">
                        已在角色中
                      </Badge>
                    ) : (
                      <span className="text-muted-foreground shrink-0 text-xs">
                        {user.departmentName ?? '未分配部门'}
                      </span>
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
                上一页
              </Button>
              <span className="text-muted-foreground tabular-nums">
                第 {listPagination.page} / {totalPages} 页
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={listPagination.page >= totalPages}
                onClick={() => listPagination.setPage(listPagination.page + 1)}
              >
                下一页
                <ChevronRight className="size-3.5" />
              </Button>
            </div>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
            取消
          </Button>
          <Button
            type="button"
            disabled={selectedIds.length === 0 || assignMutation.isPending}
            onClick={() => assignMutation.mutate(selectedIds)}
          >
            添加{selectedIds.length > 0 ? `（${selectedIds.length}）` : ''}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
