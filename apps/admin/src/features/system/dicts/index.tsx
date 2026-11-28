import { Can } from '@/components/can'
import { CodeValue } from '@/components/code-value'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DataTable } from '@/components/data-table'
import { RowAction, RowActions } from '@/components/row-actions'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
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
import { useDetailDrawer } from '@/hooks/use-detail-drawer'
import { useListPagination } from '@/hooks/use-list-pagination'
import { dictQueryOptions } from '@/lib/dict-query'
import { applyServerError } from '@/lib/error-handler'
import { LocalizedCodeKeySchema } from '@/lib/form-validation'
import { orpc, orpcClient } from '@/lib/orpc'
import { displayDictName, displayDictLabel } from '@/lib/preset-labels'
import { RECORD_STATUS_OPTIONS } from '@/lib/record-status'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { m } from '@/paraglide/messages.js'
import { revalidateLogic, useForm } from '@tanstack/react-form'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table'
import { ListTree, Pencil, Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import {
  CreateDictItemInputSchema,
  CreateDictTypeInputSchema,
  RecordStatusSchema,
  type DictItem,
  type DictType,
} from '@verluma/contract'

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
  const listPagination = useListPagination()
  const [keyword, setKeyword] = useState('')
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editingDict, setEditingDict] = useState<DictType | null>(null)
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
        keyword: keyword || undefined,
      },
    }),
    placeholderData: keepPreviousData,
  })

  const itemsQuery = useQuery({
    ...orpc.dicts.listItems.queryOptions({
      input: { dictTypeId: activeDict?.id ?? '', page: 1, pageSize: 50 },
    }),
    enabled: Boolean(activeDict?.id),
  })

  const dictForm = useForm({
    onSubmit: ({ value }) => saveDictMutation.mutate(value),
    validationLogic: revalidateLogic(),
    validators: { onDynamic: dictFormSchema },
    defaultValues: defaultDictFormValues,
  })

  const itemForm = useForm({
    onSubmit: ({ value }) => {
      if (activeDict) {
        saveItemMutation.mutate({ values: value, dictTypeId: activeDict.id, item: editingItem })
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

  function invalidateDictItems(dictTypeId: string, code: string) {
    void queryClient.invalidateQueries({
      queryKey: orpc.dicts.listItems.key({ input: { dictTypeId } }),
    })
    invalidateDict(code)
  }

  function openCreateDialog(draft?: DictDraft) {
    setEditingDict(null)
    dictForm.reset(
      {
        ...defaultDictFormValues,
        ...draft,
        description: draft?.description ?? '',
      },
      { keepDefaultValues: true },
    )
    setDialogOpen(true)
  }

  function filterDicts(value: string) {
    setKeyword(value)
    listPagination.resetPage()
  }

  function openEditDialog(dict: DictType) {
    setEditingDict(dict)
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
    setDialogOpen(true)
  }

  const saveDictMutation = useMutation({
    mutationFn: (values: z.infer<typeof dictFormSchema>) => {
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
      return orpcClient.dicts.create({
        code: values.code,
        name: values.name,
        description: values.description || null,
        isPublic: values.isPublic,
        sortOrder: values.sortOrder,
        status: values.status,
      })
    },
    onSuccess: (saved) => {
      toast.success(editingDict ? m.dicts_type_updated() : m.dicts_type_created())
      setDialogOpen(false)
      dictForm.reset()
      void queryClient.invalidateQueries({ queryKey: orpc.dicts.list.key() })
      invalidateDict(saved.code)
    },
    onError: (err) => applyServerError(err, dictForm),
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
      item,
    }: {
      values: z.infer<typeof dictItemSchema>
      dictTypeId: string
      item: DictItem | null
    }) => {
      if (item) {
        return orpcClient.dicts.updateItem({ id: item.id, label: values.label })
      }
      return orpcClient.dicts.createItem({
        dictTypeId,
        value: values.value,
        label: values.label,
        sortOrder: 0,
        status: 'active',
        isDefault: false,
      })
    },
    onSuccess: (saved, { item }) => {
      toast.success(item ? m.dicts_item_updated() : m.dicts_item_added())
      resetItemForm()
      invalidateDictItems(saved.dictTypeId, saved.dictCode)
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
      invalidateDictItems(item.dictTypeId, item.dictCode)
    },
    onError: (err) => applyServerError(err),
  })

  const columns: ColumnDef<DictType>[] = [
    {
      accessorKey: 'code',
      header: m.dicts_col_code(),
      meta: { className: 'w-48' },
      cell: ({ row }) => <CodeValue>{row.original.code}</CodeValue>,
    },
    {
      accessorKey: 'name',
      header: m.dicts_col_name(),
      cell: ({ row }) => displayDictName(row.original),
      meta: { className: 'min-w-40' },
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
      meta: { className: 'w-36 text-end' },
      cell: ({ row }) => (
        <RowActions>
          <RowAction
            label={m.dicts_items()}
            icon={ListTree}
            onClick={() => {
              resetItemForm()
              dictDrawer.show(row.original)
            }}
          />
          <Can permission="dict:write">
            <RowAction
              label={m.dicts_edit()}
              icon={Pencil}
              onClick={() => openEditDialog(row.original)}
            />
            <Separator orientation="vertical" className="mx-0.5 h-4" />
            <RowAction
              label={m.dicts_delete()}
              icon={Trash2}
              tone="destructive"
              onClick={() => setDeletingDict(row.original)}
            />
          </Can>
        </RowActions>
      ),
    },
  ]

  const items = listQuery.data?.items ?? EMPTY_ARRAY
  const table = useReactTable({ data: items, columns, getCoreRowModel: getCoreRowModel() })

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
        actions={
          <Can permission="dict:write">
            <Button onClick={() => openCreateDialog()}>
              <Plus className="size-4" />
              {m.dicts_create()}
            </Button>
          </Can>
        }
        filters={
          <TableSearchInput
            value={keyword}
            onChange={filterDicts}
            placeholder={m.dicts_search_placeholder()}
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
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{editingDict ? m.dicts_edit_title() : m.dicts_create_title()}</DialogTitle>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void dictForm.handleSubmit()
            }}
            className="space-y-4"
          >
            <FormField
              form={dictForm}
              name="code"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{m.dicts_col_code()}</FormLabel>
                  <FormControl>
                    <Input
                      placeholder={m.dicts_code_placeholder()}
                      disabled={Boolean(editingDict)}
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
                    <Input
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
                  <FormLabel className="cursor-pointer font-normal">
                    {m.dicts_public_read()}
                  </FormLabel>
                </FormItem>
              )}
            />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setDialogOpen(false)}>
                {m.dicts_cancel()}
              </Button>
              <Button type="submit" disabled={saveDictMutation.isPending}>
                {m.dicts_save()}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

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
                <Button type="submit" disabled={saveItemMutation.isPending}>
                  {editingItem ? m.dicts_save_label() : m.dicts_add()}
                </Button>
              </div>
            </form>
          </Can>

          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{m.dicts_value_label()}</TableHead>
                <TableHead className="min-w-40">{m.dicts_label_label()}</TableHead>
                <TableHead className="text-end">{m.dicts_col_sort()}</TableHead>
                <TableHead className="text-end">{m.dicts_col_actions()}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(itemsQuery.data?.items ?? []).length === 0 ? (
                <TableRow>
                  <TableCell colSpan={4} className="text-muted-foreground h-24 text-center text-xs">
                    {m.dicts_items_empty()}
                  </TableCell>
                </TableRow>
              ) : (
                (itemsQuery.data?.items ?? []).map((item) => (
                  <TableRow key={item.id}>
                    <TableCell className="font-mono text-xs">{item.value}</TableCell>
                    <TableCell>{displayDictLabel(item.dictCode, item.value, item.label)}</TableCell>
                    <TableCell className="text-end tabular-nums">{item.sortOrder}</TableCell>
                    <TableCell className="text-end">
                      <Can permission="dict:write">
                        <RowActions>
                          <RowAction
                            label={m.dicts_edit_item()}
                            icon={Pencil}
                            disabled={saveItemMutation.isPending}
                            onClick={() => {
                              setEditingItem(item)
                              itemForm.reset(
                                { value: item.value, label: item.label },
                                { keepDefaultValues: true },
                              )
                            }}
                          />
                          <Separator orientation="vertical" className="mx-0.5 h-4" />
                          <RowAction
                            label={m.dicts_delete_item()}
                            icon={Trash2}
                            tone="destructive"
                            onClick={() => setDeletingItem(item)}
                          />
                        </RowActions>
                      </Can>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>

          <div className="text-muted-foreground flex items-center gap-1 px-4 pt-1 pb-3 text-xs">
            {m.dicts_items_total({ count: itemsQuery.data?.pagination.total ?? 0 })}
          </div>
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
