import { Can } from '@/components/can'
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
import { TableSearchInput } from '@/components/table-search-input'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Combobox } from '@/components/ui/combobox'
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { Separator } from '@/components/ui/separator'
import { Textarea } from '@/components/ui/textarea'
import { useAiFormRun } from '@/config/ai.gen'
import { useRouteKeywordPagination } from '@/hooks/use-list-pagination'
import { useListTable } from '@/hooks/use-list-table'
import { useRowHighlight } from '@/hooks/use-row-highlight'
import { applyServerError } from '@/lib/error-handler'
import { LocalizedCodeKeySchema } from '@/lib/form-validation'
import { orpc, orpcClient } from '@/lib/orpc'
import { displayParamName } from '@/lib/preset-labels'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { invalidateSystemParams } from '@/lib/startup-config'
import { type AdminColumnDef } from '@/lib/table'
import { m } from '@/paraglide/messages.js'
import { revalidateLogic, useForm } from '@tanstack/react-form'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Lock, Pencil, Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import {
  AI_MUTABLE_PARAM_KEYS,
  CreateParamInputSchema,
  ParamSchema,
  ParamValueTypeSchema,
  type Param,
} from '@verluma/contract'

const paramFormSchema = CreateParamInputSchema.pick({
  name: true,
  value: true,
}).extend({
  key: LocalizedCodeKeySchema,
  valueType: ParamValueTypeSchema,
  description: z.string().trim().max(500).optional(),
  isPublic: z.boolean(),
  isReadonly: z.boolean(),
})

const paramDraft = ParamSchema.pick({ id: true, key: true, value: true, updatedAt: true }).strict()

type ParamFormValues = z.infer<typeof paramFormSchema>

