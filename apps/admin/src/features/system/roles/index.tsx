import { approvalPermissionMessages } from '@/app/modules/approvals.gen'
import {
  useDepartmentOptions,
  installed as departmentsInstalled,
} from '@/app/modules/departments.gen'
import { canUseOptionalAction, Can } from '@/components/can'
import { CodeValue } from '@/components/code-value'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DataTable } from '@/components/data-table'
import { EditorDialog } from '@/components/editor-dialog'
import { RowAction, RowActions } from '@/components/row-actions'
import {
  getListQueryState,
  ListPageShell,
  toPaginationState,
} from '@/components/shells/list-page-shell'
import { RecordStatusBadge } from '@/components/status-badge'
import { TableSearchInput } from '@/components/table-search-input'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { CodeBlockCopyButton } from '@/components/ui/code-block'
import { Combobox } from '@/components/ui/combobox'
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
import { Textarea } from '@/components/ui/textarea'
import { useDetailDrawer } from '@/hooks/use-detail-drawer'
import { useRouteKeywordPagination } from '@/hooks/use-list-pagination'
import { useListTable } from '@/hooks/use-list-table'
import { useRowHighlight } from '@/hooks/use-row-highlight'
import { applyServerError } from '@/lib/error-handler'
import { LocalizedCodeKeySchema } from '@/lib/form-validation'
import { orpc, orpcClient } from '@/lib/orpc'
import { displayRoleName } from '@/lib/preset-labels'
import { RECORD_STATUS_OPTIONS } from '@/lib/record-status'
import { updateSelectedIds } from '@/lib/selected-ids'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { type AdminColumnDef } from '@/lib/table'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { revalidateLogic, useForm, useStore } from '@tanstack/react-form'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Pencil, Plus, Trash2, Users } from 'lucide-react'
import { Fragment, useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import {
  CreateRoleBaseSchema,
  DataScopeTypeSchema,
  PermissionSchema,
  ROLE_SYSTEM_LOCKED_FIELDS,
  RecordStatusSchema,
  RoleScopeOverrideSchema,
  pickProvidedPatch,
  type Role,
} from '@verluma/contract'
import {
  ACTIONS,
  DEPARTMENT_PERMISSIONS,
  isDepartmentRoleAllowed,
  requiresDepartment,
  type Permission,
} from '@verluma/contract/permissions'

import { DepartmentScopePicker } from './department-scope-picker'
import { RoleMembersDrawer } from './role-members-drawer'
import { availableScope, RoleScopeSummary, scopeOptions, ScopeOverrides } from './role-scope'

// Zod v4 不允许在含 refinement 的 Schema 上 `.pick()`，表单指纹从无 refine 的基础 Schema 派生
const roleFormFields = CreateRoleBaseSchema.pick({
  name: true,
}).extend({
  code: LocalizedCodeKeySchema,
  description: z.string().trim().max(500).optional(),
  dataScope: DataScopeTypeSchema,
  status: RecordStatusSchema,
  permissions: z.array(PermissionSchema),
  customDepartmentIds: z.array(z.string()),
  scopeOverrides: z.array(z.object(RoleScopeOverrideSchema.shape)),
})
const roleFormSchema = roleFormFields
  .refine((data) => data.dataScope !== 'CUSTOM' || data.customDepartmentIds.length > 0, {
    error: () => m.roles_custom_scope_required(),
    path: ['customDepartmentIds'],
  })
  .refine(
    ({ scopeOverrides }) =>
      scopeOverrides.every((item) => RoleScopeOverrideSchema.safeParse(item).success),
    { error: () => m.roles_override_invalid(), path: ['scopeOverrides'] },
  )
  .refine((role) => !requiresDepartment(role) || isDepartmentRoleAllowed(role), {
    error: () => m.roles_binding_invalid(),
    path: ['scopeOverrides'],
  })

type RoleFormValues = z.infer<typeof roleFormSchema>

// 新切片可先使用契约提供的文案，已翻译权限按稳定权限码选择消息。
const permissionMessages: Readonly<
  Record<string, readonly [() => string, () => string] | undefined>
> = {
  'dict:read': [m.permission_group_dict, m.permission_dict_read],
  'dict:write': [m.permission_group_dict, m.permission_dict_write],
  'param:read': [m.permission_group_param, m.permission_param_read],
  'param:write': [m.permission_group_param, m.permission_param_write],
  'resource:read': [m.permission_group_resource, m.permission_resource_read],
  'resource:write': [m.permission_group_resource, m.permission_resource_write],
  'department:read': [m.permission_group_department, m.permission_department_read],
  'department:write': [m.permission_group_department, m.permission_department_write],
  'role:read': [m.permission_group_role, m.permission_role_read],
  'role:write': [m.permission_group_role, m.permission_role_write],
  'user:read': [m.permission_group_user, m.permission_user_read],
  'user:write': [m.permission_group_user, m.permission_user_write],
  'audit:read': [m.permission_group_session, m.permission_audit_read],
  'export:read': [m.permission_group_export, m.permission_export_read],
  'export:create': [m.permission_group_export, m.permission_export_create],
  'import:read': [m.permission_group_import, m.permission_import_read],
  'import:create': [m.permission_group_import, m.permission_import_create],
  'notice:read': [m.permission_group_notice, m.permission_notice_read],
  'notice:write': [m.permission_group_notice, m.permission_notice_write],
  'ops:read': [m.permission_group_ops, m.permission_ops_read],
  'ops:write': [m.permission_group_ops, m.permission_ops_write],
  ...approvalPermissionMessages,
}

const PERMISSION_GROUPS = Object.entries(ACTIONS).reduce<
  Record<string, Array<{ readonly key: Permission; readonly label: string }>>
>((acc, [key, meta]) => {
  const messages = permissionMessages[key]
  const group = messages?.[0]() ?? meta.group
  const list = acc[group] ?? []
  list.push({ key: key as Permission, label: messages?.[1]() ?? meta.label })
  acc[group] = list
  return acc
}, {})

const EMPTY_ROLE_FORM: RoleFormValues = {
  code: '',
  name: '',
  description: '',
  dataScope: 'SELF_ONLY',
  status: 'active',
  permissions: [],
  scopeOverrides: [],
  customDepartmentIds: [],
}

function roleFormValues(role: Role): RoleFormValues {
  return {
    code: role.code,
    name: role.name,
    description: role.description ?? '',
    dataScope: availableScope(role.dataScope),
    status: role.status,
    permissions: [...role.permissions],
    scopeOverrides: role.scopeOverrides.map((item) => ({
      ...item,
      dataScope: availableScope(item.dataScope),
      customDepartmentIds: departmentsInstalled ? item.customDepartmentIds : [],
    })),
    customDepartmentIds: departmentsInstalled ? [...role.customDepartmentIds] : [],
  }
}

export function RolesPage() {
  const queryClient = useQueryClient()
  const currentUser = useAuthStore((state) => state.auth.user)
  const canReadDepartments = canUseOptionalAction(currentUser, 'department:read')
  const { listPagination, keyword, changeKeyword, filters, changeFilters } =
    useRouteKeywordPagination()
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editingRole, setEditingRole] = useState<Role | null>(null)
  const isEditingSystemRole = Boolean(editingRole?.isSystem)
  const [deletingRole, setDeletingRole] = useState<Role | null>(null)
  const [permissionKeyword, setPermissionKeyword] = useState('')
  const [departmentSearch, setDepartmentSearch] = useState('')
  const memberDrawer = useDetailDrawer<Role>()

  const listQuery = useQuery({
    ...orpc.roles.list.queryOptions({
      input: {
        page: listPagination.page,
        pageSize: listPagination.pageSize,
        ...(keyword ? { keyword } : {}),
      },
    }),
    placeholderData: keepPreviousData,
  })

  const form = useForm({
    onSubmit: async ({ value }) => {
      await saveMutation.mutateAsync(value)
    },
    validationLogic: revalidateLogic(),
    validators: { onDynamic: isEditingSystemRole ? roleFormFields : roleFormSchema },
    defaultValues: EMPTY_ROLE_FORM,
  })

  const dataScope = useStore(form.store, (state) => state.values.dataScope)
  const watchedCustomDepartmentIds = useStore(
    form.store,
    (state) => state.values.customDepartmentIds,
  )

  const departmentQuery = useDepartmentOptions(
    departmentSearch.trim() || undefined,
    dialogOpen && dataScope === 'CUSTOM' && canReadDepartments,
  )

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
    // 保留新建模板作为默认值，避免下次渲染时覆盖编辑回填。
    form.reset(roleFormValues(role), { keepDefaultValues: true })
    setDialogOpen(true)
  }

  const saveMutation = useMutation({
    mutationFn: (values: RoleFormValues) => {
      const configuration = {
        ...values,
        description: values.description || null,
        customDepartmentIds: values.dataScope === 'CUSTOM' ? values.customDepartmentIds : [],
      }
      if (!editingRole) {
        return orpcClient.roles.create(configuration)
      }
      // 只改名称或说明时不提交授权快照，保留其他管理员刚调整的范围。
      const initial = roleFormValues(editingRole)
      const changed = ROLE_SYSTEM_LOCKED_FIELDS.filter(
        (key) =>
          !editingRole.isSystem &&
          JSON.stringify(configuration[key]) !== JSON.stringify(initial[key]),
      )
      return orpcClient.roles.update({
        id: editingRole.id,
        name: configuration.name,
        description: configuration.description,
        ...pickProvidedPatch(configuration, changed),
      })
    },
    onSuccess: () => {
      toast.success(editingRole ? m.roles_updated() : m.roles_created())
      if (editingRole) {
        flashRow(editingRole.id)
      }
      void queryClient.invalidateQueries({ queryKey: orpc.roles.list.key() })
    },
  })

  const removeMutation = useMutation({
    mutationFn: (id: string) => orpcClient.roles.remove({ id }),
    onSuccess: () => {
      toast.success(m.roles_deleted())
      setDeletingRole(null)
      void queryClient.invalidateQueries({ queryKey: orpc.roles.list.key() })
    },
    onError: (err) => applyServerError(err),
  })

  function toggleCustomDepartment(departmentId: string, checked: boolean) {
    const next = updateSelectedIds(watchedCustomDepartmentIds, [departmentId], checked)
    form.setFieldValue('customDepartmentIds', next)
    void form.validateField('customDepartmentIds', 'change')
  }

  const columns: AdminColumnDef<Role>[] = [
    {
      accessorKey: 'code',
      header: m.roles_col_code(),
      meta: { className: 'w-44' },
      cell: ({ row }) => (
        <div className="flex items-center gap-1.5">
          <CodeValue>{row.original.code}</CodeValue>
          <CodeBlockCopyButton
            key={row.original.code}
            className="text-muted-foreground group-hover/data-table-row:opacity-100 focus-visible:opacity-100 data-copied:opacity-100 [@media(hover:hover)]:opacity-0"
            value={row.original.code}
            aria-label={m.list_copy_field({ field: m.roles_col_code() })}
          />
          {row.original.isSystem && <Badge variant="secondary">{m.roles_badge_system()}</Badge>}
        </div>
      ),
    },
    {
      accessorKey: 'name',
      header: m.roles_col_name(),
      cell: ({ row }) => <span className="font-medium">{displayRoleName(row.original)}</span>,
      meta: { className: 'min-w-32' },
    },
    {
      accessorKey: 'dataScope',
      header: m.roles_col_scope(),
      meta: { className: 'w-64 text-center' },
      cell: ({ row }) => <RoleScopeSummary role={row.original} />,
    },
    {
      accessorKey: 'permissions',
      header: m.roles_col_permission_count(),
      meta: { className: 'w-24 text-end' },
      cell: ({ row }) => (
        <span className="tabular-nums">
          {m.roles_permission_count({ count: row.original.permissions.length })}
        </span>
      ),
    },
    {
      accessorKey: 'status',
      header: m.roles_col_status(),
      meta: { className: 'w-24 text-center' },
      cell: ({ row }) => <RecordStatusBadge status={row.original.status} />,
    },
    {
      id: 'actions',
      header: m.roles_col_actions(),
      cell: ({ row }) => (
        <RowActions>
          <Can permission={['role:read', 'user:read']} mode="all">
            <RowAction
              label={m.roles_members()}
              icon={Users}
              onClick={() => memberDrawer.show(row.original)}
            />
          </Can>
          <Can
            permission="role:write"
            behavior="disable"
            guard={() =>
              !row.original.isSystem || currentUser?.isSuperAdmin || m.roles_guard_edit_system()
            }
          >
            <RowAction
              label={m.roles_edit()}
              icon={Pencil}
              onClick={() => openEditDialog(row.original)}
            />
          </Can>
          <Separator orientation="vertical" className="mx-0.5 h-4" />
          <Can
            permission="role:write"
            behavior="disable"
            guard={() => !row.original.isSystem || m.roles_guard_delete_system()}
          >
            <RowAction
              label={m.roles_delete()}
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
  const { flashRow, highlight } = useRowHighlight()
  const { table, display } = useListTable('roles', { data: items, columns })
  const watchedPermissions = useStore(form.store, (state) => state.values.permissions)

  const scopeOverrides = useStore(form.store, (state) => state.values.scopeOverrides)

  const incompatiblePermissions = requiresDepartment({ dataScope, scopeOverrides })
    ? watchedPermissions.filter((permission) => !DEPARTMENT_PERMISSIONS.includes(permission))
    : []

  function setPermissionsSelection(keys: readonly Permission[], checked: boolean) {
    const current = form.getFieldValue('permissions')
    const next = updateSelectedIds(current, keys, checked)
    form.setFieldValue('permissions', next)
    if (!checked) {
      form.setFieldValue('scopeOverrides', (items) =>
        items.filter((item) => next.includes(item.permission)),
      )
    }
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
        aiSearch={{
          pathname: '/system/roles',
          filters,
          changeFilters,
          query: listQuery,
          blocked: dialogOpen || Boolean(deletingRole) || memberDrawer.open,
        }}
        onClearSearch={keyword ? () => changeKeyword('') : undefined}
        emptyTitle={m.roles_empty_heading()}
        emptyAction={
          <Can permission="role:write">
            <Button size="sm" onClick={() => openCreateDialog()}>
              <Plus />
              {m.roles_empty_create()}
            </Button>
          </Can>
        }
        tableDisplay={display}
        actions={
          <Can permission="role:write">
            <Button size="lg" onClick={openCreateDialog}>
              <Plus className="size-4" />
              {m.roles_create()}
            </Button>
          </Can>
        }
        filters={
          <TableSearchInput
            value={keyword}
            onChange={changeKeyword}
            placeholder={m.roles_search_placeholder()}
          />
        }
        {...getListQueryState(listQuery, items.length)}
        pagination={toPaginationState(
          listQuery.data?.pagination,
          listPagination.page,
          listPagination.setPage,
          listPagination.handlePageSizeChange,
        )}
      >
        <DataTable
          table={table}
          getRowProps={({ original }) => ({ className: highlight(original.id) })}
        />
      </ListPageShell>

      <EditorDialog
        open={dialogOpen}
        form={form}
        title={editingRole ? m.roles_edit_title() : m.roles_create_title()}
        saveLabel={m.roles_save()}
        className="sm:max-w-xl"
        onClose={() => setDialogOpen(false)}
        onCreateAnother={editingRole ? undefined : openCreateDialog}
      >
        {isEditingSystemRole && (
          <p className="bg-muted rounded-md p-3 text-sm">{m.roles_system_locked_note()}</p>
        )}
        <div className="grid gap-3 min-[400px]:grid-cols-2">
          <FormField
            form={form}
            name="code"
            render={({ field }) => (
              <FormItem>
                <FormLabel>{m.roles_col_code()}</FormLabel>
                <FormControl>
                  <Input
                    placeholder={m.roles_code_placeholder()}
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
                <FormLabel>{m.roles_col_name()}</FormLabel>
                <FormControl>
                  <Input
                    placeholder={m.roles_name_placeholder()}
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
                <FormLabel>{m.roles_col_scope()}</FormLabel>
                <FormControl>
                  <Combobox
                    disabled={isEditingSystemRole}
                    value={field.state.value}
                    onValueChange={field.handleChange}
                    options={scopeOptions}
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
                <FormLabel>{m.roles_col_status()}</FormLabel>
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

        {departmentsInstalled && dataScope === 'CUSTOM' && (
          <FormField
            form={form}
            name="customDepartmentIds"
            render={() => (
              <FormItem>
                <FormLabel>{m.roles_custom_scope_label()}</FormLabel>
                {!canReadDepartments ? (
                  <p className="text-muted-foreground text-xs">
                    {m.roles_no_department_permission()}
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
              <FormLabel>{m.roles_description_label()}</FormLabel>
              <FormControl>
                <Textarea
                  rows={3}
                  placeholder={m.roles_description_placeholder()}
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
              debounceMs={0}
              placeholder={m.roles_permissions_search()}
              className="sm:w-64"
            />
            <p className="text-muted-foreground text-xs">
              {m.roles_selected_permissions({ count: watchedPermissions.length })}
            </p>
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
                      aria-label={m.roles_select_all_permissions()}
                    />
                  </TableHead>
                  <TableHead className="sm:min-w-48">{m.roles_permissions_header()}</TableHead>
                  <TableHead className="hidden sm:table-cell sm:min-w-48">
                    {m.roles_description_header()}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredPermissionGroups.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={3} className="text-muted-foreground h-20 text-center">
                      {m.roles_permissions_empty()}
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
                                {allGroupSelected
                                  ? m.roles_deselect_group()
                                  : m.roles_select_group()}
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
                                  : () => setPermissionsSelection([perm.key], !checked)
                              }
                            >
                              <TableCell>
                                <Checkbox
                                  disabled={isEditingSystemRole}
                                  checked={checked}
                                  onCheckedChange={(val) =>
                                    setPermissionsSelection([perm.key], Boolean(val))
                                  }
                                  onClick={(event) => event.stopPropagation()}
                                  aria-label={m.roles_select_permission({ key: perm.key })}
                                />
                              </TableCell>
                              <TableCell className="whitespace-normal">
                                <span className="block sm:hidden">{perm.label}</span>
                                <span className="max-sm:text-muted-foreground font-mono text-xs wrap-anywhere">
                                  {perm.key}
                                </span>
                              </TableCell>
                              <TableCell className="hidden whitespace-normal sm:table-cell">
                                {perm.label}
                              </TableCell>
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
        <FormField
          form={form}
          name="scopeOverrides"
          render={({ field }) => (
            <FormItem>
              {incompatiblePermissions.length > 0 && (
                <p role="alert" className="text-destructive text-sm">
                  {m.roles_global_permissions({ permissions: incompatiblePermissions.join(', ') })}
                </p>
              )}
              <ScopeOverrides
                dataScope={dataScope}
                overrides={scopeOverrides}
                onChange={field.handleChange}
                permissions={Object.values(PERMISSION_GROUPS)
                  .flat()
                  .filter(({ key }) => watchedPermissions.includes(key))}
                canReadDepartments={canReadDepartments}
                disabled={isEditingSystemRole}
              />
              <FormMessage />
            </FormItem>
          )}
        />
      </EditorDialog>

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
        title={m.roles_delete_title()}
        desc={m.roles_delete_desc({ name: deletingRole ? displayRoleName(deletingRole) : '' })}
        confirmText={m.roles_confirm_delete()}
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
