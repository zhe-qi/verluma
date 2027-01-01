import { useDictRun } from '@/app/modules/ai.gen'
import { useExternalHandoff } from '@/app/modules/external.gen'
import { DictItemsPdfButton } from '@/app/modules/printing.gen'
import { Can } from '@/components/can'
import { CodeValue } from '@/components/code-value'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DataTable } from '@/components/data-table'
import { EditorDialog } from '@/components/editor-dialog'
import { RowActionList } from '@/components/row-actions'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import {
  getListQueryState,
  ListPageShell,
  ListPaginationBar,
  toPaginationState,
} from '@/components/shells/list-page-shell'
import { RecordStatusBadge } from '@/components/status-badge'
import { TableSearchInput } from '@/components/table-search-input'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Combobox } from '@/components/ui/combobox'
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { useDetailDrawer } from '@/hooks/use-detail-drawer'
import { useEditorDialog } from '@/hooks/use-editor-dialog'
import { useRouteKeywordPagination } from '@/hooks/use-list-pagination'
import { useListTable } from '@/hooks/use-list-table'
import { useRowHighlight } from '@/hooks/use-row-highlight'
import { dictQueryOptions, invalidateDictItems } from '@/lib/dict-query'
import { applyServerError } from '@/lib/error-handler'
import { LocalizedCodeKeySchema } from '@/lib/form-validation'
import { orpc, orpcClient } from '@/lib/orpc'
import { displayDictLabel, displayDictName } from '@/lib/preset-labels'
import { RECORD_STATUS_OPTIONS } from '@/lib/record-status'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { type AdminColumnDef } from '@/lib/table'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { revalidateLogic, useForm } from '@tanstack/react-form'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ListTree, Pencil, Plus, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import {
  CreateDictItemInputSchema,
  CreateDictTypeInputSchema,
  RecordStatusSchema,
  isPresetDict,
  type CreateDictTypeInput,
  type DictItem,
  type DictType,
} from '@verluma/contract'

import { DictItemsTable } from './dict-items-table'
import type { DictRunPage } from './dict-run-page'
import { useDictItemRename } from './use-dict-item-rename'
import { useDictTypeKeyboard } from './use-dict-type-keyboard'
import { useDictWebMcp, type DictDraft } from './use-dict-webmcp'

const dictFormSchema = CreateDictTypeInputSchema.pick({
  name: true,
}).extend({
  code: LocalizedCodeKeySchema,
  description: z.string().trim().max(500).optional(),
  isPublic: z.boolean(),
  status: RecordStatusSchema,
  sortOrder: z.int().min(0).max(10_000),
})

const dictItemSchema = CreateDictItemInputSchema.pick({
  label: true,
}).extend({
  value: LocalizedCodeKeySchema,
})

const defaultDictFormValues: z.input<typeof dictFormSchema> = {
  code: '',
  name: '',
  description: '',
  isPublic: false,
  status: 'active',
  sortOrder: 0,
}

