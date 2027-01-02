import { useAiListSearch, useAiPageSelection, useDisableSelection } from '@/app/modules/ai.gen'
import {
  useDepartmentOptions,
  installed as departmentsInstalled,
} from '@/app/modules/departments.gen'
import {
  batchImportAction,
  useImportDisabledReason,
  UserExportButton,
  UserTransferDialogs,
} from '@/app/modules/exports.gen'
import { Can, canUseOptionalAction, evaluateUserPermission } from '@/components/can'
import { DataTable } from '@/components/data-table'
import { ListFilterSelect } from '@/components/list-filter-select'
import { RouteProgressSignal } from '@/components/navigation-progress'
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
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { CodeBlockCopyButton } from '@/components/ui/code-block'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useDetailDrawer } from '@/hooks/use-detail-drawer'
import { useRouteKeywordPagination } from '@/hooks/use-list-pagination'
import { useListTable } from '@/hooks/use-list-table'
import { useRowHighlight } from '@/hooks/use-row-highlight'
import { dictQueryOptions } from '@/lib/dict-query'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { usersPageInput } from '@/lib/list-search'
import { orpc, orpcClient } from '@/lib/orpc'
import {
  displayUserDepartment,
  displayUserName,
  displayDepartmentName,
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
import { useDebouncedValue } from '@tanstack/react-pacer'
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
import {
  createContext,
  lazy,
  Suspense,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { toast } from 'sonner'

import { type AdminUser, type RecordStatus } from '@verluma/contract'

import {
  readSavedUsersViews,
  writeSavedUsersViews,
  type SavedUsersView,
  type SavedUsersViews,
} from './saved-views'
import { SavedViewsControl } from './saved-views-control'
import type { UsersExportSelection } from './transfer-types'

const AccessDiagnosisDrawer = lazy(async () => ({
  default: (await import('./access-diagnosis-drawer')).AccessDiagnosisDrawer,
}))
const AssignRolesDialog = lazy(async () => ({
  default: (await import('./assign-roles-dialog')).AssignRolesDialog,
}))
const ResetPasswordDialog = lazy(async () => ({
  default: (await import('./reset-password-dialog')).ResetPasswordDialog,
}))
const UserFormDialog = lazy(async () => ({
  default: (await import('./user-form-dialog')).UserFormDialog,
}))
const UserSessionsDrawer = lazy(async () => ({
  default: (await import('./user-sessions-drawer')).UserSessionsDrawer,
}))

const diagnosisPermissions = ['user:read', 'user:write', 'role:read'] as const
// 批量启停、删除的契约都限制为 100 人，不拆分写请求。
const BATCH_LIMIT = 100

type BatchConfirmKind = 'disable' | 'remove'

const UserStatusLabels = createContext<ReadonlyMap<string, string> | null>(null)

const UserSelection = createContext<{
  readonly currentId: string
  readonly selectableIds: string[]
  readonly selected: ReadonlySet<string>
  readonly pageCount: number
  readonly disabled: boolean
  readonly toggle: (ids: string[], checked: boolean) => void
} | null>(null)

function UserCheckbox({ user }: { readonly user?: AdminUser }) {
  const selection = useContext(UserSelection)
  if (!selection) {
    return null
  }
  const { selectableIds, selected, pageCount, disabled, toggle } = selection
  if (user) {
    return (
      <Checkbox
        aria-label={m.users_select_one({ name: displayUserName(user) })}
        checked={selected.has(user.id)}
        disabled={disabled || user.id === selection.currentId || user.isSuperAdmin}
        onCheckedChange={(value) => toggle([user.id], Boolean(value))}
      />
    )
  }
  return (
    <Checkbox
      aria-label={m.users_select_all()}
      checked={pageCount > 0 && pageCount === selectableIds.length}
      indeterminate={pageCount > 0 && pageCount < selectableIds.length}
      disabled={disabled || selectableIds.length === 0}
      onCheckedChange={(value) => toggle(selectableIds, Boolean(value))}
    />
  )
}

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

function UserAvatar({ user }: { user: AdminUser }) {
  const image = useAuthStore(({ auth }) => {
    if (user.status !== 'active' || auth.user?.id !== user.id) {
      return user.image
    }
    return auth.pendingAvatar ? auth.pendingAvatar.src : (auth.avatarPreview?.src ?? user.image)
  })
  return (
    <Avatar aria-hidden="true">
      {image && <AvatarImage src={image} alt="" loading="lazy" />}
      <AvatarFallback>{Array.from(displayUserName(user))[0]}</AvatarFallback>
    </Avatar>
  )
}

function UsersList({ userId }: { readonly userId: string }) {
  const queryClient = useQueryClient()
  const currentUser = useAuthStore((state) => state.auth.user)
  const canWrite = evaluateUserPermission(currentUser, 'user:write')
  const canReadDepartments =
    departmentsInstalled && canUseOptionalAction(currentUser, 'department:read')
  const canDiagnose = evaluateUserPermission(currentUser, diagnosisPermissions, 'all')
  const [savedViews, setSavedViews] = useState(() => readSavedUsersViews(userId))
  // 设置默认视图只影响下次进入，当前标签保留打开时的隐式筛选。
  const [defaultView] = useState(() =>
    savedViews.views.find((view) => view.name === savedViews.defaultName),
  )
  // 首次设置默认后，显式切回普通视图仍须在地址中保留 view=all。
  const routeDefaults = defaultView ?? (savedViews.defaultName ? {} : undefined)
  const { listPagination, keyword, changeKeyword, filters, changeFilters } =
    useRouteKeywordPagination(routeDefaults)
  const initialView =
    filters.view === 'all' ||
    filters.keyword ||
    filters.status !== defaultView?.status ||
    filters.departmentId !== defaultView?.departmentId
      ? undefined
      : defaultView
  const [activeViewName, setActiveViewName] = useState(initialView?.name)
  const [viewDisplay, setViewDisplay] = useState<DisplayPreferences | undefined>(
    initialView?.display,
  )
  const searchInput = useRef<HTMLInputElement>(null)
  const importDisabledReason = useImportDisabledReason()
  const [importing, setImporting] = useState(false)
  const [exportSelection, setExportSelection] = useState<UsersExportSelection | null>(null)
  const { status } = filters
  const departmentId = departmentsInstalled ? filters.departmentId : undefined
  const [departmentFilterSearch, setDepartmentFilterSearch] = useState('')
  const [debouncedDepartmentFilterSearch] = useDebouncedValue(departmentFilterSearch.trim(), {
    wait: 250,
  })
  const [departmentFilterLoaded, setDepartmentFilterLoaded] = useState(false)
  const [departmentFilterFallback, setDepartmentFilterFallback] = useState(
    departmentId === defaultView?.departmentId ? (defaultView?.departmentLabel ?? '') : '',
  )
  const [editor, setEditor] = useState<{ user: AdminUser | null } | null>(null)
  const [assigningUser, setAssigningUser] = useState<AdminUser | null>(null)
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
  const filterDepartmentsQuery = useDepartmentOptions(
    debouncedDepartmentFilterSearch || undefined,
    canReadDepartments && (departmentFilterLoaded || Boolean(departmentId)),
    50,
  )
  const statusDictQuery = useQuery(dictQueryOptions(RECORD_STATUS_DICT_CODE))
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
  const selected = new Set(selectedIds)
  const pageCount = selectableIds.filter((id) => selected.has(id)).length
  const allSelected = pageCount > 0 && pageCount === selectableIds.length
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

  function openCreateDialog() {
    setEditor({ user: null })
  }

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

  const total = listQuery.data?.pagination.total ?? 0
  const batchBusy = selecting || batchStatusMutation.isPending || batchRemoveMutation.isPending
  const selectionBlocked =
    batchBusy ||
    diagnosisDrawer.open ||
    editor !== null ||
    Boolean(batchConfirm || assigningUser || deletingUser || resettingUser)
  useAiListSearch(
    '/system/users',
    (nextKeyword, nextStatus) => {
      if ((nextKeyword ?? '') !== keyword || nextStatus !== status) {
        changeFilters({ keyword: nextKeyword, status: nextStatus })
      }
    },
    { keyword, status, departmentId },
    listQuery,
    selectionBlocked || sessionsDrawer.open || importing || Boolean(exportSelection),
  )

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

  const showSessions = sessionsDrawer.show
  const showDiagnosis = diagnosisDrawer.show
  // TanStack flexRender 将列渲染函数用作组件类型，勾选时保持引用稳定，避免整表卸载重建。
  const columns = useMemo<AdminColumnDef<AdminUser>[]>(
    () => [
      ...(canWrite
        ? [
            {
              id: 'select',
              header: () => <UserCheckbox />,
              meta: { className: 'w-10 text-center' },
              cell: ({ row }) => <UserCheckbox user={row.original} />,
            } satisfies AdminColumnDef<AdminUser>,
          ]
        : []),
      {
        accessorKey: 'name',
        header: m.users_col_identity(),
        meta: { className: 'min-w-56' },
        cell: ({ row }) => (
          <div className="flex items-center gap-2">
            <UserAvatar user={row.original} />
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
                <span
                  className="max-w-24 shrink-0 truncate sm:max-w-36"
                  title={row.original.username}
                >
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
                  <span
                    className="border-border truncate border-s ps-1.5"
                    title={row.original.email}
                  >
                    {row.original.email}
                  </span>
                )}
              </div>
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
              cell: ({ row: { original: user } }) => (
                <div className="space-y-1">
                  {displayUserDepartment(user) ??
                    (user.memberships.length ? m.users_hidden_primary() : m.users_unassigned())}
                  {user.memberships
                    .filter(({ id }) => id !== user.departmentId)
                    .map((dept) => (
                      <div key={dept.id} className="text-muted-foreground text-xs">
                        {m.users_secondary_label()} · {displayDepartmentName(dept)}
                      </div>
                    ))}
                </div>
              ),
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
              <RoleDetails user={row.original} />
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
                        onClick: () => showSessions(user),
                      },
                      ...(allowed
                        ? [
                            {
                              label: m.users_edit(),
                              icon: Pencil,
                              onClick: () => setEditor({ user }),
                            },
                          ]
                        : []),
                      {
                        label: m.users_assign_roles(),
                        icon: ShieldCheck,
                        disabledReason: rolesDisabledReason,
                        onClick: () => setAssigningUser(user),
                      },
                      ...(canDiagnose
                        ? [
                            {
                              label: m.users_diagnose(),
                              icon: ShieldQuestionMark,
                              onClick: () => showDiagnosis(user),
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
    ],
    [canWrite, currentUser, canDiagnose, showSessions, showDiagnosis],
  )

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

  return (
    <>
      {disableSelection.control}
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
          secondaryAction: canWrite
            ? batchImportAction(() => setImporting(true), importDisabledReason)
            : undefined,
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
        pagination={toPaginationState(listQuery.data?.pagination, listPagination)}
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
                      (matchedIds.length === 0 || matchedIds.some((id) => !selected.has(id))) && (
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
          <UserSelection
            value={{
              currentId: userId,
              selectableIds,
              selected,
              pageCount,
              disabled: batchPending || listQuery.isPlaceholderData,
              toggle: toggleUsers,
            }}
          >
            <DataTable
              table={table}
              sort={{
                id: sortBy,
                order: sortOrder,
                onChange: changeSort,
                columns: ['name', 'createdAt'],
              }}
              getRowProps={({ original }) => ({
                'data-state': selected.has(original.id) ? 'selected' : undefined,
                className: highlight(original.id),
              })}
            />
          </UserSelection>
        </UserStatusLabels>
      </ListPageShell>

      <Suspense fallback={<RouteProgressSignal />}>
        {(importing || exportSelection) && (
          <UserTransferDialogs
            importing={importing}
            exportSelection={exportSelection}
            closeImport={() => setImporting(false)}
            closeExport={() => setExportSelection(null)}
          />
        )}
        {editor && (
          <UserFormDialog
            editingUser={editor.user}
            userId={userId}
            canReadDepartments={canReadDepartments}
            statusOptions={statusOptions}
            flashRow={flashRow}
            onClose={() => setEditor(null)}
          />
        )}

        {assigningUser && (
          <AssignRolesDialog
            key={assigningUser.id}
            user={assigningUser}
            onClose={() => setAssigningUser(null)}
          />
        )}

        {resettingUser && (
          <ResetPasswordDialog
            user={resettingUser}
            onOpenChange={(open) => {
              if (!open) {
                setResettingUser(null)
              }
            }}
          />
        )}

        {sessionsDrawer.selected && (
          <UserSessionsDrawer
            user={sessionsDrawer.selected}
            open={sessionsDrawer.open}
            onOpenChange={sessionsDrawer.onOpenChange}
            onOpenChangeComplete={sessionsDrawer.onOpenChangeComplete}
          />
        )}
        {diagnosisDrawer.selected && (
          <Can permission={diagnosisPermissions} mode="all">
            <AccessDiagnosisDrawer drawer={diagnosisDrawer} />
          </Can>
        )}
      </Suspense>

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

function RoleDetails({ user }: { readonly user: AdminUser }) {
  return (
    <Popover>
      <PopoverTrigger
        className="hover:bg-muted flex flex-wrap justify-center gap-1 rounded-md"
        aria-label={m.users_grant_detail({ count: user.roleBindings.length })}
      >
        {user.roleCodes.map((code) => (
          <Badge key={code} variant="outline" className="font-mono text-[0.6875rem]">
            {code}
          </Badge>
        ))}
      </PopoverTrigger>
      <PopoverContent className="max-h-72 max-w-[90vw] overflow-y-auto">
        <ul className="divide-y text-xs">
          {user.roleBindings.map(({ roleCode, departmentId, source, sourceId, createdAt }) => {
            const dept = user.memberships.find(({ id }) => id === departmentId)
            return (
              <li
                key={JSON.stringify([roleCode, departmentId, source, sourceId])}
                className="space-y-1 py-2 wrap-anywhere"
              >
                <p>
                  <code>{roleCode}</code> ·{' '}
                  {dept ? displayDepartmentName(dept) : m.users_grant_global()}
                </p>
                <p className="text-muted-foreground">
                  {source === 'manual' ? m.users_grant_manual() : source + ' · ' + sourceId}
                </p>
                <time className="tabular-nums" dateTime={createdAt}>
                  {formatDateTime(createdAt)}
                </time>
              </li>
            )
          })}
        </ul>
      </PopoverContent>
    </Popover>
  )
}
