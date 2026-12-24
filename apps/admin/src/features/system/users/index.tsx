import { Can, canUseOptionalAction, evaluateUserPermission } from '@/components/can'
import { DataTable } from '@/components/data-table'
import { EditorDialog } from '@/components/editor-dialog'
import { ListFilterSelect } from '@/components/list-filter-select'
import { PasswordInput } from '@/components/password-input'
import { RowActionList } from '@/components/row-actions'
import {
  getListQueryState,
  ListPageShell,
  toPaginationState,
} from '@/components/shells/list-page-shell'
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
import { CodeBlockCopyButton } from '@/components/ui/code-block'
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useAiListSearch, useAiPageSelection, useDisableSelection } from '@/config/ai.gen'
import { useDepartmentOptions, installed as departmentsInstalled } from '@/config/departments.gen'
import { batchImportAction, UserExportButton, UserTransferDialogs } from '@/config/exports.gen'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { useDetailDrawer } from '@/hooks/use-detail-drawer'
import { useRouteKeywordPagination } from '@/hooks/use-list-pagination'
import { useListTable } from '@/hooks/use-list-table'
import { useRowHighlight } from '@/hooks/use-row-highlight'
import { dictQueryOptions } from '@/lib/dict-query'
import { applyServerError } from '@/lib/error-handler'
import { LocalizedPasswordSchema, LocalizedUsernameSchema } from '@/lib/form-validation'
import { formatDateTime } from '@/lib/format-date'
import { usersPageInput } from '@/lib/list-search'
import { orpc, orpcClient } from '@/lib/orpc'
import {
  displayUserDepartment,
  displayUserName,
  displayDepartmentName,
  displayRoleName,
  displayDictLabel,
} from '@/lib/preset-labels'
import {
  RECORD_STATUS_DICT_CODE,
  RECORD_STATUS_LABELS,
  RECORD_STATUS_OPTIONS,
} from '@/lib/record-status'
import { updateSelectedIds } from '@/lib/selected-ids'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { type AdminColumnDef } from '@/lib/table'
import { type DisplayPreferences } from '@/lib/table-display'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { revalidateLogic, useForm } from '@tanstack/react-form'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Crown,
  KeyRound,
  MonitorSmartphone,
  Pencil,
  Plus,
  Power,
  PowerOff,
  ShieldCheck,
  ShieldQuestionMark,
  Trash2,
} from 'lucide-react'
import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import {
  CreateUserInputSchema,
  EmailSchema,
  RecordStatusSchema,
  type AdminUser,
  type RecordStatus,
} from '@verluma/contract'

import { RoleScopeSummary } from '../roles/role-scope'
import { AccessDiagnosisDrawer } from './access-diagnosis-drawer'
import { PasswordActions } from './password-field'
import { ResetPasswordDialog } from './reset-password-dialog'
import {
  readSavedUsersViews,
  writeSavedUsersViews,
  type SavedUsersView,
  type SavedUsersViews,
} from './saved-views'
import { SavedViewsControl } from './saved-views-control'
import type { UsersExportSelection } from './transfer-types'
import { UserSessionsDrawer } from './user-sessions-drawer'

const NONE_DEPT_VALUE = '__none__'

const ROLES_PAGE_SIZE = 10
const diagnosisPermissions = ['user:read', 'user:write', 'role:read'] as const
// 批量启停、删除的契约都限制为 100 人，不拆分写请求。
const BATCH_LIMIT = 100

const userFormSchema = CreateUserInputSchema.pick({ name: true })
  .extend({
    mode: z.enum(['create', 'edit']),
    email: z.union([z.literal(''), EmailSchema]),
    username: LocalizedUsernameSchema,
    password: z.string(),
    mustChangePassword: z.boolean(),
    departmentId: z.string(),
    status: RecordStatusSchema,
  })
  .superRefine((data, ctx) => {
    if (data.mode !== 'create' && data.password.length === 0) {
      return
    }
    const parsed = LocalizedPasswordSchema.safeParse(data.password)
    if (parsed.success) {
      return
    }
    for (const issue of parsed.error.issues) {
      ctx.addIssue({ code: 'custom', path: ['password'], message: issue.message })
    }
  })

function createUserFormDefaults(): z.input<typeof userFormSchema> {
  return {
    mode: 'create',
    name: '',
    email: '',
    username: '',
    password: '',
    mustChangePassword: true,
    departmentId: NONE_DEPT_VALUE,
    status: 'active',
  }
}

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
  const userId = useAuthStore((state) => state.auth.user?.id)
  return userId ? <UsersList key={userId} userId={userId} /> : null
}

