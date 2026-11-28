import { Can } from '@/components/can'
import { CodeValue } from '@/components/code-value'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DataTable } from '@/components/data-table'
import { RowAction, RowActions } from '@/components/row-actions'
import { ListPageShell, toPaginationState } from '@/components/shells/list-page-shell'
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
import { useListPagination } from '@/hooks/use-list-pagination'
import { applyServerError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { startupConfigQuery } from '@/lib/startup-config'
import { revalidateLogic, useForm } from '@tanstack/react-form'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table'
import { Lock, Pencil, Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import {
  CreateParamInputSchema,
  ParamValueTypeSchema,
  SITE_NAME_PARAM_KEY,
  type Param,
} from '@verluma/contract'

const paramFormSchema = CreateParamInputSchema.pick({
  key: true,
  name: true,
  value: true,
}).extend({
  valueType: ParamValueTypeSchema,
  description: z.string().trim().max(500).optional(),
  isPublic: z.boolean(),
  isReadonly: z.boolean(),
})

type ParamFormValues = z.infer<typeof paramFormSchema>

export function ParamsPage() {
  const queryClient = useQueryClient()
  const listPagination = useListPagination()
  const [keyword, setKeyword] = useState('')
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editingParam, setEditingParam] = useState<Param | null>(null)
  const [deletingParam, setDeletingParam] = useState<Param | null>(null)

  const listQuery = useQuery({
    ...orpc.params.list.queryOptions({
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

  function openEditDialog(param: Param) {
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
    onSuccess: (saved) => {
      toast.success(editingParam ? '系统参数已更新' : '系统参数已创建')
      setDialogOpen(false)
      form.reset()
      void queryClient.invalidateQueries({ queryKey: orpc.params.list.key() })
      if (saved.key === SITE_NAME_PARAM_KEY) {
        void queryClient.invalidateQueries({ queryKey: startupConfigQuery.queryKey })
      }
    },
    onError: (err) => applyServerError(err, form),
  })

  const removeMutation = useMutation({
    mutationFn: (id: string) => orpcClient.params.remove({ id }),
    onSuccess: () => {
      toast.success('系统参数已删除')
      setDeletingParam(null)
      void queryClient.invalidateQueries({ queryKey: orpc.params.list.key() })
    },
    onError: (err) => applyServerError(err),
  })

  const columns: ColumnDef<Param>[] = [
    {
      accessorKey: 'key',
      header: '参数键',
      meta: { className: 'w-60' },
      cell: ({ row }) => (
        <CodeValue className="max-w-56" title={row.original.key}>
          {row.original.key}
        </CodeValue>
      ),
    },
    {
      accessorKey: 'name',
      header: '参数名称',
      meta: { className: 'min-w-48' },
    },
    {
      accessorKey: 'value',
      header: '参数值',
      meta: { className: 'w-64' },
      cell: ({ row }) => (
        <CodeValue className="max-w-full" title={row.original.value}>
          {row.original.value}
        </CodeValue>
      ),
    },
    {
      accessorKey: 'valueType',
      header: '类型',
      meta: { className: 'w-24 text-center' },
      cell: ({ row }) => <Badge variant="outline">{row.original.valueType}</Badge>,
    },
    {
      accessorKey: 'isReadonly',
      header: '属性',
      meta: { className: 'w-40 text-center' },
      cell: ({ row }) => (
        <div className="flex items-center justify-center gap-1">
          {row.original.isReadonly ? (
            <Badge variant="secondary" className="gap-1">
              <Lock className="size-3" />
              只读
            </Badge>
          ) : (
            <Badge variant="outline">可编辑</Badge>
          )}
          {row.original.isPublic && <Badge variant="secondary">公开</Badge>}
        </div>
      ),
    },
    {
      id: 'actions',
      header: '操作',
      meta: { className: 'w-28 text-end' },
      cell: ({ row }) => (
        <RowActions>
          <Can
            permission="param:write"
            behavior="disable"
            guard={() => !row.original.isReadonly || '只读系统参数禁止修改'}
          >
            <RowAction label="编辑" icon={Pencil} onClick={() => openEditDialog(row.original)} />
          </Can>
          <Separator orientation="vertical" className="mx-0.5 h-4" />
          <Can
            permission="param:write"
            behavior="disable"
            guard={() => !row.original.isReadonly || '只读系统参数禁止删除'}
          >
            <RowAction
              label="删除"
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
  const table = useReactTable({ data: items, columns, getCoreRowModel: getCoreRowModel() })

  return (
    <>
      <ListPageShell
        actions={
          <Can permission="param:write">
            <Button onClick={openCreateDialog}>
              <Plus className="size-4" />
              新建参数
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
            placeholder="搜索参数键或名称..."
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
            <DialogTitle>{editingParam ? '编辑系统参数' : '新建系统参数'}</DialogTitle>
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
              name="key"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>参数键</FormLabel>
                  <FormControl>
                    <Input
                      placeholder="例如 sys.maintenance_mode"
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
                  <FormLabel>参数名称</FormLabel>
                  <FormControl>
                    <Input
                      placeholder="例如 维护模式开关"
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
                    <FormLabel>值类型</FormLabel>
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
                    <FormLabel>参数值</FormLabel>
                    <FormControl>
                      <Input
                        placeholder="例如 false"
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
                  <FormLabel>说明（可选）</FormLabel>
                  <FormControl>
                    <Input
                      placeholder="描述参数用途与生效范围"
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
                    <FormLabel className="cursor-pointer font-normal">公开可读</FormLabel>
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
                        设为只读（创建后不可改删）
                      </FormLabel>
                    </FormItem>
                  )}
                />
              )}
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

      <ConfirmDialog
        open={Boolean(deletingParam)}
        onOpenChange={(open) => {
          if (!open) {
            setDeletingParam(null)
          }
        }}
        destructive
        title="确认删除系统参数"
        desc={`确定要永久删除系统参数「${deletingParam?.key ?? ''}」吗？`}
        confirmText="确认删除"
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
