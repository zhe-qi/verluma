import { Can, evaluateUserPermission } from '@/components/can'
import { CodeValue } from '@/components/code-value'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DataTable } from '@/components/data-table'
import { RowAction, RowActions } from '@/components/row-actions'
import { ListPageShell, toPaginationState } from '@/components/shells/list-page-shell'
import { RecordStatusBadge } from '@/components/status-badge'
import { TableSearchInput } from '@/components/table-search-input'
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
import { useDetailDrawer } from '@/hooks/use-detail-drawer'
import { useListPagination } from '@/hooks/use-list-pagination'
import { DATA_SCOPE_LABELS } from '@/lib/data-scope'
import { applyServerError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { RECORD_STATUS_OPTIONS } from '@/lib/record-status'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { useAuthStore } from '@/stores/auth-store'
import { revalidateLogic, useForm, useStore } from '@tanstack/react-form'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table'
import { Pencil, Plus, Trash2, Users } from 'lucide-react'
import { Fragment, useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import {
  CreateRoleBaseSchema,
  DataScopeTypeSchema,
  PermissionSchema,
  RecordStatusSchema,
  type Role,
} from '@verluma/contract'
import { ACTIONS, type Permission } from '@verluma/contract/permissions'

import { DepartmentScopePicker } from './department-scope-picker'
import { RoleMembersDrawer } from './role-members-drawer'

// Zod v4 不允许在含 refinement 的 Schema 上 `.pick()`，表单指纹从无 refine 的基础 Schema 派生
const roleFormFields = CreateRoleBaseSchema.pick({
  code: true,
  name: true,
}).extend({
  description: z.string().trim().max(500).optional(),
  dataScope: DataScopeTypeSchema,
  status: RecordStatusSchema,
  permissions: z.array(PermissionSchema),
  customDepartmentIds: z.array(z.string()),
})
const roleFormSchema = roleFormFields.refine(
  (data) => data.dataScope !== 'CUSTOM' || data.customDepartmentIds.length > 0,
  {
    message: '自定义数据权限至少需要选择一个部门',
    path: ['customDepartmentIds'],
  },
)

type RoleFormValues = z.infer<typeof roleFormSchema>

const PERMISSION_GROUPS = Object.entries(ACTIONS).reduce<
  Record<string, Array<{ readonly key: Permission; readonly label: string }>>
>((acc, [key, meta]) => {
  const list = acc[meta.group] ?? []
  list.push({ key: key as Permission, label: meta.label })
  acc[meta.group] = list
  return acc
}, {})

const EMPTY_ROLE_FORM: RoleFormValues = {
  code: '',
  name: '',
  description: '',
  dataScope: 'SELF_ONLY',
  status: 'active',
  permissions: [],
  customDepartmentIds: [],
}

export function RolesPage() {
  const queryClient = useQueryClient()
  const currentUser = useAuthStore((state) => state.auth.user)
  const canReadDepartments = evaluateUserPermission(currentUser, 'department:read')
  const listPagination = useListPagination()
  const [keyword, setKeyword] = useState('')
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editingRole, setEditingRole] = useState<Role | null>(null)
  const isEditingSystemRole = Boolean(editingRole?.isSystem)
  const [deletingRole, setDeletingRole] = useState<Role | null>(null)
  const [permissionKeyword, setPermissionKeyword] = useState('')
  const [departmentSearch, setDepartmentSearch] = useState('')
  const debouncedDepartmentSearch = useDebouncedValue(departmentSearch.trim(), 250)
  const memberDrawer = useDetailDrawer<Role>()

  const listQuery = useQuery({
    ...orpc.roles.list.queryOptions({
      input: {
        page: listPagination.page,
        pageSize: listPagination.pageSize,
        keyword: keyword || undefined,
      },
    }),
    placeholderData: keepPreviousData,
  })

  const form = useForm({
    onSubmit: ({ value }) => saveMutation.mutate(value),
    validationLogic: revalidateLogic(),
    validators: { onDynamic: isEditingSystemRole ? roleFormFields : roleFormSchema },
    defaultValues: EMPTY_ROLE_FORM,
  })

  const dataScope = useStore(form.store, (state) => state.values.dataScope)
  const watchedCustomDepartmentIds = useStore(
    form.store,
    (state) => state.values.customDepartmentIds,
  )

  const departmentQuery = useQuery({
    ...orpc.departments.list.queryOptions({
      input: {
        status: 'active',
        keyword: debouncedDepartmentSearch || undefined,
      },
    }),
    enabled: dialogOpen && dataScope === 'CUSTOM' && canReadDepartments,
    placeholderData: keepPreviousData,
  })

  function openCreateDialog() {
    setEditingRole(null)
    setPermissionKeyword('')
    setDepartmentSearch('')
    form.reset(EMPTY_ROLE_FORM)
    setDialogOpen(true)
  }

  function openEditDialog(role: Role) {
    setEditingRole(role)
    setPermissionKeyword('')
    setDepartmentSearch('')
    form.reset({
      code: role.code,
      name: role.name,
      description: role.description ?? '',
      dataScope: role.dataScope,
      status: role.status,
      permissions: [...role.permissions],
      customDepartmentIds: [...role.customDepartmentIds],
    })
    setDialogOpen(true)
  }

  const saveMutation = useMutation({
    mutationFn: (values: RoleFormValues) => {
      if (editingRole?.isSystem) {
        return orpcClient.roles.update({
          id: editingRole.id,
          name: values.name,
          description: values.description || null,
        })
      }
      if (editingRole) {
        return orpcClient.roles.update({
          id: editingRole.id,
          name: values.name,
          description: values.description || null,
          dataScope: values.dataScope,
          status: values.status,
          permissions: values.permissions,
          customDepartmentIds: values.customDepartmentIds,
        })
      }
      return orpcClient.roles.create({
        code: values.code,
        name: values.name,
        description: values.description || null,
        dataScope: values.dataScope,
        status: values.status,
        permissions: values.permissions,
        customDepartmentIds: values.customDepartmentIds,
      })
    },
    onSuccess: () => {
      toast.success(editingRole ? '角色配置已更新' : '角色已创建')
      setDialogOpen(false)
      void queryClient.invalidateQueries({ queryKey: orpc.roles.list.key() })
    },
    onError: (err) => applyServerError(err, form),
  })

  const removeMutation = useMutation({
    mutationFn: (id: string) => orpcClient.roles.remove({ id }),
    onSuccess: () => {
      toast.success('角色已删除')
      setDeletingRole(null)
      void queryClient.invalidateQueries({ queryKey: orpc.roles.list.key() })
    },
    onError: (err) => applyServerError(err),
  })

  function toggleCustomDepartment(departmentId: string, checked: boolean) {
    const next = checked
      ? [...new Set([...watchedCustomDepartmentIds, departmentId])]
      : watchedCustomDepartmentIds.filter((id) => id !== departmentId)
    form.setFieldValue('customDepartmentIds', next)
    void form.validateField('customDepartmentIds', 'change')
  }

  const columns: ColumnDef<Role>[] = [
    {
      accessorKey: 'code',
      header: '角色编码',
      meta: { className: 'w-44' },
      cell: ({ row }) => (
        <div className="flex items-center gap-1.5">
          <CodeValue>{row.original.code}</CodeValue>
          {row.original.isSystem && <Badge variant="secondary">内置</Badge>}
        </div>
      ),
    },
    { accessorKey: 'name', header: '角色名称', meta: { className: 'min-w-32' } },
    {
      accessorKey: 'dataScope',
      header: '数据权限范围',
      meta: { className: 'w-64 text-center' },
      cell: ({ row }) => (
        <div className="flex flex-wrap items-center justify-center gap-1">
          <Badge variant="outline">{DATA_SCOPE_LABELS[row.original.dataScope]}</Badge>
          {row.original.dataScope === 'CUSTOM' && (
            <Badge variant="secondary">
              自定义部门（{row.original.customDepartmentIds.length}个）
            </Badge>
          )}
        </div>
      ),
    },
    {
      accessorKey: 'permissions',
      header: '权限点数',
      meta: { className: 'w-24 text-end' },
      cell: ({ row }) => <span className="tabular-nums">{row.original.permissions.length} 项</span>,
    },
    {
      accessorKey: 'status',
      header: '状态',
      meta: { className: 'w-24 text-center' },
      cell: ({ row }) => <RecordStatusBadge status={row.original.status} />,
    },
    {
      id: 'actions',
      header: '操作',
      meta: { className: 'w-36 text-end' },
      cell: ({ row }) => (
        <RowActions>
          <Can permission="role:read">
            <RowAction
              label="成员管理"
              icon={Users}
              onClick={() => memberDrawer.show(row.original)}
            />
          </Can>
          <Can
            permission="role:write"
            behavior="disable"
            guard={() =>
              !row.original.isSystem ||
              currentUser?.isSuperAdmin ||
              '仅超级管理员可修改系统内置角色'
            }
          >
            <RowAction label="编辑" icon={Pencil} onClick={() => openEditDialog(row.original)} />
          </Can>
          <Separator orientation="vertical" className="mx-0.5 h-4" />
          <Can
            permission="role:write"
            behavior="disable"
            guard={() => !row.original.isSystem || '系统内置角色禁止删除'}
          >
            <RowAction
              label="删除"
              icon={Trash2}
              tone="destructive"
              onClick={() => setDeletingRole(row.original)}
            />
          </Can>
        </RowActions>
      ),
    },
  ]

  const items = listQuery.data?.items ?? EMPTY_ARRAY
  const table = useReactTable({ data: items, columns, getCoreRowModel: getCoreRowModel() })
  const watchedPermissions = useStore(form.store, (state) => state.values.permissions)

  function togglePermission(perm: Permission, checked: boolean) {
    const next = checked
      ? [...new Set([...watchedPermissions, perm])]
      : watchedPermissions.filter((item) => item !== perm)
    form.setFieldValue('permissions', next)
  }

  function setPermissionsSelection(keys: readonly Permission[], checked: boolean) {
    const current = form.getFieldValue('permissions')
    const next = checked
      ? [...new Set([...current, ...keys])]
      : current.filter((item) => !keys.includes(item))
    form.setFieldValue('permissions', next)
  }

  const normalizedPermissionKeyword = permissionKeyword.trim().toLowerCase()
  const filteredPermissionGroups = Object.entries(PERMISSION_GROUPS)
    .map(([group, perms]) => ({
      group,
      perms: perms.filter(
        (perm) =>
          normalizedPermissionKeyword.length === 0 ||
          perm.key.toLowerCase().includes(normalizedPermissionKeyword) ||
          perm.label.toLowerCase().includes(normalizedPermissionKeyword),
      ),
    }))
    .filter((entry) => entry.perms.length > 0)
  const visiblePermissions = filteredPermissionGroups.flatMap((entry) =>
    entry.perms.map((perm) => perm.key),
  )
  const visiblePermissionSelectedCount = visiblePermissions.filter((permission) =>
    watchedPermissions.includes(permission),
  ).length
  const allVisiblePermissionsSelected =
    visiblePermissions.length > 0 && visiblePermissionSelectedCount === visiblePermissions.length
  const someVisiblePermissionsSelected =
    visiblePermissionSelectedCount > 0 && !allVisiblePermissionsSelected

  return (
    <>
      <ListPageShell
        actions={
          <Can permission="role:write">
            <Button onClick={openCreateDialog}>
              <Plus className="size-4" />
              新建角色
            </Button>
          </Can>
        }
        filters={
          <TableSearchInput
            value={keyword}
            onChange={(value) => {
              setKeyword(value)
              listPagination.resetPage()
            }}
            placeholder="搜索角色编码或名称..."
          />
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
        <DataTable table={table} />
      </ListPageShell>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{editingRole ? '编辑角色' : '新建角色'}</DialogTitle>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void form.handleSubmit()
            }}
            className="space-y-4"
          >
            {isEditingSystemRole && (
              <p className="bg-muted rounded-md p-3 text-sm">
                系统内置角色已锁定权限、数据范围与启停状态，仅可修改角色名称与描述说明；如需不同授权请新建自定义角色。
              </p>
            )}
            <div className="grid grid-cols-2 gap-3">
              <FormField
                form={form}
                name="code"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>角色编码</FormLabel>
                    <FormControl>
                      <Input
                        placeholder="例如 auditor"
                        disabled={Boolean(editingRole)}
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
                name="name"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>角色名称</FormLabel>
                    <FormControl>
                      <Input
                        placeholder="例如 安全审计员"
                        value={field.state.value}
                        onChange={(e) => field.handleChange(e.target.value)}
                        onBlur={field.handleBlur}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <FormField
                form={form}
                name="dataScope"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>数据权限范围</FormLabel>
                    <FormControl>
                      <Combobox
                        disabled={isEditingSystemRole}
                        value={field.state.value}
                        onValueChange={field.handleChange}
                        options={Object.entries(DATA_SCOPE_LABELS).map(([value, label]) => ({
                          value,
                          label,
                        }))}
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
                    <FormLabel>状态</FormLabel>
                    <FormControl>
                      <Combobox
                        disabled={isEditingSystemRole}
                        value={field.state.value}
                        onValueChange={field.handleChange}
                        options={RECORD_STATUS_OPTIONS.map((opt) => ({
                          value: opt.value,
                          label: opt.label,
                        }))}
                        className="w-full"
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>

            {dataScope === 'CUSTOM' && (
              <FormField
                form={form}
                name="customDepartmentIds"
                render={() => (
                  <FormItem>
                    <FormLabel>自定义部门范围</FormLabel>
                    {!canReadDepartments ? (
                      <p className="text-muted-foreground text-xs">
                        当前账号缺少「查询组织部门树」权限，无法选择部门。
                      </p>
                    ) : (
                      <DepartmentScopePicker
                        disabled={isEditingSystemRole}
                        departments={departmentQuery.data?.items ?? EMPTY_ARRAY}
                        selectedIds={watchedCustomDepartmentIds}
                        onToggle={toggleCustomDepartment}
                        searchValue={departmentSearch}
                        onSearchChange={setDepartmentSearch}
                        loading={departmentQuery.isLoading || departmentQuery.isFetching}
                      />
                    )}
                    <FormMessage />
                  </FormItem>
                )}
              />
            )}

            <FormField
              form={form}
              name="description"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>描述说明</FormLabel>
                  <FormControl>
                    <Input
                      placeholder="简述该角色的职责范围（可选）"
                      value={field.state.value}
                      onChange={(e) => field.handleChange(e.target.value)}
                      onBlur={field.handleBlur}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <TableSearchInput
                  value={permissionKeyword}
                  onChange={setPermissionKeyword}
                  placeholder="搜索权限点编码或说明..."
                  className="sm:w-64"
                />
                <p className="text-muted-foreground text-xs">已选 {watchedPermissions.length} 项</p>
              </div>
              <div className="border-border max-h-72 overflow-y-auto rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-10 text-center">
                        <Checkbox
                          disabled={isEditingSystemRole}
                          checked={allVisiblePermissionsSelected}
                          indeterminate={someVisiblePermissionsSelected}
                          onCheckedChange={(val) =>
                            setPermissionsSelection(visiblePermissions, Boolean(val))
                          }
                          aria-label="选择当前筛选结果的全部权限点"
                        />
                      </TableHead>
                      <TableHead className="min-w-48">权限点</TableHead>
                      <TableHead className="min-w-48">说明</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredPermissionGroups.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={3} className="text-muted-foreground h-20 text-center">
                          未找到匹配的权限点
                        </TableCell>
                      </TableRow>
                    ) : (
                      filteredPermissionGroups.map(({ group, perms }) => {
                        const groupKeys = perms.map((perm) => perm.key)
                        const groupSelectedCount = groupKeys.filter((key) =>
                          watchedPermissions.includes(key),
                        ).length
                        const allGroupSelected = groupSelectedCount === groupKeys.length
                        return (
                          <Fragment key={group}>
                            <TableRow className="hover:bg-transparent">
                              <TableCell colSpan={3} className="bg-muted/30 py-1.5">
                                <div className="flex items-center justify-between">
                                  <span className="text-muted-foreground text-xs font-medium">
                                    {group}
                                  </span>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    disabled={isEditingSystemRole}
                                    className="h-6 px-2 text-xs"
                                    onClick={() =>
                                      setPermissionsSelection(groupKeys, !allGroupSelected)
                                    }
                                  >
                                    {allGroupSelected ? '取消本组' : '全选本组'}
                                  </Button>
                                </div>
                              </TableCell>
                            </TableRow>
                            {perms.map((perm) => {
                              const checked = watchedPermissions.includes(perm.key)
                              return (
                                <TableRow
                                  key={perm.key}
                                  data-state={checked ? 'selected' : undefined}
                                  className={isEditingSystemRole ? undefined : 'cursor-pointer'}
                                  onClick={
                                    isEditingSystemRole
                                      ? undefined
                                      : () => togglePermission(perm.key, !checked)
                                  }
                                >
                                  <TableCell>
                                    <Checkbox
                                      disabled={isEditingSystemRole}
                                      checked={checked}
                                      onCheckedChange={(val) =>
                                        togglePermission(perm.key, Boolean(val))
                                      }
                                      onClick={(event) => event.stopPropagation()}
                                      aria-label={`选择权限点 ${perm.key}`}
                                    />
                                  </TableCell>
                                  <TableCell>
                                    <span className="font-mono text-xs">{perm.key}</span>
                                  </TableCell>
                                  <TableCell className="whitespace-normal">{perm.label}</TableCell>
                                </TableRow>
                              )
                            })}
                          </Fragment>
                        )
                      })
                    )}
                  </TableBody>
                </Table>
              </div>
            </div>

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

      <RoleMembersDrawer
        role={memberDrawer.selected}
        open={memberDrawer.open}
        onOpenChange={memberDrawer.onOpenChange}
        onOpenChangeComplete={memberDrawer.onOpenChangeComplete}
      />

      <ConfirmDialog
        open={Boolean(deletingRole)}
        onOpenChange={(open) => {
          if (!open) {
            setDeletingRole(null)
          }
        }}
        destructive
        title="确认删除角色"
        desc={`确定要删除角色「${deletingRole?.name ?? ''}」吗？若仍有用户绑定该角色，后端将拒绝删除。`}
        confirmText="确认删除"
        isLoading={removeMutation.isPending}
        handleConfirm={() => {
          if (deletingRole) {
            removeMutation.mutate(deletingRole.id)
          }
        }}
      />
    </>
  )
}
