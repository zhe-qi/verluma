import { Can } from '@/components/can'
import { CodeValue } from '@/components/code-value'
import { DataTable } from '@/components/data-table'
import { RowAction, RowActions } from '@/components/row-actions'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import { ListPageShell, toPaginationState } from '@/components/shells/list-page-shell'
import { RecordStatusBadge } from '@/components/status-badge'
import { TableSearchInput } from '@/components/table-search-input'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { Separator } from '@/components/ui/separator'
import { useDetailDrawer } from '@/hooks/use-detail-drawer'
import { useListPagination } from '@/hooks/use-list-pagination'
import { applyServerError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { RECORD_STATUS_LABELS } from '@/lib/record-status'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { revalidateLogic, useForm } from '@tanstack/react-form'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table'
import { Eye, Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import { CreateDictTypeInputSchema, type DictType } from '@verluma/contract'

const createExampleSchema = CreateDictTypeInputSchema.pick({
  code: true,
  name: true,
}).extend({
  description: z.string().max(500).optional(),
  sortOrder: z.int().min(0).max(10_000),
})

type CreateExampleForm = z.infer<typeof createExampleSchema>

/**
 * 黄金 CRUD 样板页：
 * 演示 `ListPageShell` + `DetailDrawerShell` + `@tanstack/react-table` + `<Can />` + `applyServerError(err, form)`。
 */
export function ExampleCrudPage() {
  const queryClient = useQueryClient()
  const listPagination = useListPagination()
  const [keyword, setKeyword] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const rowDrawer = useDetailDrawer<DictType>()
  const selectedRow = rowDrawer.selected

  const listQuery = useQuery({
    ...orpc.dicts.list.queryOptions({
      input: {
        page: listPagination.page,
        pageSize: listPagination.pageSize,
        keyword: keyword || undefined,
      },
    }),
    // 翻页/筛选时保留上一次结果，避免列表整体退回骨架造成闪烁
    placeholderData: keepPreviousData,
  })

  const form = useForm({
    onSubmit: ({ value }) => createMutation.mutate(value),
    validationLogic: revalidateLogic(),
    validators: { onDynamic: createExampleSchema },
    defaultValues: {
      code: '',
      name: '',
      description: '',
      sortOrder: 0,
    } as z.input<typeof createExampleSchema>,
  })

  const createMutation = useMutation({
    mutationFn: (values: CreateExampleForm) =>
      orpcClient.dicts.create({
        code: values.code,
        name: values.name,
        description: values.description || null,
        sortOrder: values.sortOrder,
        status: 'active',
      }),
    onSuccess: () => {
      toast.success('创建成功')
      setCreateOpen(false)
      form.reset()
      void queryClient.invalidateQueries({ queryKey: orpc.dicts.list.key() })
    },
    onError: (err) => {
      applyServerError(err, form)
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (id: string) => orpcClient.dicts.remove({ id }),
    onSuccess: () => {
      toast.success('已删除记录')
      void queryClient.invalidateQueries({ queryKey: orpc.dicts.list.key() })
    },
    onError: (err) => {
      applyServerError(err)
    },
  })

  const columns: ColumnDef<DictType>[] = [
    {
      accessorKey: 'code',
      header: '编码',
      meta: { className: 'w-48' },
      cell: ({ row }) => <CodeValue>{row.original.code}</CodeValue>,
    },
    {
      accessorKey: 'name',
      header: '名称',
      meta: { className: 'min-w-40' },
    },
    {
      accessorKey: 'status',
      header: '状态',
      meta: { className: 'w-24 text-center' },
      cell: ({ row }) => <RecordStatusBadge status={row.original.status} />,
    },
    {
      accessorKey: 'sortOrder',
      header: '排序',
      meta: { className: 'w-20 text-end' },
      cell: ({ row }) => <span className="tabular-nums">{row.original.sortOrder}</span>,
    },
    {
      id: 'actions',
      header: '操作',
      meta: { className: 'w-36 text-end' },
      cell: ({ row }) => (
        <RowActions>
          <RowAction label="查看详情" icon={Eye} onClick={() => rowDrawer.show(row.original)} />
          <Can permission="dict:write">
            <Separator orientation="vertical" className="mx-0.5 h-4" />
            <RowAction
              label="删除"
              icon={Trash2}
              tone="destructive"
              disabled={deleteMutation.isPending}
              onClick={() => deleteMutation.mutate(row.original.id)}
            />
          </Can>
        </RowActions>
      ),
    },
  ]

  const items = listQuery.data?.items ?? EMPTY_ARRAY
  const table = useReactTable({
    data: items,
    columns,
    getCoreRowModel: getCoreRowModel(),
  })

  return (
    <>
      <ListPageShell
        actions={
          <Can permission="dict:write">
            <Button onClick={() => setCreateOpen(true)} data-testid="example-create-btn">
              <Plus className="size-4" />
              新建记录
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
            placeholder="按编码或名称搜索..."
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

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>新建样板记录</DialogTitle>
            <DialogDescription>
              提交后若服务端返回 400 字段校验错误，将自动回填至对应输入框下方。
            </DialogDescription>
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
              name="code"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>编码</FormLabel>
                  <FormControl>
                    <Input
                      placeholder="例如 order_status"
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
                  <FormLabel>名称</FormLabel>
                  <FormControl>
                    <Input
                      placeholder="例如 订单状态"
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
              name="description"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>描述</FormLabel>
                  <FormControl>
                    <Input
                      placeholder="可选说明"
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
              name="sortOrder"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>排序值</FormLabel>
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
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={createMutation.isPending}>
                提交创建
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <DetailDrawerShell
        open={rowDrawer.open}
        onOpenChange={rowDrawer.onOpenChange}
        onOpenChangeComplete={rowDrawer.onOpenChangeComplete}
        title={selectedRow ? `记录详情 · ${selectedRow.name}` : '记录详情'}
        description={selectedRow?.code}
      >
        {selectedRow && (
          <dl className="grid grid-cols-2 gap-y-3 text-sm">
            <dt className="text-muted-foreground">ID</dt>
            <dd className="font-mono text-xs tabular-nums">{selectedRow.id}</dd>
            <dt className="text-muted-foreground">编码</dt>
            <dd className="font-mono text-xs">{selectedRow.code}</dd>
            <dt className="text-muted-foreground">名称</dt>
            <dd>{selectedRow.name}</dd>
            <dt className="text-muted-foreground">状态</dt>
            <dd>{RECORD_STATUS_LABELS[selectedRow.status]}</dd>
            <dt className="text-muted-foreground">创建时间</dt>
            <dd className="text-xs tabular-nums">{selectedRow.createdAt}</dd>
            <dt className="text-muted-foreground">描述</dt>
            <dd className="text-muted-foreground">{selectedRow.description ?? '—'}</dd>
          </dl>
        )}
      </DetailDrawerShell>
    </>
  )
}
