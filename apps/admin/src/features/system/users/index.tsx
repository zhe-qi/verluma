import { Can, evaluateUserPermission } from '@/components/can'
import { DataTable } from '@/components/data-table'
import { ListFilterSelect } from '@/components/list-filter-select'
import { PasswordInput } from '@/components/password-input'
import { RowAction, RowActions } from '@/components/row-actions'
import { ListPageShell, toPaginationState } from '@/components/shells/list-page-shell'
import { StatusBadge } from '@/components/status-badge'
import { TableSearchInput } from '@/components/table-search-input'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Combobox } from '@/components/ui/combobox'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { Separator } from '@/components/ui/separator'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { useListPagination } from '@/hooks/use-list-pagination'
import { DATA_SCOPE_LABELS } from '@/lib/data-scope'
import { dictQueryOptions } from '@/lib/dict-query'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import {
  RECORD_STATUS_DICT_CODE,
  RECORD_STATUS_LABELS,
  RECORD_STATUS_OPTIONS,
} from '@/lib/record-status'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { useAuthStore } from '@/stores/auth-store'
import { revalidateLogic, useForm } from '@tanstack/react-form'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table'
import { KeyRound, Pencil, Plus, Power, PowerOff, ShieldCheck, Trash2, Upload } from 'lucide-react'
import { createContext, useContext, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import {
  CreateUserInputSchema,
  PasswordSchema,
  RecordStatusSchema,
  UsernameSchema,
  type AdminUser,
  type RecordStatus,
} from '@verluma/contract'

import { PasswordActions } from './password-field'
import { ResetPasswordDialog } from './reset-password-dialog'

const NONE_DEPT_VALUE = '__none__'

const ROLES_PAGE_SIZE = 10

const userFormSchema = CreateUserInputSchema.pick({ name: true })
  .extend({
    mode: z.enum(['create', 'edit']),
    email: z.union([z.literal(''), z.email()]),
    username: UsernameSchema,
    password: z.string(),
    mustChangePassword: z.boolean(),
    departmentId: z.string(),
    status: RecordStatusSchema,
  })
  .superRefine((data, ctx) => {
    if (data.mode !== 'create' && data.password.length === 0) {
      return
    }
    const parsed = PasswordSchema.safeParse(data.password)
    if (parsed.success) {
      return
    }
    for (const issue of parsed.error.issues) {
      ctx.addIssue({ code: 'custom', path: ['password'], message: issue.message })
    }
  })

type UserFormValues = z.infer<typeof userFormSchema>

type BatchConfirmKind = 'disable' | 'remove'

const UserStatusLabels = createContext<ReadonlyMap<string, string> | null>(null)

function UserStatusBadge({ status }: { readonly status: RecordStatus }) {
  const labels = useContext(UserStatusLabels)
  return (
    <StatusBadge tone={status === 'active' ? 'success' : 'neutral'}>
      {labels?.get(status) ?? RECORD_STATUS_LABELS[status]}
    </StatusBadge>
  )
}

export function UsersPage() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const currentUser = useAuthStore((state) => state.auth.user)
  const canWrite = evaluateUserPermission(currentUser, 'user:write')
  const listPagination = useListPagination()
  const [keyword, setKeyword] = useState('')
  const [status, setStatus] = useState<RecordStatus | undefined>(undefined)
  const [departmentId, setDepartmentId] = useState<string | undefined>(undefined)
  const [departmentFilterSearch, setDepartmentFilterSearch] = useState('')
  const debouncedDepartmentFilterSearch = useDebouncedValue(departmentFilterSearch.trim(), 250)
  const [departmentFilterFallback, setDepartmentFilterFallback] = useState('')
  const [departmentSearch, setDepartmentSearch] = useState('')
  const debouncedDepartmentSearch = useDebouncedValue(departmentSearch.trim(), 250)
  const [departmentFallback, setDepartmentFallback] = useState('')
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editingUser, setEditingUser] = useState<AdminUser | null>(null)
  const [assigningUser, setAssigningUser] = useState<AdminUser | null>(null)
  const [selectedRoleIds, setSelectedRoleIds] = useState<string[]>([])
  const [roleKeyword, setRoleKeyword] = useState('')
  const [rolePage, setRolePage] = useState(1)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [batchConfirm, setBatchConfirm] = useState<BatchConfirmKind | null>(null)
  const [resettingUser, setResettingUser] = useState<AdminUser | null>(null)
  const [deletingUser, setDeletingUser] = useState<AdminUser | null>(null)

  const listQuery = useQuery({
    ...orpc.users.list.queryOptions({
      input: {
        page: listPagination.page,
        pageSize: listPagination.pageSize,
        keyword: keyword || undefined,
        status,
        departmentId,
      },
    }),
    placeholderData: keepPreviousData,
  })
  const filterDepartmentsQuery = useQuery({
    ...orpc.departments.list.queryOptions({
      input: {
        status: 'active',
        keyword: debouncedDepartmentFilterSearch || undefined,
        limit: 50,
      },
    }),
    placeholderData: keepPreviousData,
  })
  const formDepartmentsQuery = useQuery({
    ...orpc.departments.list.queryOptions({
      input: {
        status: 'active',
        keyword: debouncedDepartmentSearch || undefined,
        limit: 50,
      },
    }),
    enabled: dialogOpen,
    placeholderData: keepPreviousData,
  })
  const statusDictQuery = useQuery(dictQueryOptions(RECORD_STATUS_DICT_CODE))
  const rolesQuery = useQuery(
    orpc.roles.list.queryOptions({
      input: {
        page: rolePage,
        pageSize: ROLES_PAGE_SIZE,
        status: 'active',
        keyword: roleKeyword.trim() || undefined,
      },
    }),
  )

  const items = listQuery.data?.items ?? EMPTY_ARRAY
  // 状态和可选值来自账号契约，字典仅覆盖匹配状态的展示标签。
  const statusItems = statusDictQuery.isError ? undefined : statusDictQuery.data?.items
  const statusLabels = new Map(statusItems?.map(({ value, label }) => [value, label]))
  const statusOptions = RECORD_STATUS_OPTIONS.map(({ value, label }) => ({
    value,
    label: statusLabels.get(value) ?? label,
  }))
  const selectableIds = items
    .filter((user) => user.id !== currentUser?.id && !user.isSuperAdmin)
    .map((user) => user.id)
  const allSelected =
    selectableIds.length > 0 && selectableIds.every((id) => selectedIds.includes(id))

  useEffect(() => {
    setSelectedIds([])
  }, [listPagination.page, listPagination.pageSize, keyword, status, departmentId])

  const form = useForm({
    onSubmit: ({ value }) => saveMutation.mutate(value),
    validationLogic: revalidateLogic(),
    validators: { onDynamic: userFormSchema },
    defaultValues: {
      mode: 'create',
      name: '',
      email: '',
      username: '',
      password: '',
      mustChangePassword: true,
      departmentId: NONE_DEPT_VALUE,
      status: 'active',
    } as z.input<typeof userFormSchema>,
  })

  function openCreateDialog() {
    setEditingUser(null)
    setDepartmentSearch('')
    setDepartmentFallback('')
    form.reset({
      mode: 'create',
      name: '',
      email: '',
      username: '',
      password: '',
      mustChangePassword: true,
      departmentId: NONE_DEPT_VALUE,
      status: 'active',
    })
    setDialogOpen(true)
  }

  function openEditDialog(user: AdminUser) {
    setEditingUser(user)
    setDepartmentSearch('')
    setDepartmentFallback(user.departmentName ?? '')
    form.reset(
      {
        mode: 'edit',
        name: user.name,
        email: user.email ?? '',
        username: user.username ?? '',
        password: '',
        mustChangePassword: user.mustChangePassword,
        departmentId: user.departmentId ?? NONE_DEPT_VALUE,
        status: user.status,
      },
      { keepDefaultValues: true },
    )
    setDialogOpen(true)
  }

  function openAssignRolesDialog(user: AdminUser) {
    setAssigningUser(user)
    setSelectedRoleIds([...user.roleIds])
    setRoleKeyword('')
    setRolePage(1)
  }

  const saveMutation = useMutation({
    mutationFn: (values: UserFormValues) => {
      const departmentId =
        values.departmentId && values.departmentId !== NONE_DEPT_VALUE ? values.departmentId : null
      if (editingUser) {
        return orpcClient.users.update({
          id: editingUser.id,
          name: values.name,
          email: values.email || null,
          username: values.username,
          departmentId,
          status: values.status,
        })
      }
      return orpcClient.users.create({
        name: values.name,
        email: values.email || null,
        username: values.username,
        password: values.password,
        mustChangePassword: values.mustChangePassword,
        departmentId,
        status: values.status,
        roleIds: [],
      })
    },
    onSuccess: () => {
      toast.success(editingUser ? '用户信息已更新' : '用户已创建')
      setDialogOpen(false)
      void queryClient.invalidateQueries({ queryKey: orpc.users.list.key() })
    },
    onError: (err) => applyServerError(err, form),
  })

  const assignRolesMutation = useMutation({
    mutationFn: () => {
      if (!assigningUser) {
        throw new Error('未选择目标用户')
      }
      return orpcClient.users.assignRoles({
        id: assigningUser.id,
        roleIds: selectedRoleIds,
      })
    },
    onSuccess: () => {
      toast.success('用户角色绑定已更新')
      setAssigningUser(null)
      void queryClient.invalidateQueries({ queryKey: orpc.users.list.key() })
    },
    onError: (err) => applyServerError(err),
  })

  const batchStatusMutation = useMutation({
    mutationFn: (input: { ids: string[]; status: RecordStatus }) =>
      orpcClient.users.batchStatus(input),
    onSuccess: (data, input) => {
      toast.success(
        input.status === 'active'
          ? `已启用 ${data.updatedCount} 个用户`
          : `已禁用 ${data.updatedCount} 个用户`,
      )
      setSelectedIds([])
      setBatchConfirm(null)
      void queryClient.invalidateQueries({ queryKey: orpc.users.list.key() })
    },
    onError: (err) => applyServerError(err),
  })

  const batchRemoveMutation = useMutation({
    mutationFn: (ids: string[]) => orpcClient.users.batchRemove({ ids }),
    onSuccess: (data) => {
      toast.success(`已删除 ${data.deletedCount} 个用户`)
      setSelectedIds([])
      setBatchConfirm(null)
      void queryClient.invalidateQueries({ queryKey: orpc.users.list.key() })
    },
    onError: (err) => applyServerError(err),
  })

  const removeMutation = useMutation({
    mutationFn: (id: string) => orpcClient.users.remove({ id }),
    onSuccess: () => {
      toast.success('用户已删除并已强制下线')
      setDeletingUser(null)
      setSelectedIds([])
      void queryClient.invalidateQueries({ queryKey: orpc.users.list.key() })
    },
    onError: (err) => applyServerError(err),
  })

  function toggleRoleSelection(roleId: string, checked: boolean) {
    setSelectedRoleIds((prev) =>
      checked ? [...new Set([...prev, roleId])] : prev.filter((id) => id !== roleId),
    )
  }

  function changeRoleKeyword(value: string) {
    setRoleKeyword(value)
    setRolePage(1)
  }

  function toggleVisibleRoles(checked: boolean) {
    const visibleIds = roleOptions.map((role) => role.id)
    setSelectedRoleIds((prev) =>
      checked
        ? [...new Set([...prev, ...visibleIds])]
        : prev.filter((id) => !visibleIds.includes(id)),
    )
  }

  function toggleUser(userId: string, checked: boolean) {
    setSelectedIds((prev) =>
      checked ? [...new Set([...prev, userId])] : prev.filter((id) => id !== userId),
    )
  }

  function toggleAll(checked: boolean) {
    setSelectedIds((prev) =>
      checked
        ? [...new Set([...prev, ...selectableIds])]
        : prev.filter((id) => !selectableIds.includes(id)),
    )
  }

  const columns: ColumnDef<AdminUser>[] = [
    ...(canWrite
      ? [
          {
            id: 'select',
            header: () => (
              <Checkbox
                aria-label="全选当前页可操作用户"
                checked={allSelected}
                onCheckedChange={(value) => toggleAll(Boolean(value))}
              />
            ),
            meta: { className: 'w-10 text-center' },
            cell: ({ row }) => {
              const selectable = row.original.id !== currentUser?.id && !row.original.isSuperAdmin
              return (
                <Checkbox
                  aria-label={`选择用户 ${row.original.name}`}
                  checked={selectedIds.includes(row.original.id)}
                  disabled={!selectable}
                  onCheckedChange={(value) => toggleUser(row.original.id, Boolean(value))}
                />
              )
            },
          } satisfies ColumnDef<AdminUser>,
        ]
      : []),
    {
      accessorKey: 'name',
      header: '用户 / 登录账号',
      meta: { className: 'min-w-56' },
      cell: ({ row }) => (
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5 font-medium">
            <span>{row.original.name}</span>
            {row.original.isSuperAdmin && <Badge variant="secondary">超管</Badge>}
            {row.original.twoFactorEnabled && <Badge variant="outline">已启用 2FA</Badge>}
            {row.original.mustChangePassword && <Badge variant="outline">待改密</Badge>}
          </div>
          <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 font-mono text-xs">
            <span>
              {row.original.username ? `账号 ${row.original.username}` : '未设置登录账号'}
            </span>
            <span>{row.original.email}</span>
          </div>
        </div>
      ),
    },
    {
      accessorKey: 'departmentName',
      header: '所属部门',
      meta: { className: 'w-40' },
      cell: ({ row }) => row.original.departmentName ?? '未分配',
    },
    {
      accessorKey: 'roleCodes',
      header: '角色',
      meta: { className: 'w-44 text-center' },
      cell: ({ row }) => (
        <div className="flex flex-wrap justify-center gap-1">
          {row.original.roleCodes.length > 0 ? (
            row.original.roleCodes.map((code) => (
              <Badge key={code} variant="outline" className="font-mono text-[11px]">
                {code}
              </Badge>
            ))
          ) : (
            <span className="text-muted-foreground text-xs">未分配</span>
          )}
        </div>
      ),
    },
    {
      accessorKey: 'status',
      header: '状态',
      meta: { className: 'w-24 text-center' },
      cell: ({ row }) => <UserStatusBadge status={row.original.status} />,
    },
    {
      accessorKey: 'createdAt',
      header: '创建时间',
      meta: { className: 'w-[168px] text-center' },
      cell: ({ row }) => (
        <time className="text-muted-foreground text-xs tabular-nums">
          {formatDateTime(row.original.createdAt)}
        </time>
      ),
    },
    {
      id: 'actions',
      header: '操作',
      meta: { className: 'w-44 text-end' },
      cell: ({ row }) => (
        <RowActions>
          <Can permission="user:write">
            <RowAction label="编辑" icon={Pencil} onClick={() => openEditDialog(row.original)} />
          </Can>
          <Can
            permission="user:write"
            behavior="disable"
            guard={() =>
              currentUser?.isSuperAdmin ||
              row.original.id !== currentUser?.id ||
              '非超级管理员禁止调整自身角色'
            }
          >
            <RowAction
              label="分配角色"
              icon={ShieldCheck}
              onClick={() => openAssignRolesDialog(row.original)}
            />
          </Can>
          <Can permission="user:write">
            <RowAction
              label="重置密码"
              icon={KeyRound}
              onClick={() => setResettingUser(row.original)}
            />
          </Can>
          <Separator orientation="vertical" className="mx-0.5 h-4" />
          <Can
            permission="user:write"
            behavior="disable"
            guard={() => {
              if (row.original.isSuperAdmin) {
                return '超级管理员账号不可删除'
              }
              if (row.original.id === currentUser?.id) {
                return '不能删除当前登录账号'
              }
              return true
            }}
          >
            <RowAction
              label="删除"
              icon={Trash2}
              tone="destructive"
              onClick={() => setDeletingUser(row.original)}
            />
          </Can>
        </RowActions>
      ),
    },
  ]

  const table = useReactTable({ data: items, columns, getCoreRowModel: getCoreRowModel() })
  const departmentItems = filterDepartmentsQuery.data?.items ?? EMPTY_ARRAY
  const departmentOptions = departmentItems.map((dept) => ({
    value: dept.id,
    label: `${dept.name}（${dept.code}）`,
  }))
  const formDepartmentOptions = (formDepartmentsQuery.data?.items ?? EMPTY_ARRAY).map((dept) => ({
    value: dept.id,
    label: `${dept.name}（${dept.code}）`,
  }))
  const roleOptions = rolesQuery.data?.items ?? EMPTY_ARRAY
  const rolePageMeta = rolesQuery.data?.pagination
  const roleTotalPages = rolePageMeta?.totalPages ?? 0
  const visibleRoleIds = roleOptions.map((role) => role.id)
  const visibleSelectedCount = visibleRoleIds.filter((id) => selectedRoleIds.includes(id)).length
  const allVisibleSelected =
    visibleRoleIds.length > 0 && visibleSelectedCount === visibleRoleIds.length
  const someVisibleSelected = visibleSelectedCount > 0 && !allVisibleSelected
  const hiddenSelectedCount = selectedRoleIds.length - visibleSelectedCount

  return (
    <>
      <ListPageShell
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Can permission="import:create">
              <Button
                variant="outline"
                onClick={() => void navigate({ to: '/system/exports', search: { tab: 'imports' } })}
              >
                <Upload className="size-4" />
                批量导入
              </Button>
            </Can>
            <Can permission="user:write">
              <Button onClick={openCreateDialog}>
                <Plus className="size-4" />
                新建用户
              </Button>
            </Can>
          </div>
        }
        filters={
          <>
            <TableSearchInput
              value={keyword}
              onChange={(value) => {
                setKeyword(value)
                listPagination.resetPage()
              }}
              placeholder="搜索姓名、邮箱或用户名..."
            />
            <ListFilterSelect<RecordStatus>
              value={status}
              onValueChange={(value) => {
                setStatus(value)
                listPagination.resetPage()
              }}
              options={statusOptions}
              allLabel="全部状态"
            />
          </>
        }
        filterPanel={
          <div className="space-y-1.5">
            <p className="text-muted-foreground text-xs font-medium">所属部门</p>
            <ListFilterSelect
              value={departmentId}
              onValueChange={(value) => {
                setDepartmentId(value)
                setDepartmentFilterSearch('')
                setDepartmentFilterFallback(
                  value ? (departmentItems.find((dept) => dept.id === value)?.name ?? '') : '',
                )
                listPagination.resetPage()
              }}
              options={departmentOptions}
              allLabel="全部部门"
              className="w-full"
              searchable
              onSearchChange={setDepartmentFilterSearch}
              loading={filterDepartmentsQuery.isFetching}
              fallbackLabel={departmentFilterFallback || undefined}
              searchPlaceholder="搜索并选择部门"
            />
          </div>
        }
        filterCount={departmentId ? 1 : 0}
        filterChips={
          departmentId
            ? [
                {
                  key: 'department',
                  label: `部门：${
                    departmentFilterFallback ||
                    departmentItems.find((dept) => dept.id === departmentId)?.name ||
                    '已选择'
                  }`,
                  onRemove: () => {
                    setDepartmentId(undefined)
                    setDepartmentFilterFallback('')
                    setDepartmentFilterSearch('')
                    listPagination.resetPage()
                  },
                },
              ]
            : []
        }
        onResetFilters={() => {
          setDepartmentId(undefined)
          setDepartmentFilterFallback('')
          setDepartmentFilterSearch('')
          listPagination.resetPage()
        }}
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
        {canWrite && selectedIds.length > 0 ? (
          <Can permission="user:write">
            <div className="border-border bg-muted/40 flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-sm">
              <div className="flex items-center gap-2">
                <span className="font-medium">已选 {selectedIds.length} 个用户</span>
                <Button variant="ghost" size="xs" onClick={() => setSelectedIds([])}>
                  清除选择
                </Button>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={batchStatusMutation.isPending}
                  onClick={() => batchStatusMutation.mutate({ ids: selectedIds, status: 'active' })}
                >
                  <Power className="size-3.5" />
                  批量启用
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={batchStatusMutation.isPending}
                  onClick={() => setBatchConfirm('disable')}
                >
                  <PowerOff className="size-3.5" />
                  批量禁用
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={batchRemoveMutation.isPending}
                  onClick={() => setBatchConfirm('remove')}
                >
                  <Trash2 className="size-3.5" />
                  批量删除
                </Button>
              </div>
            </div>
          </Can>
        ) : null}
        {/* 表格实例保持同一引用，通过上下文让状态单元格跟随字典刷新。 */}
        <UserStatusLabels value={statusLabels}>
          <DataTable table={table} />
        </UserStatusLabels>
      </ListPageShell>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{editingUser ? '编辑用户' : '新建用户'}</DialogTitle>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void form.handleSubmit()
            }}
            className="space-y-4"
          >
            <FormField
              form={form}
              name="name"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>姓名</FormLabel>
                  <FormControl>
                    <Input
                      placeholder="例如 张三"
                      value={field.state.value}
                      onChange={(e) => field.handleChange(e.target.value)}
                      onBlur={field.handleBlur}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              form={form}
              name="username"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>登录账号</FormLabel>
                  <FormControl>
                    <Input
                      placeholder="例如 zhangsan"
                      autoComplete="off"
                      value={field.state.value}
                      onChange={(e) => field.handleChange(e.target.value)}
                      onBlur={field.handleBlur}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              form={form}
              name="email"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>联系邮箱（选填）</FormLabel>
                  <FormControl>
                    <Input
                      placeholder="user@verluma.dev"
                      value={field.state.value}
                      onChange={(e) => field.handleChange(e.target.value)}
                      onBlur={field.handleBlur}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            {!editingUser ? (
              <>
                <FormField
                  form={form}
                  name="password"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>初始密码</FormLabel>
                      <FormControl>
                        <PasswordInput
                          placeholder="至少 8 位字符"
                          autoComplete="new-password"
                          value={field.state.value}
                          onChange={(e) => field.handleChange(e.target.value)}
                          onBlur={field.handleBlur}
                        />
                      </FormControl>
                      <PasswordActions
                        value={field.state.value}
                        onGenerate={field.handleChange}
                        disabled={saveMutation.isPending}
                      />
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  form={form}
                  name="mustChangePassword"
                  render={({ field }) => (
                    <FormItem>
                      <label className="flex cursor-pointer items-center gap-2 text-sm">
                        <Checkbox
                          checked={field.state.value}
                          onCheckedChange={(value) => field.handleChange(Boolean(value))}
                        />
                        首次登录强制修改密码
                      </label>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </>
            ) : null}
            <FormField
              form={form}
              name="departmentId"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>所属部门</FormLabel>
                  <FormControl>
                    <Combobox
                      value={field.state.value ?? NONE_DEPT_VALUE}
                      onValueChange={(next) => {
                        field.handleChange(next)
                        setDepartmentSearch('')
                        setDepartmentFallback(
                          next === NONE_DEPT_VALUE
                            ? ''
                            : (formDepartmentOptions.find((option) => option.value === next)
                                ?.label ?? ''),
                        )
                      }}
                      options={[
                        { value: NONE_DEPT_VALUE, label: '未分配部门' },
                        ...formDepartmentOptions,
                      ]}
                      searchable
                      onSearchChange={setDepartmentSearch}
                      loading={formDepartmentsQuery.isFetching}
                      fallbackLabel={
                        field.state.value !== NONE_DEPT_VALUE
                          ? departmentFallback || undefined
                          : undefined
                      }
                      placeholder="搜索并选择所属部门"
                      emptyMessage="未找到匹配部门"
                      className="w-full"
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              form={form}
              name="status"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>账号状态</FormLabel>
                  <FormControl>
                    <Combobox
                      value={field.state.value}
                      onValueChange={field.handleChange}
                      options={statusOptions}
                      disabled={editingUser?.id === currentUser?.id}
                      className="w-full"
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setDialogOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={saveMutation.isPending}>
                保存
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(assigningUser)}
        onOpenChange={(open) => {
          if (!open) {
            setAssigningUser(null)
          }
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>分配角色 · {assigningUser?.name}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <TableSearchInput
                value={roleKeyword}
                onChange={changeRoleKeyword}
                placeholder="搜索角色名称或编码..."
                className="sm:w-64"
              />
              <p className="text-muted-foreground text-xs">
                已选 {selectedRoleIds.length} 个角色
                {hiddenSelectedCount > 0 ? `（其中 ${hiddenSelectedCount} 个不在当前列表）` : ''}
              </p>
            </div>
            <div className="border-border max-h-[22rem] overflow-y-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-10 text-center">
                      <Checkbox
                        checked={allVisibleSelected}
                        indeterminate={someVisibleSelected}
                        onCheckedChange={(val) => toggleVisibleRoles(Boolean(val))}
                        aria-label="选择当前页全部角色"
                      />
                    </TableHead>
                    <TableHead className="min-w-40">角色</TableHead>
                    <TableHead className="text-center">数据范围</TableHead>
                    <TableHead className="text-end">权限点</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rolesQuery.isLoading ? (
                    <TableRow>
                      <TableCell colSpan={4} className="text-muted-foreground h-24 text-center">
                        正在加载角色...
                      </TableCell>
                    </TableRow>
                  ) : rolesQuery.isError ? (
                    <TableRow>
                      <TableCell colSpan={4} className="text-muted-foreground h-24 text-center">
                        角色加载失败，
                        <Button
                          type="button"
                          variant="link"
                          size="sm"
                          className="h-auto p-0 align-baseline"
                          onClick={() => void rolesQuery.refetch()}
                        >
                          重试
                        </Button>
                      </TableCell>
                    </TableRow>
                  ) : roleOptions.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={4} className="text-muted-foreground h-24 text-center">
                        未找到匹配的角色
                      </TableCell>
                    </TableRow>
                  ) : (
                    roleOptions.map((role) => {
                      const checked = selectedRoleIds.includes(role.id)
                      return (
                        <TableRow
                          key={role.id}
                          data-state={checked ? 'selected' : undefined}
                          className="cursor-pointer"
                          onClick={() => toggleRoleSelection(role.id, !checked)}
                        >
                          <TableCell>
                            <Checkbox
                              checked={checked}
                              onCheckedChange={(val) => toggleRoleSelection(role.id, Boolean(val))}
                              onClick={(event) => event.stopPropagation()}
                              aria-label={`选择角色 ${role.name}`}
                            />
                          </TableCell>
                          <TableCell>
                            <div className="flex flex-col">
                              <span className="font-medium">{role.name}</span>
                              <span className="text-muted-foreground font-mono text-xs">
                                {role.code}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell>
                            <Badge variant="outline">{DATA_SCOPE_LABELS[role.dataScope]}</Badge>
                          </TableCell>
                          <TableCell className="text-end tabular-nums">
                            {role.permissions.length} 项
                          </TableCell>
                        </TableRow>
                      )
                    })
                  )}
                </TableBody>
              </Table>
            </div>
            <div className="text-muted-foreground flex items-center justify-between text-xs">
              <span>共 {rolePageMeta?.total ?? 0} 个角色</span>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={rolePage <= 1 || rolesQuery.isLoading}
                  onClick={() => setRolePage((current) => Math.max(1, current - 1))}
                >
                  上一页
                </Button>
                <span className="tabular-nums">
                  {rolePage} / {Math.max(roleTotalPages, 1)}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={rolePage >= roleTotalPages || rolesQuery.isLoading}
                  onClick={() => setRolePage((current) => current + 1)}
                >
                  下一页
                </Button>
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setAssigningUser(null)}>
              取消
            </Button>
            <Button
              disabled={assignRolesMutation.isPending}
              onClick={() => assignRolesMutation.mutate()}
            >
              保存授权
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ResetPasswordDialog
        user={resettingUser}
        onOpenChange={(open) => {
          if (!open) {
            setResettingUser(null)
          }
        }}
      />

      <AlertDialog
        open={Boolean(batchConfirm)}
        onOpenChange={(open) => {
          if (!open) {
            setBatchConfirm(null)
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {batchConfirm === 'remove' ? '批量删除用户' : '批量禁用用户'}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {batchConfirm === 'remove'
                ? `确认删除选中的 ${selectedIds.length} 个用户？删除后这些账号将被停用并强制下线。`
                : `确认禁用选中的 ${selectedIds.length} 个用户？禁用后这些账号将无法登录。`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              disabled={batchStatusMutation.isPending || batchRemoveMutation.isPending}
            >
              取消
            </AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={batchStatusMutation.isPending || batchRemoveMutation.isPending}
              onClick={() => {
                if (batchConfirm === 'remove') {
                  batchRemoveMutation.mutate(selectedIds)
                  return
                }
                batchStatusMutation.mutate({ ids: selectedIds, status: 'disabled' })
              }}
            >
              确认
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={Boolean(deletingUser)}
        onOpenChange={(open) => {
          if (!open) {
            setDeletingUser(null)
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除用户</AlertDialogTitle>
            <AlertDialogDescription>
              确认删除用户「{deletingUser?.name}」？删除后该账号将被停用并强制下线。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removeMutation.isPending}>取消</AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={removeMutation.isPending}
              onClick={() => {
                if (deletingUser) {
                  removeMutation.mutate(deletingUser.id)
                }
              }}
            >
              确认删除
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