export function DictsPage() {
  const queryClient = useQueryClient()
  const { listPagination, keyword, changeKeyword, filters, changeFilters } =
    useRouteKeywordPagination()
  const { flashRow, highlight } = useRowHighlight()
  const {
    open: dialogOpen,
    editing: editingDict,
    create,
    edit,
    close: closeEditor,
  } = useEditorDialog<DictType>()
  const [deletingDict, setDeletingDict] = useState<DictType | null>(null)
  const [editingItem, setEditingItem] = useState<DictItem | null>(null)
  const [deletingItem, setDeletingItem] = useState<DictItem | null>(null)
  const dictDrawer = useDetailDrawer<DictType>()
  const activeDict = dictDrawer.selected

  const listQuery = useQuery({
    ...orpc.dicts.list.queryOptions({
      input: {
        page: listPagination.page,
        pageSize: listPagination.pageSize,
        ...(keyword ? { keyword } : {}),
      },
    }),
    placeholderData: keepPreviousData,
  })

  const [itemPage, setItemPage] = useState(1)
  const itemRename = useDictItemRename()
  const itemsQuery = useQuery({
    ...orpc.dicts.listItems.queryOptions({
      input: { dictTypeId: activeDict?.id ?? '', page: itemPage, pageSize: 50 },
    }),
    enabled: Boolean(activeDict?.id),
    select: (page) => {
      if (!itemRename.labels.size) {
        return page
      }
      return {
        ...page,
        items: page.items.map((item) => {
          const label = itemRename.labels.get(item.id)
          return label === undefined ? item : { ...item, label }
        }),
      }
    },
  })

  const itemPageCount = itemsQuery.data?.pagination.totalPages
  useEffect(() => {
    // 最后一页的末项被删除后，回到仍有数据的页码。
    if (itemPageCount !== undefined && itemPage > Math.max(1, itemPageCount)) {
      setItemPage(Math.max(1, itemPageCount))
    }
  }, [itemPage, itemPageCount])

  const dictForm = useForm({
    onSubmit: async ({ value }) => {
      await saveDictMutation.mutateAsync(value)
    },
    validationLogic: revalidateLogic(),
    validators: { onDynamic: dictFormSchema },
    defaultValues: defaultDictFormValues,
  })

  const itemForm = useForm({
    onSubmit: ({ value }) => {
      if (editingItem) {
        if (itemRename.labels.has(editingItem.id)) {
          return
        }
        itemRename.rename(editingItem, value.label)
        resetItemForm()
      } else if (activeDict) {
        saveItemMutation.mutate({ values: value, dictTypeId: activeDict.id })
      }
    },
    validationLogic: revalidateLogic(),
    validators: { onDynamic: dictItemSchema },
    defaultValues: { value: '', label: '' },
  })

  function resetItemForm() {
    setEditingItem(null)
    itemForm.reset()
  }

  function invalidateDict(code: string) {
    void queryClient.invalidateQueries({ queryKey: dictQueryOptions(code).queryKey })
  }

  function openCreateDialog(draft?: DictDraft) {
    dictForm.reset(
      {
        ...defaultDictFormValues,
        ...draft,
        description: draft?.description ?? '',
      },
      { keepDefaultValues: true },
    )
    create()
  }

  function openEditDialog(dict: DictType) {
    dictForm.reset(
      {
        code: dict.code,
        name: dict.name,
        description: dict.description ?? '',
        isPublic: dict.isPublic,
        status: dict.status,
        sortOrder: dict.sortOrder,
      },
      { keepDefaultValues: true },
    )
    edit(dict)
  }

  function openDictItems(dict: DictType) {
    setItemPage(1)
    resetItemForm()
    dictDrawer.show(dict)
  }

  const saveDictMutation = useMutation({
    mutationFn: async (values: z.infer<typeof dictFormSchema>) => {
      if (editingDict) {
        return orpcClient.dicts.update({
          id: editingDict.id,
          name: values.name,
          description: values.description || null,
          isPublic: values.isPublic,
          status: values.status,
          sortOrder: values.sortOrder,
        })
      }
      const input = {
        code: values.code,
        name: values.name,
        description: values.description || null,
        isPublic: values.isPublic,
        sortOrder: values.sortOrder,
        status: values.status,
      }
      const begin: (
        code: string,
        input: CreateDictTypeInput,
      ) => Promise<{ operationId: string; runId?: string } | undefined> | undefined =
        dictRun.beginSave
      const binding = await begin(values.code, input)
      return orpcClient.dicts.create({ ...input, ...binding })
    },
    onSuccess: (saved) => {
      toast.success(editingDict ? m.dicts_type_updated() : m.dicts_type_created())
      if (editingDict) {
        flashRow(editingDict.id)
      } else {
        dictRun.finishDraft(saved.id)
      }
      void queryClient.invalidateQueries({ queryKey: orpc.dicts.list.key() })
      invalidateDict(saved.code)
    },
    onError: (error) => {
      if (!editingDict) {
        dictRun.failSave(error)
      }
    },
  })

  const removeDictMutation = useMutation({
    mutationFn: (dict: DictType) => orpcClient.dicts.remove({ id: dict.id }),
    onSuccess: (_, dict) => {
      toast.success(m.dicts_type_deleted())
      setDeletingDict(null)
      void queryClient.invalidateQueries({ queryKey: orpc.dicts.list.key() })
      invalidateDict(dict.code)
    },
    onError: (err) => applyServerError(err),
  })

  const saveItemMutation = useMutation({
    mutationFn: ({
      values,
      dictTypeId,
    }: {
      values: z.infer<typeof dictItemSchema>
      dictTypeId: string
    }) => {
      return orpcClient.dicts.createItem({
        dictTypeId,
        value: values.value,
        label: values.label,
        sortOrder: 0,
        status: 'active',
      })
    },
    onSuccess: (saved) => {
      toast.success(m.dicts_item_added())
      resetItemForm()
      invalidateDictItems(queryClient, saved.dictTypeId, saved.dictCode)
    },
    onError: (err) => applyServerError(err, itemForm),
  })

  const removeItemMutation = useMutation({
    mutationFn: (item: DictItem) => orpcClient.dicts.removeItem({ id: item.id }),
    onSuccess: (_, item) => {
      toast.success(m.dicts_item_deleted())
      setDeletingItem(null)
      if (editingItem?.id === item.id) {
        resetItemForm()
      }
      invalidateDictItems(queryClient, item.dictTypeId, item.dictCode)
    },
    onError: (err) => applyServerError(err),
  })

  const columns: AdminColumnDef<DictType>[] = [
    {
      accessorKey: 'code',
      header: m.dicts_col_code(),
      meta: { className: 'w-48 max-sm:px-2' },
      cell: ({ row }) => <CodeValue>{row.original.code}</CodeValue>,
    },
    {
      accessorKey: 'name',
      header: m.dicts_col_name(),
      cell: ({ row }) => displayDictName(row.original),
      meta: { className: 'min-w-40 max-sm:px-2' },
    },
    {
      accessorKey: 'isPublic',
      header: m.dicts_col_visibility(),
      meta: { className: 'w-24 text-center' },
      cell: ({ row }) => (
        <Badge variant={row.original.isPublic ? 'secondary' : 'outline'}>
          {row.original.isPublic ? m.dicts_public() : m.dicts_private()}
        </Badge>
      ),
    },
    {
      accessorKey: 'status',
      header: m.dicts_col_status(),
      meta: { className: 'w-24 text-center' },
      cell: ({ row }) => <RecordStatusBadge status={row.original.status} />,
    },
    {
      accessorKey: 'sortOrder',
      header: m.dicts_col_sort(),
      meta: { className: 'w-20 text-end' },
      cell: ({ row }) => <span className="tabular-nums">{row.original.sortOrder}</span>,
    },
    {
      id: 'actions',
      header: m.dicts_col_actions(),
      meta: { className: 'max-sm:px-2' },
      cell: ({ row }) => (
        <Can permission="dict:write">
          {({ allowed }) => (
            <RowActionList
              actions={[
                {
                  label: m.dicts_items(),
                  icon: ListTree,
                  onClick: () => openDictItems(row.original),
                },
                ...(allowed
                  ? [
                      {
                        label: m.dicts_edit(),
                        icon: Pencil,
                        onClick: () => openEditDialog(row.original),
                      },
                      {
                        label: m.dicts_delete(),
                        disabled: isPresetDict(row.original.code),
                        icon: Trash2,
                        tone: 'destructive' as const,
                        onClick: () => setDeletingDict(row.original),
                      },
                    ]
                  : []),
              ]}
            />
          )}
        </Can>
      ),
    },
  ]

  const items = listQuery.data?.items ?? EMPTY_ARRAY
  const { table, display } = useListTable('dicts', {
    data: items,
    columns,
    getRowId: (dict) => dict.id,
  })
  const blocked =
    dialogOpen || Boolean(deletingDict || activeDict || deletingItem) || saveDictMutation.isPending
  const dictPage: DictRunPage = {
    blocked,
    onOpen: openDictItems,
    onDraft: ({ code, name }) => {
      if (!dictFormSchema.safeParse({ ...defaultDictFormValues, code, name }).success) {
        return false
      }
      openCreateDialog({ code, name })
      return dictForm.state.values.code === code && dictForm.state.values.name === name
    },
  }
  useExternalHandoff(dictPage)
  const dictRun = useDictRun(dictPage)
  const dictKeyboard = useDictTypeKeyboard({
    dicts: items,
    rowsReady: !listQuery.isPlaceholderData && !listQuery.isError,
    blocked,
    onCreate: openCreateDialog,
    onOpenItems: openDictItems,
    onEdit: openEditDialog,
  })

  function filterDicts(value: string) {
    dictKeyboard.clearSelection()
    changeKeyword(value)
  }

  useDictWebMcp({
    onFilter: filterDicts,
    onDraft: (draft) => {
      if (dialogOpen || deletingDict || deletingItem || saveDictMutation.isPending) {
        throw new Error(m.dicts_draft_busy())
      }
      openCreateDialog(draft)
    },
  })

  return (
    <>
      <ListPageShell
        aiSearch={{ pathname: '/system/dicts', filters, changeFilters, query: listQuery, blocked }}
        onClearSearch={keyword ? () => filterDicts('') : undefined}
        emptyTitle={m.dicts_empty_heading()}
        emptyAction={
          <Can permission="dict:write">
            <Button size="sm" onClick={() => openCreateDialog()}>
              <Plus />
              {m.dicts_empty_create()}
            </Button>
          </Can>
        }
        tableDisplay={display}
        actions={
          <Can permission="dict:write">
            <Button size="lg" aria-keyshortcuts="C" onClick={() => openCreateDialog()}>
              <Plus className="size-4" />
              {m.dicts_create()}
            </Button>
          </Can>
        }
        filters={
          <>
            <TableSearchInput
              value={keyword}
              onChange={filterDicts}
              placeholder={m.dicts_search_placeholder()}
            />
            {dictRun.control}
          </>
        }
        {...getListQueryState(listQuery, items.length)}
        pagination={toPaginationState(listQuery.data?.pagination, {
          page: listPagination.page,
          setPage: (page) => {
            dictKeyboard.clearSelection()
            listPagination.setPage(page)
          },
          handlePageSizeChange: (size) => {
            dictKeyboard.clearSelection()
            listPagination.handlePageSizeChange(size)
          },
        })}
      >
        <DataTable
          table={table}
          getRowProps={(row) => {
            const props = dictKeyboard.getRowProps(row)
            return { ...props, className: cn(props.className, highlight(row.original.id)) }
          }}
        />
      </ListPageShell>

      <EditorDialog
        open={dialogOpen}
        form={dictForm}
        title={editingDict ? m.dicts_edit_title() : m.dicts_create_title()}
        saveLabel={m.dicts_save()}
        className="sm:max-w-md"
        onClose={() => {
          dictRun.finishDraft()
          closeEditor()
        }}
        onCreateAnother={editingDict || dictRun.lockCode ? undefined : openCreateDialog}
      >
        {!editingDict && dictRun.notice}
        <FormField
          form={dictForm}
          name="code"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{m.dicts_col_code()}</FormLabel>
              <FormControl>
                <Input
                  placeholder={m.dicts_code_placeholder()}
                  disabled={Boolean(editingDict) || dictRun.lockCode}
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
          form={dictForm}
          name="name"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{m.dicts_col_name()}</FormLabel>
              <FormControl>
                <Input
                  placeholder={m.dicts_name_placeholder()}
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
          form={dictForm}
          name="description"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{m.dicts_description_label()}</FormLabel>
              <FormControl>
                <Textarea
                  rows={3}
                  placeholder={m.dicts_description_placeholder()}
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
            form={dictForm}
            name="sortOrder"
            render={({ field }) => (
              <FormItem>
                <FormLabel>{m.dicts_col_sort()}</FormLabel>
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
            form={dictForm}
            name="status"
            render={({ field }) => (
              <FormItem>
                <FormLabel>{m.dicts_col_status()}</FormLabel>
                <FormControl>
                  <Combobox
                    value={field.state.value}
                    onValueChange={field.handleChange}
                    disabled={Boolean(editingDict && isPresetDict(editingDict.code))}
                    options={RECORD_STATUS_OPTIONS}
                    className="w-full"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>
        <FormField
          form={dictForm}
          name="isPublic"
          render={({ field }) => (
            <FormItem className="flex flex-row items-center gap-2 space-y-0">
              <FormControl>
                <Checkbox
                  checked={field.state.value}
                  onCheckedChange={(checked) => field.handleChange(Boolean(checked))}
                />
              </FormControl>
              <FormLabel className="cursor-pointer font-normal">{m.dicts_public_read()}</FormLabel>
            </FormItem>
          )}
        />
      </EditorDialog>

      <DetailDrawerShell
        open={dictDrawer.open}
        onOpenChange={dictDrawer.onOpenChange}
        onOpenChangeComplete={dictDrawer.onOpenChangeComplete}
        title={
          activeDict ? m.dicts_items_title({ name: displayDictName(activeDict) }) : m.dicts_items()
        }
        description={activeDict?.code}
        isLoading={itemsQuery.isLoading}
        isError={itemsQuery.isError}
        onRetry={() => void itemsQuery.refetch()}
      >
        {activeDict && itemsQuery.data && (
          <Can permission="dict:read">
            <DictItemsPdfButton
              key={activeDict.id}
              dictTypeId={activeDict.id}
              count={itemsQuery.data.pagination.total}
            />
          </Can>
        )}
        <div className="border-border bg-card overflow-hidden rounded-xl border">
          <Can permission="dict:write">
            <form
              onSubmit={(e) => {
                e.preventDefault()
                void itemForm.handleSubmit()
              }}
              className="border-border grid grid-cols-1 items-end gap-3 border-b p-4 sm:grid-cols-[1fr_1fr_auto]"
            >
              <FormField
                form={itemForm}
                name="value"
                render={({ field }) => (
                  <FormItem className="gap-1.5">
                    <FormLabel className="text-xs">{m.dicts_value_label()}</FormLabel>
                    <FormControl>
                      <Input
                        placeholder={m.dicts_value_placeholder()}
                        disabled={Boolean(editingItem)}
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
                form={itemForm}
                name="label"
                render={({ field }) => (
                  <FormItem className="gap-1.5">
                    <FormLabel className="text-xs">{m.dicts_label_label()}</FormLabel>
                    <FormControl>
                      <Input
                        placeholder={m.dicts_label_placeholder()}
                        value={field.state.value}
                        onChange={(e) => field.handleChange(e.target.value)}
                        onBlur={field.handleBlur}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <div className="flex gap-2">
                {editingItem && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={saveItemMutation.isPending}
                    onClick={resetItemForm}
                  >
                    {m.dicts_cancel()}
                  </Button>
                )}
                <Button
                  type="submit"
                  disabled={
                    saveItemMutation.isPending ||
                    Boolean(editingItem && itemRename.labels.has(editingItem.id))
                  }
                >
                  {editingItem ? m.dicts_save_label() : m.dicts_add()}
                </Button>
              </div>
            </form>
          </Can>

          {activeDict && itemsQuery.data && (
            <DictItemsTable
              key={activeDict.id}
              dictTypeId={activeDict.id}
              dictCode={activeDict.code}
              items={itemsQuery.data.items}
              pagination={itemsQuery.data.pagination}
              onPageChange={setItemPage}
              editDisabled={saveItemMutation.isPending}
              onEdit={(item) => {
                setEditingItem(item)
                itemForm.reset(
                  { value: item.value, label: item.label },
                  { keepDefaultValues: true },
                )
              }}
              onDelete={setDeletingItem}
            />
          )}

          {itemPageCount !== undefined && itemPageCount > 1 ? (
            <ListPaginationBar
              isCardScroll={false}
              pagination={toPaginationState(itemsQuery.data?.pagination, {
                page: itemPage,
                setPage: (page) => {
                  resetItemForm()
                  setItemPage(page)
                },
              })}
            />
          ) : (
            <div className="text-muted-foreground flex items-center gap-1 px-4 pt-1 pb-3 text-xs">
              {m.dicts_items_total({ count: itemsQuery.data?.pagination.total ?? 0 })}
            </div>
          )}
        </div>
      </DetailDrawerShell>

      <ConfirmDialog
        open={Boolean(deletingDict)}
        onOpenChange={(open) => {
          if (!open) {
            setDeletingDict(null)
          }
        }}
        destructive
        title={m.dicts_delete_type_title()}
        desc={m.dicts_delete_type_desc({ name: deletingDict ? displayDictName(deletingDict) : '' })}
        confirmText={m.dicts_confirm_delete()}
        isLoading={removeDictMutation.isPending}
        handleConfirm={() => {
          if (deletingDict) {
            removeDictMutation.mutate(deletingDict)
          }
        }}
      />

      <ConfirmDialog
        open={Boolean(deletingItem)}
        onOpenChange={(open) => {
          if (!open) {
            setDeletingItem(null)
          }
        }}
        destructive
        title={m.dicts_delete_item_title()}
        desc={m.dicts_delete_item_desc({
          label: deletingItem
            ? displayDictLabel(deletingItem.dictCode, deletingItem.value, deletingItem.label)
            : '',
          value: deletingItem?.value ?? '',
        })}
        confirmText={m.dicts_confirm_delete()}
        isLoading={removeItemMutation.isPending}
        handleConfirm={() => {
          if (deletingItem) {
            removeItemMutation.mutate(deletingItem)
          }
        }}
      />
    </>
  )
}
