import { useAiListSearch } from '@/app/modules/ai.gen'
import { Can, evaluateUserPermission } from '@/components/can'
import { CodeValue } from '@/components/code-value'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DataTable } from '@/components/data-table'
import { EditorDialog } from '@/components/editor-dialog'
import { RowAction, RowActions } from '@/components/row-actions'
import { getListQueryState, ListPageShell } from '@/components/shells/list-page-shell'
import { RecordStatusBadge } from '@/components/status-badge'
import { TableSearchInput } from '@/components/table-search-input'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { Separator } from '@/components/ui/separator'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { useRouteKeywordPagination } from '@/hooks/use-list-pagination'
import { useListTable } from '@/hooks/use-list-table'
import { useRowHighlight } from '@/hooks/use-row-highlight'
import { applyServerError } from '@/lib/error-handler'
import { LocalizedCodeKeySchema } from '@/lib/form-validation'
import { orpc, orpcClient } from '@/lib/orpc'
import { displayDepartmentName } from '@/lib/preset-labels'
import { RECORD_STATUS_OPTIONS } from '@/lib/record-status'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { type AdminColumnDef, type AdminRow } from '@/lib/table'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { revalidateLogic, useForm } from '@tanstack/react-form'
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query'
import { type ExpandedState } from '@tanstack/react-table'
import { ChevronDown, ChevronRight, GitBranchPlus, Pencil, Plus, Trash2, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import {
  CreateDepartmentInputSchema,
  RecordStatusSchema,
  type Department,
  type DepartmentTreeItem,
  type ListDepartmentLevelOutput,
} from '@verluma/contract'

import { departmentSearchOptions } from './search-query'
import { useDepartmentTreeKeyboard } from './use-department-tree-keyboard'

const ROOT_PARENT_VALUE = '__root__'

const deptFormSchema = CreateDepartmentInputSchema.pick({
  name: true,
}).extend({
  code: LocalizedCodeKeySchema,
  parentId: z.string(),
  sortOrder: z.int().min(0).max(10_000),
  status: RecordStatusSchema,
  leaderUserIds: CreateDepartmentInputSchema.shape.leaderUserIds.unwrap(),
})

type DeptFormValues = z.infer<typeof deptFormSchema>

/** 树节点：在原部门数据上挂 `subRows` 供 TanStack 折叠使用。 */
type DepartmentNode = Department & { hasChildren?: boolean; subRows?: DepartmentNode[] }

function combineDepartmentBranches(results: UseQueryResult<ListDepartmentLevelOutput>[]) {
  return results.map(({ data, isError, isFetching, isPending, refetch }) => ({
    items: data?.items ?? EMPTY_ARRAY,
    isError,
    isFetching,
    isPending,
    refetch,
  }))
}

function buildLoadedDepartmentTree(
  items: DepartmentTreeItem[],
  branches: ReadonlyMap<string, ReturnType<typeof combineDepartmentBranches>[number]>,
): DepartmentNode[] {
  return items.map((item) => {
    const branch = item.hasChildren ? branches.get(item.id) : undefined
    return branch ? { ...item, subRows: buildLoadedDepartmentTree(branch.items, branches) } : item
  })
}

/**
 * 将平铺部门列表按 `parentId` 归组成树。
 * 搜索过滤导致父部门缺失时，孤立节点降级为根节点，避免子部门丢行。
 */
function buildDepartmentTree(items: Department[]): DepartmentNode[] {
  const nodeById = new Map<string, DepartmentNode>()
  for (const item of items) {
    nodeById.set(item.id, { ...item })
  }
  const roots: DepartmentNode[] = []
  for (const node of nodeById.values()) {
    const parent = node.parentId ? nodeById.get(node.parentId) : undefined
    if (parent) {
      parent.subRows ??= []
      parent.subRows.push(node)
    } else {
      roots.push(node)
    }
  }
  return roots
}

export function DepartmentsPage() {
  const queryClient = useQueryClient()
  const currentUser = useAuthStore((state) => state.auth.user)
  const canReadUsers = evaluateUserPermission(currentUser, 'user:read')
  const { keyword, changeKeyword: setKeyword } = useRouteKeywordPagination()
  const searchKeyword = keyword.trim()
  const isSearching = searchKeyword.length > 0
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [searchExpanded, setSearchExpanded] = useState<ExpandedState>(true)
  const { flashRow, highlight } = useRowHighlight()
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editingDept, setEditingDept] = useState<Department | null>(null)
  const [deletingDept, setDeletingDept] = useState<Department | null>(null)
  const [userSearch, setUserSearch] = useState('')
  // 负责人与上级部门都采用服务端搜索：对输入做防抖，避免每次按键都查询。
  const debouncedUserSearch = useDebouncedValue(userSearch.trim(), 250)
  const [leaderLabels, setLeaderLabels] = useState<Partial<Record<string, string>>>({})
  const [parentSearch, setParentSearch] = useState('')
  const debouncedParentSearch = useDebouncedValue(parentSearch.trim(), 250)
  const [parentFallback, setParentFallback] = useState('')

  const rootsQuery = useQuery({
    ...orpc.departments.listLevel.queryOptions({ input: {} }),
    enabled: !isSearching,
  })
  const searchQuery = useInfiniteQuery({
    ...departmentSearchOptions(searchKeyword),
    enabled: isSearching,
  })
  const listQuery = isSearching ? searchQuery : rootsQuery
  // 折叠时解除子部门查询订阅，缓存仍可供下次展开复用。
  const parentIds = useMemo(() => Object.keys(expanded), [expanded])
  const branches = useQueries({
    queries: parentIds.map((parentId) =>
      orpc.departments.listLevel.queryOptions({ input: { parentId } }),
    ),
    combine: combineDepartmentBranches,
  })
  const branchesByParent = useMemo(
    () => new Map(parentIds.map((parentId, index) => [parentId, branches[index]])),
    [branches, parentIds],
  )

  function changeKeyword(value: string) {
    if (value.trim() !== searchKeyword) {
      treeKeyboard.clearSelection()
    }
    setKeyword(value)
    if (Boolean(value.trim()) !== isSearching) {
      setExpanded({})
      setSearchExpanded(true)
    }
  }

  useAiListSearch(
    '/system/departments',
    (keyword) => changeKeyword(keyword ?? ''),
    {
      keyword: searchKeyword,
    },
    listQuery,
    dialogOpen || Boolean(deletingDept),
  )

  function toggleBranch(row: AdminRow<DepartmentNode>) {
    if (isSearching) {
      row.toggleExpanded()
      return
    }
    setExpanded((current) => {
      if (!current[row.id]) {
        return { ...current, [row.id]: true }
      }
      const next = { ...current }
      delete next[row.id]
      for (const descendant of row.getLeafRows()) {
        delete next[descendant.id]
      }
      return next
    })
  }

  function invalidateDepartmentLists() {
    void queryClient.invalidateQueries({ queryKey: orpc.departments.list.key() })
    void queryClient.invalidateQueries({ queryKey: orpc.departments.listLevel.key() })
  }

  // 上级部门候选必须独立于列表页搜索词，否则会被列表筛选污染；限制首屏条数并支持服务端搜索。
  const parentDepartmentsQuery = useQuery({
    ...orpc.departments.list.queryOptions({
      input: {
        keyword: debouncedParentSearch || undefined,
        limit: 50,
      },
    }),
    enabled: dialogOpen && !editingDept,
    placeholderData: keepPreviousData,
  })

  const usersQuery = useQuery({
    ...orpc.users.list.queryOptions({
      input: {
        page: 1,
        pageSize: 20,
        status: 'active',
        keyword: debouncedUserSearch || undefined,
      },
    }),
    enabled: dialogOpen && canReadUsers,
    placeholderData: keepPreviousData,
  })

  const form = useForm({
    onSubmit: async ({ value }) => {
      await saveMutation.mutateAsync(value)
    },
    validationLogic: revalidateLogic(),
    validators: { onDynamic: deptFormSchema },
    defaultValues: {
      parentId: ROOT_PARENT_VALUE,
      code: '',
      name: '',
      sortOrder: 0,
      status: 'active',
      leaderUserIds: [],
    } as z.input<typeof deptFormSchema>,
  })

  function openCreateDialog(parent?: Department) {
    setParentFallback(
      parent
        ? m.departments_option_label({ name: displayDepartmentName(parent), code: parent.code })
        : '',
    )
    resetDepartmentForm(parent?.id ?? ROOT_PARENT_VALUE)
  }

  function resetDepartmentForm(parentId: string) {
    setEditingDept(null)
    setLeaderLabels({})
    setUserSearch('')
    setParentSearch('')
    // keepDefaultValues：保留空模板作为默认值，避免 useForm 每帧 update 时把回填值重置回空表单。
    form.reset(
      {
        parentId,
        code: '',
        name: '',
        sortOrder: 0,
        status: 'active',
        leaderUserIds: [],
      },
      { keepDefaultValues: true },
    )
    setDialogOpen(true)
  }

  function openEditDialog(dept: Department) {
    setEditingDept(dept)
    setLeaderLabels(Object.fromEntries(dept.leaders.map(({ id, name }) => [id, name])))
    setUserSearch('')
    setParentSearch('')
    setParentFallback('')
    // keepDefaultValues：编辑回填不改写默认值，避免 useForm 每帧 update 时把回填值重置回空表单。
    form.reset(
      {
        parentId: dept.parentId ?? ROOT_PARENT_VALUE,
        code: dept.code,
        name: dept.name,
        sortOrder: dept.sortOrder,
        status: dept.status,
        leaderUserIds: dept.leaders.map(({ id }) => id),
      },
      { keepDefaultValues: true },
    )
    setDialogOpen(true)
  }

  const saveMutation = useMutation({
    mutationFn: async (values: DeptFormValues) => {
      const { leaderUserIds } = values
      if (editingDept) {
        const changed =
          editingDept.leaders.length !== leaderUserIds.length ||
          editingDept.leaders.some(({ id }) => !leaderUserIds.includes(id))
        const patch = {
          ...(values.name !== editingDept.name && { name: values.name }),
          ...(values.sortOrder !== editingDept.sortOrder && { sortOrder: values.sortOrder }),
          ...(values.status !== editingDept.status && { status: values.status }),
          ...(changed && { leaderUserIds }),
        }
        if (Object.keys(patch).length === 0) {
          return null
        }
        return orpcClient.departments.update({ id: editingDept.id, ...patch })
      }
      return orpcClient.departments.create({
        parentId: values.parentId === ROOT_PARENT_VALUE ? null : values.parentId,
        code: values.code,
        name: values.name,
        sortOrder: values.sortOrder,
        status: values.status,
        leaderUserIds,
      })
    },
    onSuccess: (saved) => {
      if (saved === null) {
        return
      }
      toast.success(editingDept ? m.departments_updated() : m.departments_created())
      if (editingDept) {
        flashRow(editingDept.id)
      }
      invalidateDepartmentLists()
    },
  })

  const removeMutation = useMutation({
    mutationFn: (id: string) => orpcClient.departments.remove({ id }),
    onSuccess: (_result, id) => {
      toast.success(m.departments_deleted())
      setDeletingDept(null)
      treeKeyboard.clearSelection(id)
      invalidateDepartmentLists()
    },
    onError: (err) => applyServerError(err),
  })

  const columns: AdminColumnDef<DepartmentNode>[] = [
    {
      accessorKey: 'name',
      header: m.departments_col_name(),
      meta: { className: 'min-w-56' },
      cell: ({ row }) => {
        const branch =
          !isSearching && row.getIsExpanded() && row.original.hasChildren
            ? branchesByParent.get(row.id)
            : undefined
        return (
          <div className="flex items-center gap-1" style={{ paddingLeft: `${row.depth * 18}px` }}>
            {row.getCanExpand() ? (
              <Button
                variant="ghost"
                size="icon-xs"
                className="text-muted-foreground"
                aria-label={row.getIsExpanded() ? m.departments_collapse() : m.departments_expand()}
                aria-expanded={row.getIsExpanded()}
                onClick={() => toggleBranch(row)}
              >
                {row.getIsExpanded() ? <ChevronDown /> : <ChevronRight />}
              </Button>
            ) : (
              <span className="size-6" aria-hidden />
            )}
            <span className="font-medium">{displayDepartmentName(row.original)}</span>
            {branch?.isPending && (
              <span role="status" className="text-muted-foreground text-xs">
                {m.common_loading()}
              </span>
            )}
            {branch?.isError && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={branch.isFetching}
                onClick={() => void branch.refetch()}
              >
                {m.departments_retry_children()}
              </Button>
            )}
          </div>
        )
      },
    },
    {
      accessorKey: 'code',
      header: m.departments_col_code(),
      meta: { className: 'w-48' },
      cell: ({ row }) => <CodeValue>{row.original.code}</CodeValue>,
    },
    {
      accessorKey: 'sortOrder',
      header: m.departments_col_sort(),
      meta: { className: 'w-20 text-end' },
      cell: ({ row }) => <span className="tabular-nums">{row.original.sortOrder}</span>,
    },
    {
      accessorKey: 'status',
      header: m.departments_col_status(),
      meta: { className: 'w-24 text-center' },
      cell: ({ row }) => <RecordStatusBadge status={row.original.status} />,
    },
    {
      accessorKey: 'leaders',
      header: m.departments_col_leader(),
      meta: { className: 'w-40' },
      cell: ({ row }) =>
        row.original.leaders.length ? (
          <span className="line-clamp-2 break-words whitespace-normal">
            {row.original.leaders.map(({ name }) => name).join(' / ')}
          </span>
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
    {
      id: 'actions',
      header: m.departments_col_actions(),
      cell: ({ row }) => (
        <RowActions>
          <Can permission="department:write">
            <RowAction
              label={m.departments_add_child()}
              icon={GitBranchPlus}
              onClick={() => openCreateDialog(row.original)}
            />
            <RowAction
              label={m.departments_edit()}
              icon={Pencil}
              onClick={() => openEditDialog(row.original)}
            />
            <Separator orientation="vertical" className="mx-0.5 h-4" />
            <RowAction
              label={m.departments_delete()}
              icon={Trash2}
              tone="destructive"
              onClick={() => setDeletingDept(row.original)}
            />
          </Can>
        </RowActions>
      ),
    },
  ]

  const rootItems = rootsQuery.data?.items ?? EMPTY_ARRAY
  const searchPages = searchQuery.data?.pages
  // TanStack Table 依赖 `data` 引用判断行模型是否失效；若每次 render 都新建树数组会触发
  // autoResetPageIndex 的 setState → 重渲染死循环，故此处显式缓存稳定引用。
  const treeData = useMemo(
    () =>
      isSearching
        ? buildDepartmentTree(searchPages?.flatMap((page) => page.items) ?? [])
        : buildLoadedDepartmentTree(rootItems, branchesByParent),
    [isSearching, searchPages, rootItems, branchesByParent],
  )
  const { table, display } = useListTable('departments', {
    data: treeData,
    columns,
    getSubRows: (row) => row.subRows,
    getRowCanExpand: (row) => row.original.hasChildren ?? Boolean(row.subRows.length),
    getRowId: (row) => row.id,
    state: { expanded: isSearching ? searchExpanded : expanded },
    onExpandedChange: setSearchExpanded,
  })
  const listError = listQuery.isError && !(isSearching && searchQuery.isFetchNextPageError)
  const treeKeyboard = useDepartmentTreeKeyboard({
    table,
    rowsReady: !listQuery.isPending && !listError,
    blocked:
      dialogOpen || Boolean(deletingDept) || saveMutation.isPending || removeMutation.isPending,
    onToggle: toggleBranch,
    onCreateChild: openCreateDialog,
    onEdit: openEditDialog,
  })

  const parentDepartments = parentDepartmentsQuery.data?.items ?? EMPTY_ARRAY
  const parentNameById = new Map(
    parentDepartments.map((dept) => [dept.id, displayDepartmentName(dept)]),
  )
  // 上级部门选项用「父级路径」作副标题，帮助在同名部门之间辨别归属；
  // 服务端搜索结果可能不含祖先部门，此时路径只展示当前结果内可解析的部分。
  const parentOptions = [
    { value: ROOT_PARENT_VALUE, label: m.departments_root_option() },
    ...parentDepartments.map((dept) => {
      const path = dept.ancestors
        .split('/')
        .filter(Boolean)
        .map((id) => parentNameById.get(id))
        .filter((name): name is string => Boolean(name))
        .join(' / ')
      return {
        value: dept.id,
        label: m.departments_option_label({ name: displayDepartmentName(dept), code: dept.code }),
        description: path || undefined,
      }
    }),
  ]
  const userOptions = (usersQuery.data?.items ?? EMPTY_ARRAY).map((user) => ({
    value: user.id,
    label: user.name,
    description: [user.username, user.departmentName].filter(Boolean).join(' · ') || undefined,
  }))

  return (
    <>
      <ListPageShell
        onClearSearch={searchKeyword ? () => changeKeyword('') : undefined}
        emptyTitle={m.departments_empty_heading()}
        emptyAction={
          <Can permission="department:write">
            <Button size="sm" onClick={() => openCreateDialog()}>
              <Plus />
              {m.departments_empty_create()}
            </Button>
          </Can>
        }
        tableDisplay={display}
        actions={
          <Can permission="department:write">
            <Button size="lg" onClick={() => openCreateDialog()}>
              <Plus className="size-4" />
              {m.departments_create()}
            </Button>
          </Can>
        }
        filters={
          <TableSearchInput
            value={keyword}
            onChange={changeKeyword}
            placeholder={m.departments_search_placeholder()}
          />
        }
        {...getListQueryState(listQuery, treeData.length)}
        isError={listError}
      >
        <DataTable
          table={table}
          getRowProps={(row) => {
            const props = treeKeyboard.getRowProps(row)
            return { ...props, className: cn(props.className, highlight(row.original.id)) }
          }}
        />
        {isSearching && searchQuery.hasNextPage && (
          <Button
            variant="outline"
            disabled={searchQuery.isFetching}
            onClick={() => void searchQuery.fetchNextPage()}
          >
            {searchQuery.isFetchNextPageError ? m.common_retry() : m.inbox_load_more()}
          </Button>
        )}
      </ListPageShell>

      <EditorDialog
        open={dialogOpen}
        form={form}
        title={editingDept ? m.departments_edit_title() : m.departments_create_title()}
        saveLabel={m.departments_save()}
        className="sm:max-w-md"
        onClose={() => setDialogOpen(false)}
        onCreateAnother={
          editingDept ? undefined : () => resetDepartmentForm(form.state.values.parentId)
        }
      >
        {!editingDept && (
          <FormField
            form={form}
            name="parentId"
            render={({ field }) => (
              <FormItem>
                <FormLabel>{m.departments_parent_label()}</FormLabel>
                <FormControl>
                  <Combobox
                    value={field.state.value}
                    onValueChange={(next) => {
                      field.handleChange(next)
                      setParentSearch('')
                      setParentFallback(
                        next === ROOT_PARENT_VALUE
                          ? ''
                          : (parentOptions.find((option) => option.value === next)?.label ?? ''),
                      )
                    }}
                    options={parentOptions}
                    searchable
                    onSearchChange={setParentSearch}
                    loading={parentDepartmentsQuery.isFetching}
                    fallbackLabel={
                      field.state.value !== ROOT_PARENT_VALUE
                        ? parentFallback || undefined
                        : undefined
                    }
                    placeholder={m.departments_parent_search()}
                    emptyMessage={m.departments_no_matching()}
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
          name="code"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{m.departments_col_code()}</FormLabel>
              <FormControl>
                <Input
                  placeholder={m.departments_code_placeholder()}
                  disabled={Boolean(editingDept)}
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
              <FormLabel>{m.departments_col_name()}</FormLabel>
              <FormControl>
                <Input
                  placeholder={m.departments_name_placeholder()}
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value)}
                  onBlur={field.handleBlur}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <div className="grid grid-cols-2 gap-3">
          <FormField
            form={form}
            name="sortOrder"
            render={({ field }) => (
              <FormItem>
                <FormLabel>{m.departments_col_sort()}</FormLabel>
                <FormControl>
                  <Input
                    type="number"
                    value={field.state.value}
                    onBlur={field.handleBlur}
                    onChange={(e) => field.handleChange(Number(e.target.value) || 0)}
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
                <FormLabel>{m.departments_col_status()}</FormLabel>
                <FormControl>
                  <Combobox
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
        <FormField
          form={form}
          name="leaderUserIds"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{m.departments_col_leader()}</FormLabel>
              <FormControl>
                <Combobox
                  value=""
                  onValueChange={(next) => {
                    const option = userOptions.find(({ value }) => value === next)
                    if (!option || field.state.value.includes(next)) {
                      return
                    }
                    setLeaderLabels((current) => ({ ...current, [next]: option.label }))
                    field.handleChange([...field.state.value, next])
                    setUserSearch('')
                  }}
                  options={userOptions.filter(({ value }) => !field.state.value.includes(value))}
                  searchable
                  onSearchChange={setUserSearch}
                  loading={usersQuery.isFetching}
                  placeholder={
                    canReadUsers ? m.departments_leader_search() : m.departments_no_leader()
                  }
                  emptyMessage={m.departments_no_matching_user()}
                  disabled={!canReadUsers}
                  className="w-full"
                />
              </FormControl>
              {field.state.value.length > 0 && (
                <ul className="flex max-h-32 flex-wrap gap-1.5 overflow-auto">
                  {field.state.value.map((id: string) => (
                    <li
                      key={id}
                      className="bg-muted flex max-w-full items-center gap-1 rounded-md py-0.5 ps-2 pe-1 text-xs"
                    >
                      <span className="truncate">{leaderLabels[id] ?? id}</span>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        disabled={!canReadUsers}
                        aria-label={m.departments_leader_remove({ name: leaderLabels[id] ?? id })}
                        onClick={() =>
                          field.handleChange(
                            field.state.value.filter((value: string) => value !== id),
                          )
                        }
                      >
                        <X />
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              <FormMessage />
            </FormItem>
          )}
        />
      </EditorDialog>

      <ConfirmDialog
        open={Boolean(deletingDept)}
        onOpenChange={(open) => {
          if (!open) {
            setDeletingDept(null)
          }
        }}
        destructive
        title={m.departments_delete_title()}
        desc={m.departments_delete_desc({
          name: deletingDept ? displayDepartmentName(deletingDept) : '',
        })}
        confirmText={m.departments_confirm_delete()}
        isLoading={removeMutation.isPending}
        handleConfirm={() => {
          if (deletingDept) {
            removeMutation.mutate(deletingDept.id)
          }
        }}
      />
    </>
  )
}