function UsersList({ userId }: { readonly userId: string }) {
  const queryClient = useQueryClient()
  const currentUser = useAuthStore((state) => state.auth.user)
  const canWrite = evaluateUserPermission(currentUser, 'user:write')
  const canReadDepartments =
    departmentsInstalled && canUseOptionalAction(currentUser, 'department:read')
  const canDiagnose = evaluateUserPermission(currentUser, diagnosisPermissions, 'all')
  const [savedViews, setSavedViews] = useState(() => readSavedUsersViews(userId))
  const defaultView = savedViews.views.find((view) => view.name === savedViews.defaultName)
  const { listPagination, keyword, changeKeyword, filters, changeFilters } =
    useRouteKeywordPagination(defaultView)
  const initialView = filters.view === 'all' ? undefined : defaultView
  const [activeViewName, setActiveViewName] = useState(initialView?.name)
  const [viewDisplay, setViewDisplay] = useState<DisplayPreferences | undefined>(
    initialView?.display,
  )
  const searchInput = useRef<HTMLInputElement>(null)
  const [importing, setImporting] = useState(false)
  const [exportSelection, setExportSelection] = useState<UsersExportSelection | null>(null)
  const { status } = filters
  const departmentId = departmentsInstalled ? filters.departmentId : undefined
  const [departmentFilterSearch, setDepartmentFilterSearch] = useState('')
  const debouncedDepartmentFilterSearch = useDebouncedValue(departmentFilterSearch.trim(), 250)
  const [departmentFilterLoaded, setDepartmentFilterLoaded] = useState(false)
  const [departmentFilterFallback, setDepartmentFilterFallback] = useState(
    departmentId === defaultView?.departmentId ? (defaultView?.departmentLabel ?? '') : '',
  )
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
  const sessionsDrawer = useDetailDrawer<AdminUser>()
  const diagnosisDrawer = useDetailDrawer<AdminUser>()

  const sortBy = filters.sortBy ?? 'createdAt'
  const sortOrder = filters.sortBy ? (filters.sortOrder ?? 'desc') : 'desc'
  function changeSort(id: string) {
    if (id !== 'name' && id !== 'createdAt') {
      return
    }
    const order =
      id === sortBy ? (sortOrder === 'asc' ? 'desc' : 'asc') : id === 'name' ? 'asc' : 'desc'
    changeFilters({ sortBy: id, sortOrder: order })
  }

  const listQuery = useQuery({
    ...orpc.users.list.queryOptions({ input: usersPageInput(filters, departmentsInstalled) }),
    placeholderData: keepPreviousData,
  })
  useAiListSearch(
    '/system/users',
    (nextKeyword, nextStatus) => {
      if ((nextKeyword ?? '') !== keyword || nextStatus !== status) {
        changeFilters({ keyword: nextKeyword, status: nextStatus })
      }
    },
    { keyword, status, departmentId },
    listQuery,
  )
  const filterDepartmentsQuery = useDepartmentOptions(
    debouncedDepartmentFilterSearch || undefined,
    canReadDepartments && (departmentFilterLoaded || Boolean(departmentId)),
    50,
  )
  const formDepartmentsQuery = useDepartmentOptions(
    debouncedDepartmentSearch || undefined,
    dialogOpen && canReadDepartments,
    50,
  )
  const statusDictQuery = useQuery(dictQueryOptions(RECORD_STATUS_DICT_CODE))
  const rolesQuery = useQuery({
    ...orpc.roles.list.queryOptions({
      input: {
        page: rolePage,
        pageSize: ROLES_PAGE_SIZE,
        status: 'active',
        keyword: roleKeyword.trim() || undefined,
      },
    }),
    enabled: Boolean(assigningUser),
  })

  const items = listQuery.data?.items ?? EMPTY_ARRAY
  // 状态和可选值来自账号契约，字典仅覆盖匹配状态的展示标签。
  const statusItems = statusDictQuery.isError ? undefined : statusDictQuery.data?.items
  const statusLabels = new Map(
    statusItems?.map(({ value, label }) => [
      value,
      displayDictLabel(RECORD_STATUS_DICT_CODE, value, label),
    ]),
  )
  const statusOptions = RECORD_STATUS_OPTIONS.map(({ value, label }) => ({
    value,
    label: statusLabels.get(value) ?? label,
  }))
  const selectableIds = items
    .filter((user) => user.id !== currentUser?.id && !user.isSuperAdmin)
    .map((user) => user.id)
  const allSelected =
    selectableIds.length > 0 && selectableIds.every((id) => selectedIds.includes(id))

  const pageCount = selectableIds.filter((id) => selectedIds.includes(id)).length
  const otherCount = selectedIds.length - pageCount
  const [matchedIds, setMatchedIds] = useState<readonly string[]>([])
  const [selecting, setSelecting] = useState(false)
  const selectionRequest = useRef<AbortController | null>(null)
  useEffect(() => {
    // 首次加载时空选择保持同一引用，避免把筛选初始化误报为用户改选。
    setSelectedIds((selected) => (selected.length ? [] : selected))
    setBatchConfirm(null)
    setMatchedIds([])
    setSelecting(false)
    return () => selectionRequest.current?.abort()
  }, [keyword, status, departmentId, canWrite])

  const form = useForm({
    onSubmit: async ({ value }) => {
      // TanStack Form 提交的是校验前的原值，写入时取契约规范化后的邮箱。
      await saveMutation.mutateAsync(userFormSchema.parse(value))
    },
    validationLogic: revalidateLogic(),
    validators: { onDynamic: userFormSchema },
    defaultValues: createUserFormDefaults(),
  })

  function openCreateDialog() {
    setEditingUser(null)
    setDepartmentSearch('')
    setDepartmentFallback('')
    form.reset(createUserFormDefaults())
    setDialogOpen(true)
  }

  function openEditDialog(user: AdminUser) {
    setEditingUser(user)
    setDepartmentSearch('')
    setDepartmentFallback(displayUserDepartment(user) ?? '')
    form.reset(
      {
        mode: 'edit',
        name: user.name,
        email: user.email ?? '',
        username: user.username,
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
    mutationFn: (values: z.output<typeof userFormSchema>) => {
      const departmentId =
        values.departmentId && values.departmentId !== NONE_DEPT_VALUE ? values.departmentId : null
      if (editingUser) {
        return orpcClient.users.update({
          id: editingUser.id,
          name: values.name,
          email: values.email || null,
          username: values.username,
          // 编辑资料时只在明确变更归属或状态后提交，避免误触调岗检查或覆盖并发调整。
          ...(canReadDepartments && departmentId !== editingUser.departmentId
            ? { departmentId }
            : {}),
          ...(values.status !== editingUser.status ? { status: values.status } : {}),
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
    onSuccess: (_data, values) => {
      toast.success(editingUser ? m.users_updated() : m.users_created())
      if (editingUser) {
        flashRow(editingUser.id)
      }
      void queryClient.invalidateQueries({ queryKey: orpc.users.list.key() })
      if (editingUser && values.status === 'disabled') {
        void queryClient.invalidateQueries({ queryKey: orpc.users.listSessions.key() })
      }
    },
  })

  const originalRoleIds = assigningUser?.roleIds ?? EMPTY_ARRAY
  const addRoleIds = selectedRoleIds.filter((id) => !originalRoleIds.includes(id))
  const removeRoleIds = originalRoleIds.filter((id) => !selectedRoleIds.includes(id))
  const assignRolesMutation = useMutation({
    mutationFn: () => {
      if (!assigningUser) {
        throw new Error(m.users_target_missing())
      }
      return orpcClient.users.assignRoles({
        id: assigningUser.id,
        addRoleIds,
        removeRoleIds,
      })
    },
    onSuccess: () => {
      toast.success(m.users_roles_updated())
      setAssigningUser(null)
      void queryClient.invalidateQueries({ queryKey: orpc.roles.listMembers.key() })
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
          ? m.users_batch_enabled({ count: data.updatedCount })
          : m.users_batch_disabled({ count: data.updatedCount }),
      )
      setSelectedIds([])
      setBatchConfirm(null)
      void queryClient.invalidateQueries({ queryKey: orpc.users.list.key() })
      if (input.status === 'disabled') {
        void queryClient.invalidateQueries({ queryKey: orpc.users.listSessions.key() })
      }
    },
    onError: (err) => applyServerError(err),
  })

  const batchRemoveMutation = useMutation({
    mutationFn: (ids: string[]) => orpcClient.users.batchRemove({ ids }),
    onSuccess: (data) => {
      toast.success(m.users_batch_removed({ count: data.deletedCount }))
      setSelectedIds([])
      setBatchConfirm(null)
      void queryClient.invalidateQueries({ queryKey: orpc.users.list.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.users.listSessions.key() })
    },
    onError: (err) => applyServerError(err),
  })

  const removeMutation = useMutation({
    mutationFn: (id: string) => orpcClient.users.remove({ id }),
    onSuccess: () => {
      toast.success(m.users_deleted())
      setDeletingUser(null)
      setSelectedIds([])
      void queryClient.invalidateQueries({ queryKey: orpc.users.list.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.users.listSessions.key() })
    },
    onError: (err) => applyServerError(err),
  })

  function toggleRoleSelection(roleId: string, checked: boolean) {
    setSelectedRoleIds((prev) => updateSelectedIds(prev, [roleId], checked))
  }

  function changeRoleKeyword(value: string) {
    setRoleKeyword(value)
    setRolePage(1)
  }

  function toggleVisibleRoles(checked: boolean) {
    const visibleIds = roleOptions.map((role) => role.id)
    setSelectedRoleIds((prev) => updateSelectedIds(prev, visibleIds, checked))
  }

  const total = listQuery.data?.pagination.total ?? 0
  const batchBusy = selecting || batchStatusMutation.isPending || batchRemoveMutation.isPending
  const selectionBlocked =
    batchBusy ||
    diagnosisDrawer.open ||
    dialogOpen ||
    Boolean(batchConfirm || assigningUser || deletingUser || resettingUser)
  const verifying = useAiPageSelection(
    '/system/users',
    canWrite ? selectedIds : EMPTY_ARRAY,
    departmentsInstalled && canWrite
      ? {
          blocked: selectionBlocked,
          keyword,
          status,
          departmentId,
          total,
          items,
          page: filters.page,
          pageSize: filters.pageSize,
          loading: listQuery.isFetching || listQuery.isPlaceholderData,
          failed: listQuery.isError,
          applyFilters: (id) => {
            setActiveViewName(undefined)
            setDepartmentFilterFallback('')
            setDepartmentFilterSearch('')
            changeFilters({ keyword: undefined, status: 'disabled', departmentId: id })
          },
          select: setSelectedIds,
        }
      : undefined,
  )
  const disableSelection = useDisableSelection(
    canWrite ? selectedIds : EMPTY_ARRAY,
    selectionBlocked || verifying,
  )
  const batchPending = batchBusy || verifying || disableSelection.submitting
  function toggleUsers(ids: string[], checked: boolean) {
    const next = updateSelectedIds(selectedIds, ids, checked)
    if (next.length > BATCH_LIMIT) {
      toast.error(m.users_batch_select_limit())
      return
    }
    setSelectedIds(next)
  }

  async function selectMatches() {
    const controller = new AbortController()
    selectionRequest.current = controller
    setSelecting(true)
    try {
      const result = await orpcClient.users.list(
        {
          ...usersPageInput(filters, departmentsInstalled),
          page: 1,
          pageSize: BATCH_LIMIT,
        },
        { signal: controller.signal },
      )
      if (controller.signal.aborted) {
        return
      }
      if (
        result.pagination.total !== result.items.length ||
        result.items.length !== total ||
        selectedIds.some((id) => !result.items.some((user) => user.id === id))
      ) {
        toast.error(m.users_batch_list_changed())
        return
      }
      const ids = result.items
        .filter((user) => user.id !== userId && !user.isSuperAdmin)
        .map((user) => user.id)
      setMatchedIds(ids)
      setSelectedIds(ids)
    } catch (error) {
      if (!controller.signal.aborted) {
        applyServerError(error)
      }
    } finally {
      if (!controller.signal.aborted) {
        setSelecting(false)
      }
    }
  }

  const columns: AdminColumnDef<AdminUser>[] = [
    ...(canWrite
      ? [
          {
            id: 'select',
            header: () => (
              <Checkbox
                aria-label={m.users_select_all()}
                checked={allSelected}
                indeterminate={pageCount > 0 && !allSelected}
                disabled={batchPending || listQuery.isPlaceholderData || selectableIds.length === 0}
                onCheckedChange={(value) => toggleUsers(selectableIds, Boolean(value))}
              />
            ),
            meta: { className: 'w-10 text-center' },
            cell: ({ row }) => {
              const selectable = row.original.id !== currentUser?.id && !row.original.isSuperAdmin
              return (
                <Checkbox
                  aria-label={m.users_select_one({ name: displayUserName(row.original) })}
                  checked={selectedIds.includes(row.original.id)}
                  disabled={!selectable || batchPending || listQuery.isPlaceholderData}
                  onCheckedChange={(value) => toggleUsers([row.original.id], Boolean(value))}
                />
              )
            },
          } satisfies AdminColumnDef<AdminUser>,
        ]
      : []),
    {
      accessorKey: 'name',
      header: m.users_col_identity(),
      meta: { className: 'min-w-56' },
      cell: ({ row }) => (
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5 font-medium">
            <span className="max-w-56 truncate" title={displayUserName(row.original)}>
              {displayUserName(row.original)}
            </span>
            {row.original.isSuperAdmin && (
              <Badge variant="secondary">
                <Crown aria-hidden="true" />
                {m.users_badge_super_admin()}
              </Badge>
            )}
            {row.original.twoFactorEnabled && (
              <Badge variant="outline">{m.users_badge_2fa()}</Badge>
            )}
            {row.original.mustChangePassword && (
              <StatusBadge tone="warning">{m.users_badge_must_change()}</StatusBadge>
            )}
          </div>
          <div className="text-muted-foreground flex max-w-44 items-center gap-x-1.5 font-mono text-xs sm:max-w-80">
            <span className="max-w-24 shrink-0 truncate sm:max-w-36" title={row.original.username}>
              {row.original.username
                ? m.users_account({ username: row.original.username })
                : m.users_no_username()}
            </span>
            {row.original.username && (
              <CodeBlockCopyButton
                key={row.original.username}
                value={row.original.username}
                aria-label={m.list_copy_field({ field: m.users_field_username() })}
                className="text-muted-foreground -my-1 -ms-1 group-hover/data-table-row:opacity-100 focus-visible:opacity-100 data-copied:opacity-100 [@media(hover:hover)]:opacity-0"
              />
            )}
            {row.original.email && (
              <span className="border-border truncate border-s ps-1.5" title={row.original.email}>
                {row.original.email}
              </span>
            )}
          </div>
        </div>
      ),
    },
    ...(departmentsInstalled
      ? [
          {
            accessorKey: 'departmentName',
            header: m.users_department_label(),
            meta: { className: 'w-40' },
            cell: ({ row }) => displayUserDepartment(row.original) ?? m.users_unassigned(),
          } satisfies AdminColumnDef<AdminUser>,
        ]
      : []),
    {
      accessorKey: 'roleCodes',
      header: m.users_col_roles(),
      meta: { className: 'w-44 text-center' },
      cell: ({ row }) => (
        <div className="flex flex-wrap justify-center gap-1">
          {row.original.roleBindingsHidden ? (
            <span className="text-muted-foreground text-xs">{m.users_hidden_roles()}</span>
          ) : row.original.roleCodes.length > 0 ? (
            row.original.roleCodes.map((code) => (
              <Badge key={code} variant="outline" className="font-mono text-[0.6875rem]">
                {code}
              </Badge>
            ))
          ) : (
            <span className="text-muted-foreground text-xs">{m.users_unassigned()}</span>
          )}
        </div>
      ),
    },
    {
      accessorKey: 'status',
      header: m.users_col_status(),
      meta: { className: 'w-24 text-center' },
      cell: ({ row }) => <UserStatusBadge status={row.original.status} />,
    },
    {
      accessorKey: 'createdAt',
      header: m.users_col_created(),
      meta: { className: 'w-[168px] text-center' },
      cell: ({ row }) => (
        <time className="text-muted-foreground text-xs tabular-nums">
          {formatDateTime(row.original.createdAt)}
        </time>
      ),
    },
    {
      id: 'actions',
      header: m.users_col_actions(),
      cell: ({ row }) => {
        const user = row.original
        const isSelf = user.id === currentUser?.id
        return (
          <Can permission="user:write">
            {({ allowed, reason }) => {
              const rolesDisabledReason =
                reason ??
                (user.roleBindingsHidden ? m.users_hidden_roles() : undefined) ??
                (isSelf && !currentUser.isSuperAdmin ? m.users_guard_self_roles() : undefined)
              const deleteDisabledReason =
                reason ??
                (user.isSuperAdmin
                  ? m.users_guard_super_admin_delete()
                  : isSelf
                    ? m.users_guard_self_delete()
                    : undefined)

              return (
                <RowActionList
                  actions={[
                    {
                      label: m.users_online_sessions(),
                      icon: MonitorSmartphone,
                      onClick: () => sessionsDrawer.show(user),
                    },
                    ...(allowed
                      ? [
                          {
                            label: m.users_edit(),
                            icon: Pencil,
                            onClick: () => openEditDialog(user),
                          },
                        ]
                      : []),
                    {
                      label: m.users_assign_roles(),
                      icon: ShieldCheck,
                      disabledReason: rolesDisabledReason,
                      onClick: () => openAssignRolesDialog(user),
                    },
                    ...(canDiagnose
                      ? [
                          {
                            label: m.users_diagnose(),
                            icon: ShieldQuestionMark,
                            onClick: () => diagnosisDrawer.show(user),
                          },
                        ]
                      : []),
                    ...(allowed
                      ? [
                          {
                            label: m.users_reset_password(),
                            icon: KeyRound,
                            onClick: () => setResettingUser(user),
                          },
                        ]
                      : []),
                    {
                      label: m.users_delete(),
                      icon: Trash2,
                      tone: 'destructive',
                      disabledReason: deleteDisabledReason,
                      onClick: () => setDeletingUser(user),
                    },
                  ]}
                />
              )
            }}
          </Can>
        )
      },
    },
  ]

  const { flashRow, highlight } = useRowHighlight()
  const { table, display } = useListTable(
    'users',
    { data: items, columns },
    viewDisplay ? { value: viewDisplay, onChange: setViewDisplay } : undefined,
  )
  const departmentItems = filterDepartmentsQuery.data?.items ?? EMPTY_ARRAY
  const departmentOptions = departmentItems.map((dept) => ({
    value: dept.id,
    label: m.users_department_option({ name: displayDepartmentName(dept), code: dept.code }),
  }))

  function commitViews(next: SavedUsersViews) {
    writeSavedUsersViews(userId, next)
    setSavedViews(next)
  }

  function applyView(view: SavedUsersView | undefined) {
    setActiveViewName(view?.name)
    setViewDisplay(view?.display)
    changeFilters({
      keyword: undefined,
      status: view?.status,
      departmentId: departmentsInstalled ? view?.departmentId : undefined,
    })
    setDepartmentFilterFallback(view?.departmentLabel ?? '')
    setDepartmentFilterSearch('')
    setSelectedIds([])
  }

  function saveView(name: string) {
    const view: SavedUsersView = {
      name,
      status,
      departmentId,
      departmentLabel:
        departmentItems.find((department) => department.id === departmentId)?.name ??
        departmentFilterFallback,
      display: {
        columnWidths: display.columnWidths,
        densityOverride: display.density,
        pinActionsOverride: display.pinActions,
        hiddenColumns: display.columns.flatMap((column) => (column.visible ? [] : [column.id])),
      },
    }
    commitViews({ ...savedViews, views: [...savedViews.views, view] })
    setActiveViewName(name)
    setViewDisplay(view.display)
  }

  function removeView(name: string) {
    const removed = savedViews.views.find((view) => view.name === name)
    if (!removed) {
      return
    }
    toast.success(m.users_removed_view({ name }), {
      action: {
        label: m.list_undo(),
        onClick: () => {
          const current = readSavedUsersViews(userId)
          if (current.views.some((view) => view.name === name)) {
            toast.error(m.users_saved_views_duplicate())
            return
          }
          commitViews({
            views: [...current.views, removed],
            defaultName:
              current.defaultName ?? (savedViews.defaultName === name ? name : undefined),
          })
        },
      },
    })
    commitViews({
      views: savedViews.views.filter((view) => view.name !== name),
      defaultName: savedViews.defaultName === name ? undefined : savedViews.defaultName,
    })
    if (activeViewName === name) {
      applyView(undefined)
    }
  }

  function openExport() {
    // 搜索框可能仍在防抖，读取用户看到的关键词并提交给列表。
    const latestKeyword = searchInput.current?.value ?? keyword
    if (latestKeyword !== keyword) {
      changeKeyword(latestKeyword)
    }
    setExportSelection({
      filters: {
        ...(latestKeyword.trim() ? { keyword: latestKeyword.trim() } : {}),
        ...(status ? { status } : {}),
        ...(departmentId ? { departmentId } : {}),
      },
      departmentLabel:
        departmentOptions.find(({ value }) => value === departmentId)?.label ??
        departmentFilterFallback,
      visibleColumns: table.getVisibleLeafColumns().map(({ id }) => id),
    })
  }

  const formDepartmentOptions = (formDepartmentsQuery.data?.items ?? EMPTY_ARRAY).map((dept) => ({
    value: dept.id,
    label: m.users_department_option({ name: displayDepartmentName(dept), code: dept.code }),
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
      {disableSelection.control}
      <UserTransferDialogs
        importing={importing}
        exportSelection={exportSelection}
        closeImport={() => setImporting(false)}
        closeExport={() => setExportSelection(null)}
      />
      <ListPageShell
        onClearSearch={
          keyword || status || departmentId
            ? () => {
                changeFilters({ keyword: undefined, status: undefined, departmentId: undefined })
                setDepartmentFilterSearch('')
                setDepartmentFilterFallback('')
                setActiveViewName(undefined)
              }
            : undefined
        }
        emptyTitle={m.users_empty_heading()}
        emptyAction={
          <Can permission="user:write">
            <Button size="sm" onClick={() => openCreateDialog()}>
              <Plus />
              {m.users_empty_create()}
            </Button>
          </Can>
        }
        tableDisplay={display}
        savedViews={
          <SavedViewsControl
            saved={savedViews}
            activeName={filters.view === 'all' ? undefined : activeViewName}
            onApply={applyView}
            onSave={saveView}
            onDefaultChange={(defaultName) => commitViews({ ...savedViews, defaultName })}
            onRemove={removeView}
          />
        }
        responsiveToolbar={{
          search: (
            <TableSearchInput
              value={keyword}
              onChange={changeKeyword}
              inputRef={searchInput}
              placeholder={m.users_search_placeholder()}
            />
          ),
          inlineFilters: (
            <ListFilterSelect<RecordStatus>
              value={status}
              onValueChange={(value) => {
                changeFilters({ status: value })
              }}
              options={statusOptions}
              allLabel={m.users_all_status()}
            />
          ),
          secondaryAction: canWrite ? batchImportAction(() => setImporting(true)) : undefined,
        }}
        actions={
          <>
            <UserExportButton onClick={openExport} />
            <Can permission="user:write">
              <Button size="lg" onClick={openCreateDialog}>
                <Plus className="size-4" />
                {m.users_create()}
              </Button>
            </Can>
          </>
        }
        filterPanel={
          canReadDepartments && (
            <div className="space-y-1.5">
              <p className="text-muted-foreground text-xs font-medium">
                {m.users_department_label()}
              </p>
              <ListFilterSelect
                value={departmentId}
                onValueChange={(value) => {
                  changeFilters({ departmentId: value })
                  setDepartmentFilterSearch('')
                  setDepartmentFilterFallback(
                    value ? (departmentItems.find((dept) => dept.id === value)?.name ?? '') : '',
                  )
                }}
                options={departmentOptions}
                allLabel={m.users_all_departments()}
                className="w-full"
                searchable
                onSearchChange={setDepartmentFilterSearch}
                onOpenChange={(open) => {
                  if (open) {
                    setDepartmentFilterLoaded(true)
                  }
                }}
                loading={filterDepartmentsQuery.isFetching}
                fallbackLabel={departmentFilterFallback || undefined}
                searchPlaceholder={m.users_search_department()}
              />
            </div>
          )
        }
        filterCount={Number(Boolean(departmentId))}
        filterChips={
          departmentId
            ? [
                {
                  key: 'department',
                  label: m.users_department_chip({
                    name:
                      departmentFilterFallback ||
                      departmentItems.find((dept) => dept.id === departmentId)?.name ||
                      m.users_selected(),
                  }),
                  onRemove: () => {
                    changeFilters({ departmentId: undefined })
                    setDepartmentFilterFallback('')
                    setDepartmentFilterSearch('')
                  },
                },
              ]
            : []
        }
        onResetFilters={() => {
          changeFilters({ departmentId: undefined })
          setDepartmentFilterFallback('')
          setDepartmentFilterSearch('')
        }}
        {...getListQueryState(listQuery, items.length)}
        pagination={toPaginationState(
          listQuery.data?.pagination,
          listPagination.page,
          listPagination.setPage,
          listPagination.handlePageSizeChange,
        )}
        selectionActions={
          canWrite && selectedIds.length > 0 ? (
            <Can permission="user:write">
              <div className="bg-card flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs shadow-[0_-6px_16px_-12px_var(--border)] sm:px-4">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span
                    role="status"
                    className="bg-primary text-primary-foreground rounded-md px-2 py-1 font-medium tabular-nums"
                  >
                    {m.users_selected_count({ count: selectedIds.length })}
                  </span>
                  {otherCount > 0 && (
                    <span className="text-muted-foreground">
                      {m.users_batch_elsewhere({ count: otherCount })}
                    </span>
                  )}
                  {allSelected &&
                    total > items.length &&
                    (total > BATCH_LIMIT ? (
                      <span className="text-muted-foreground">{m.users_batch_select_limit()}</span>
                    ) : (
                      selectedIds.length < total &&
                      (matchedIds.length === 0 ||
                        matchedIds.some((id) => !selectedIds.includes(id))) && (
                        <Button
                          size="xs"
                          variant="link"
                          disabled={batchPending || listQuery.isFetching}
                          onClick={() => void selectMatches()}
                        >
                          {m.users_batch_select_matches()}
                        </Button>
                      )
                    ))}
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={batchPending}
                    onClick={() => setSelectedIds([])}
                  >
                    {m.users_clear_selection()}
                  </Button>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={batchPending}
                    onClick={() =>
                      batchStatusMutation.mutate({ ids: selectedIds, status: 'active' })
                    }
                  >
                    <Power className="size-3.5" />
                    {m.users_batch_enable()}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={batchPending}
                    onClick={() => setBatchConfirm('disable')}
                  >
                    <PowerOff className="size-3.5" />
                    {m.users_batch_disable()}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={batchPending}
                    onClick={() => setBatchConfirm('remove')}
                  >
                    <Trash2 className="size-3.5" />
                    {m.users_batch_remove()}
                  </Button>
                </div>
              </div>
            </Can>
          ) : null
        }
      >
        {/* 表格实例保持同一引用，通过上下文让状态单元格跟随字典刷新。 */}
        <UserStatusLabels value={statusLabels}>
          <DataTable
            table={table}
            sort={{
              id: sortBy,
              order: sortOrder,
              onChange: changeSort,
              columns: ['name', 'createdAt'],
            }}
            getRowProps={({ original }) => ({
              'data-state': selectedIds.includes(original.id) ? 'selected' : undefined,
              className: highlight(original.id),
            })}
          />
        </UserStatusLabels>
      </ListPageShell>

      <EditorDialog
        open={dialogOpen}
        form={form}
        title={editingUser ? m.users_edit_title() : m.users_create_title()}
        saveLabel={m.users_save()}
        className="sm:max-w-md"
        onClose={() => setDialogOpen(false)}
        onCreateAnother={editingUser ? undefined : openCreateDialog}
      >
        <FormField
          form={form}
          name="name"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{m.users_field_name()}</FormLabel>
              <FormControl>
                <Input
                  placeholder={m.users_name_placeholder()}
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
              <FormLabel>{m.users_field_username()}</FormLabel>
              <FormControl>
                <Input
                  placeholder={m.users_username_placeholder()}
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
              <FormLabel>{m.users_field_email()}</FormLabel>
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
                  <FormLabel>{m.users_field_initial_password()}</FormLabel>
                  <FormControl>
                    <PasswordInput
                      placeholder={m.users_password_placeholder()}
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
                    {m.users_force_change_password()}
                  </label>
                  <FormMessage />
                </FormItem>
              )}
            />
          </>
        ) : null}
        {canReadDepartments && (
          <FormField
            form={form}
            name="departmentId"
            render={({ field }) => (
              <FormItem>
                <FormLabel>{m.users_department_label()}</FormLabel>
                <FormControl>
                  <Combobox
                    value={field.state.value ?? NONE_DEPT_VALUE}
                    onValueChange={(next) => {
                      field.handleChange(next)
                      setDepartmentSearch('')
                      setDepartmentFallback(
                        next === NONE_DEPT_VALUE
                          ? ''
                          : (formDepartmentOptions.find((option) => option.value === next)?.label ??
                              ''),
                      )
                    }}
                    options={[
                      { value: NONE_DEPT_VALUE, label: m.users_no_department() },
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
                    placeholder={m.users_search_own_department()}
                    emptyMessage={m.users_no_matching_department()}
                    className="w-full"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        )}
        <FormField
          form={form}
          name="status"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{m.users_field_status()}</FormLabel>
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
      </EditorDialog>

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
            <DialogTitle>
              {m.users_assign_title({ name: assigningUser ? displayUserName(assigningUser) : '' })}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <TableSearchInput
                value={roleKeyword}
                onChange={changeRoleKeyword}
                placeholder={m.users_assign_search()}
                className="sm:w-64"
              />
              <p className="text-muted-foreground text-xs">
                {m.users_assign_selected({ count: selectedRoleIds.length })}
                {hiddenSelectedCount > 0
                  ? m.users_assign_hidden({ count: hiddenSelectedCount })
                  : ''}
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
                        aria-label={m.users_assign_select_all()}
                      />
                    </TableHead>
                    <TableHead className="min-w-40">{m.users_col_roles()}</TableHead>
                    <TableHead className="text-center">{m.users_assign_col_scope()}</TableHead>
                    <TableHead className="text-end">{m.users_assign_col_permissions()}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rolesQuery.isLoading ? (
                    <TableRow>
                      <TableCell colSpan={4} className="text-muted-foreground h-24 text-center">
                        {m.users_roles_loading()}
                      </TableCell>
                    </TableRow>
                  ) : rolesQuery.isError ? (
                    <TableRow>
                      <TableCell colSpan={4} className="text-muted-foreground h-24 text-center">
                        {m.users_roles_load_failed()}
                        <Button
                          type="button"
                          variant="link"
                          size="sm"
                          className="h-auto p-0 align-baseline"
                          onClick={() => void rolesQuery.refetch()}
                        >
                          {m.users_retry()}
                        </Button>
                      </TableCell>
                    </TableRow>
                  ) : roleOptions.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={4} className="text-muted-foreground h-24 text-center">
                        {m.users_roles_empty()}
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
                              aria-label={m.users_assign_select_role({
                                name: displayRoleName(role),
                              })}
                            />
                          </TableCell>
                          <TableCell>
                            <div className="flex flex-col">
                              <span className="font-medium">{displayRoleName(role)}</span>
                              <span className="text-muted-foreground font-mono text-xs">
                                {role.code}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell>
                            <RoleScopeSummary role={role} />
                          </TableCell>
                          <TableCell className="text-end tabular-nums">
                            {m.users_permission_count({ count: role.permissions.length })}
                          </TableCell>
                        </TableRow>
                      )
                    })
                  )}
                </TableBody>
              </Table>
            </div>
            <div className="text-muted-foreground flex items-center justify-between text-xs">
              <span>{m.users_roles_total({ count: rolePageMeta?.total ?? 0 })}</span>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={rolePage <= 1 || rolesQuery.isLoading}
                  onClick={() => setRolePage((current) => Math.max(1, current - 1))}
                >
                  {m.users_prev_page()}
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
                  {m.users_next_page()}
                </Button>
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setAssigningUser(null)}>
              {m.users_cancel()}
            </Button>
            <Button
              disabled={
                assignRolesMutation.isPending || (!addRoleIds.length && !removeRoleIds.length)
              }
              onClick={() => assignRolesMutation.mutate()}
            >
              {m.users_save_roles()}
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

      <UserSessionsDrawer
        user={sessionsDrawer.selected}
        open={sessionsDrawer.open}
        onOpenChange={sessionsDrawer.onOpenChange}
        onOpenChangeComplete={sessionsDrawer.onOpenChangeComplete}
      />
      <Can permission={diagnosisPermissions} mode="all">
        <AccessDiagnosisDrawer drawer={diagnosisDrawer} />
      </Can>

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
              {batchConfirm === 'remove'
                ? m.users_batch_remove_title()
                : m.users_batch_disable_title()}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {batchConfirm === 'remove'
                ? m.users_batch_remove_desc({ count: selectedIds.length })
                : m.users_batch_disable_desc({ count: selectedIds.length })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              disabled={batchStatusMutation.isPending || batchRemoveMutation.isPending}
            >
              {m.users_cancel()}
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
              {batchConfirm === 'remove'
                ? m.users_batch_confirm_delete({ count: selectedIds.length })
                : m.users_batch_confirm_disable({ count: selectedIds.length })}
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
            <AlertDialogTitle>{m.users_delete_title()}</AlertDialogTitle>
            <AlertDialogDescription>
              {m.users_delete_desc({ name: deletingUser ? displayUserName(deletingUser) : '' })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removeMutation.isPending}>
              {m.users_cancel()}
            </AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={removeMutation.isPending}
              onClick={() => {
                if (deletingUser) {
                  removeMutation.mutate(deletingUser.id)
                }
              }}
            >
              {m.users_confirm_delete()}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