export function ParamsPage() {
  const queryClient = useQueryClient()
  const { listPagination, keyword, changeKeyword, filters, changeFilters } =
    useRouteKeywordPagination()
  const { flashRow, highlight } = useRowHighlight()
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editingParam, setEditingParam] = useState<(Param & { expectedUpdatedAt?: string }) | null>(
    null,
  )
  const [deletingParam, setDeletingParam] = useState<Param | null>(null)

  const listQuery = useQuery({
    ...orpc.params.list.queryOptions({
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
    validators: { onDynamic: paramFormSchema },
    defaultValues: {
      key: '',
      name: '',
      value: '',
      valueType: 'string',
      description: '',
      isPublic: false,
      isReadonly: false,
    } as z.input<typeof paramFormSchema>,
  })

  function openCreateDialog() {
    setEditingParam(null)
    form.reset({
      key: '',
      name: '',
      value: '',
      valueType: 'string',
      description: '',
      isPublic: false,
      isReadonly: false,
    })
    setDialogOpen(true)
  }

  function openEditDialog(param: Param & { expectedUpdatedAt?: string }) {
    setEditingParam(param)
    // 保留 useForm 的新建默认值，避免下一次渲染把编辑回填覆盖为空白。
    form.reset(
      {
        key: param.key,
        name: param.name,
        value: param.value,
        valueType: param.valueType,
        description: param.description ?? '',
        isPublic: param.isPublic,
        isReadonly: param.isReadonly,
      },
      { keepDefaultValues: true },
    )
    setDialogOpen(true)
  }

  const saveMutation = useMutation({
    mutationFn: (values: ParamFormValues) => {
      if (editingParam) {
        return orpcClient.params.update({
          id: editingParam.id,
          expectedUpdatedAt: editingParam.expectedUpdatedAt,
          name: values.name,
          value: values.value,
          valueType: values.valueType,
          description: values.description || null,
          isPublic: values.isPublic,
        })
      }
      return orpcClient.params.create({
        key: values.key,
        name: values.name,
        value: values.value,
        valueType: values.valueType,
        description: values.description || null,
        isPublic: values.isPublic,
        isReadonly: values.isReadonly,
      })
    },
    onSuccess: (saved, submitted) => {
      toast.success(editingParam ? m.params_updated() : m.params_created())
      if (editingParam) {
        aiForm.finish({
          id: saved.id,
          updatedAt: saved.updatedAt,
          values: { value: submitted.value },
        })
        flashRow(editingParam.id)
      }
      invalidateSystemParams(queryClient, saved.key)
    },
  })

  const aiForm = useAiFormRun('/system/params', {
    required: ['param:read', 'param:write'],
    blocked: dialogOpen || Boolean(deletingParam) || saveMutation.isPending,
    getDraft: () => form.state.values,
    prepare: async (fields, signal) => {
      const draft = paramDraft.safeParse(fields).data
      if (!draft || !AI_MUTABLE_PARAM_KEYS.has(draft.key)) {
        return
      }
      const param = await orpcClient.params.getByKey({ key: draft.key }, { signal })
      if (
        param.id !== draft.id ||
        param.key !== draft.key ||
        param.updatedAt !== draft.updatedAt ||
        param.isReadonly
      ) {
        return
      }
      return () => {
        openEditDialog({ ...param, value: draft.value, expectedUpdatedAt: draft.updatedAt })
        return form.state.values.key === draft.key && form.state.values.value === draft.value
      }
    },
  })

  const removeMutation = useMutation({
    mutationFn: (id: string) => orpcClient.params.remove({ id }),
    onSuccess: () => {
      toast.success(m.params_deleted())
      setDeletingParam(null)
      void queryClient.invalidateQueries({ queryKey: orpc.params.list.key() })
    },
    onError: (err) => applyServerError(err),
  })

  const columns: AdminColumnDef<Param>[] = [
    {
      accessorKey: 'key',
      header: m.params_col_key(),
      meta: { className: 'w-60' },
      cell: ({ row }) => (
        <CodeValue className="max-w-56" title={row.original.key}>
          {row.original.key}
        </CodeValue>
      ),
    },
    {
      accessorKey: 'name',
      header: m.params_col_name(),
      cell: ({ row }) => displayParamName(row.original),
      meta: { className: 'min-w-48' },
    },
    {
      accessorKey: 'value',
      header: m.params_col_value(),
      meta: { className: 'w-64' },
      cell: ({ row }) => (
        <CodeValue className="max-w-full" title={row.original.value}>
          {row.original.value}
        </CodeValue>
      ),
    },
    {
      accessorKey: 'valueType',
      header: m.params_col_type(),
      meta: { className: 'w-24 text-center' },
      cell: ({ row }) => <Badge variant="outline">{row.original.valueType}</Badge>,
    },
    {
      accessorKey: 'isReadonly',
      header: m.params_col_attr(),
      meta: { className: 'w-40 text-center' },
      cell: ({ row }) => (
        <div className="flex items-center justify-center gap-1">
          {row.original.isReadonly ? (
            <Badge variant="secondary" className="gap-1">
              <Lock className="size-3" />
              {m.params_readonly()}
            </Badge>
          ) : (
            <Badge variant="outline">{m.params_editable()}</Badge>
          )}
          {row.original.isPublic && <Badge variant="secondary">{m.params_public()}</Badge>}
        </div>
      ),
    },
    {
      id: 'actions',
      header: m.params_col_actions(),
      cell: ({ row }) => (
        <RowActions>
          <Can
            permission="param:write"
            behavior="disable"
            guard={() => !row.original.isReadonly || m.params_guard_edit_readonly()}
          >
            <RowAction
              label={m.params_edit()}
              icon={Pencil}
              onClick={() => openEditDialog(row.original)}
            />
          </Can>
          <Separator orientation="vertical" className="mx-0.5 h-4" />
          <Can
            permission="param:write"
            behavior="disable"
            guard={() => !row.original.isReadonly || m.params_guard_delete_readonly()}
          >
            <RowAction
              label={m.params_delete()}
              icon={Trash2}
              tone="destructive"
              disabled={removeMutation.isPending}
              onClick={() => setDeletingParam(row.original)}
            />
          </Can>
        </RowActions>
      ),
    },
  ]

  const items = listQuery.data?.items ?? EMPTY_ARRAY
  const { table, display } = useListTable('params', { data: items, columns })

  return (
    <>
      <ListPageShell
        aiSearch={{
          pathname: '/system/params',
          filters,
          changeFilters,
          query: listQuery,
          blocked: dialogOpen || Boolean(deletingParam) || saveMutation.isPending,
        }}
        onClearSearch={keyword ? () => changeKeyword('') : undefined}
        emptyTitle={m.params_empty_heading()}
        emptyAction={
          <Can permission="param:write">
            <Button size="sm" onClick={() => openCreateDialog()}>
              <Plus />
              {m.params_empty_create()}
            </Button>
          </Can>
        }
        tableDisplay={display}
        actions={
          <Can permission="param:write">
            <Button size="lg" onClick={openCreateDialog}>
              <Plus className="size-4" />
              {m.params_create()}
            </Button>
          </Can>
        }
        filters={
          <TableSearchInput
            value={keyword}
            onChange={changeKeyword}
            placeholder={m.params_search_placeholder()}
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
        title={editingParam ? m.params_edit_title() : m.params_create_title()}
        saveLabel={m.params_save()}
        className="sm:max-w-md"
        onClose={() => {
          aiForm.finish()
          setDialogOpen(false)
        }}
        onCreateAnother={editingParam ? undefined : openCreateDialog}
      >
        <FormField
          form={form}
          name="key"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{m.params_col_key()}</FormLabel>
              <FormControl>
                <Input
                  placeholder={m.params_key_placeholder()}
                  disabled={Boolean(editingParam)}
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
              <FormLabel>{m.params_col_name()}</FormLabel>
              <FormControl>
                <Input
                  placeholder={m.params_name_placeholder()}
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value)}
                  onBlur={field.handleBlur}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <div className="grid grid-cols-3 gap-3">
          <FormField
            form={form}
            name="valueType"
            render={({ field }) => (
              <FormItem>
                <FormLabel>{m.params_value_type_label()}</FormLabel>
                <FormControl>
                  <Combobox
                    value={field.state.value}
                    onValueChange={field.handleChange}
                    options={['string', 'number', 'boolean', 'json'].map((value) => ({
                      value,
                      label: value,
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
            name="value"
            render={({ field }) => (
              <FormItem className="col-span-2">
                <FormLabel>{m.params_col_value()}</FormLabel>
                <FormControl>
                  <Input
                    placeholder={m.params_value_placeholder()}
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
        <FormField
          form={form}
          name="description"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{m.params_description_label()}</FormLabel>
              <FormControl>
                <Textarea
                  rows={3}
                  placeholder={m.params_description_placeholder()}
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value)}
                  onBlur={field.handleBlur}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <div className="flex flex-wrap gap-6">
          <FormField
            form={form}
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
                  {m.params_public_read()}
                </FormLabel>
              </FormItem>
            )}
          />
          {!editingParam && (
            <FormField
              form={form}
              name="isReadonly"
              render={({ field }) => (
                <FormItem className="flex flex-row items-center gap-2 space-y-0">
                  <FormControl>
                    <Checkbox
                      checked={field.state.value}
                      onCheckedChange={(checked) => field.handleChange(Boolean(checked))}
                    />
                  </FormControl>
                  <FormLabel className="cursor-pointer font-normal">
                    {m.params_readonly_hint()}
                  </FormLabel>
                </FormItem>
              )}
            />
          )}
        </div>
      </EditorDialog>

      <ConfirmDialog
        open={Boolean(deletingParam)}
        onOpenChange={(open) => {
          if (!open) {
            setDeletingParam(null)
          }
        }}
        destructive
        title={m.params_delete_title()}
        desc={m.params_delete_desc({ key: deletingParam?.key ?? '' })}
        confirmText={m.params_confirm_delete()}
        isLoading={removeMutation.isPending}
        handleConfirm={() => {
          if (deletingParam) {
            removeMutation.mutate(deletingParam.id)
          }
        }}
      />
    </>
  )
}
