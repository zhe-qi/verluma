import { Can } from '@/components/can'
import { CodeValue } from '@/components/code-value'
import { DataTable } from '@/components/data-table'
import { RowAction, RowActions } from '@/components/row-actions'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import {
  getListQueryState,
  ListPageShell,
  toPaginationState,
} from '@/components/shells/list-page-shell'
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
import { useKeywordPagination } from '@/hooks/use-list-pagination'
import { useListTable } from '@/hooks/use-list-table'
import { applyServerError } from '@/lib/error-handler'
import { LocalizedCodeKeySchema } from '@/lib/form-validation'
import { orpc, orpcClient } from '@/lib/orpc'
import { displayDictName } from '@/lib/preset-labels'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { type AdminColumnDef } from '@/lib/table'
import { m } from '@/paraglide/messages.js'
import { revalidateLogic, useForm } from '@tanstack/react-form'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Eye, Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import { CreateDictTypeInputSchema, isPresetDict, type DictType } from '@verluma/contract'

import { ExampleWatermark } from './watermark'

const createExampleSchema = CreateDictTypeInputSchema.pick({
  name: true,
}).extend({
  code: LocalizedCodeKeySchema,
  description: z.string().max(500).optional(),
  sortOrder: z.int().min(0).max(10_000),
})

type CreateExampleForm = z.infer<typeof createExampleSchema>

/**
 * 黄金 CRUD 样板页：
 * 演示 `ListPageShell` + `DetailDrawerShell` + `@tanstack/react-table` + `<Can />` + `applyServerError(err, form)`。
 */
export function ExampleCrudPage() {
  return (
    <ExampleWatermark>
      <ExampleCrudContent />
    </ExampleWatermark>
  )
}

function ExampleCrudContent() {
  const queryClient = useQueryClient()
  const { listPagination, keyword, changeKeyword } = useKeywordPagination()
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
      toast.success(m.example_created())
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
      toast.success(m.example_deleted())
      void queryClient.invalidateQueries({ queryKey: orpc.dicts.list.key() })
    },
    onError: (err) => {
      applyServerError(err)
    },
  })

  const columns: AdminColumnDef<DictType>[] = [
    {
      accessorKey: 'code',
      header: m.example_code(),
      meta: { className: 'w-48' },
      cell: ({ row }) => <CodeValue>{row.original.code}</CodeValue>,
    },
    {
      accessorKey: 'name',
      header: m.example_name(),
      cell: ({ row }) => displayDictName(row.original),
      meta: { className: 'min-w-40' },
    },
    {
      accessorKey: 'status',
      header: m.example_status(),
      meta: { className: 'w-24 text-center' },
      cell: ({ row }) => <RecordStatusBadge status={row.original.status} />,
    },
    {
      accessorKey: 'sortOrder',
      header: m.example_sort(),
      meta: { className: 'w-20 text-end' },
      cell: ({ row }) => <span className="tabular-nums">{row.original.sortOrder}</span>,
    },
    {
      id: 'actions',
      header: m.example_actions(),
      cell: ({ row }) => (
        <RowActions>
          <RowAction
            label={m.example_view_details()}
            icon={Eye}
            onClick={() => rowDrawer.show(row.original)}
          />
          <Can permission="dict:write">
            <Separator orientation="vertical" className="mx-0.5 h-4" />
            <RowAction
              label={m.example_delete()}
              icon={Trash2}
              tone="destructive"
              disabled={deleteMutation.isPending || isPresetDict(row.original.code)}
              onClick={() => deleteMutation.mutate(row.original.id)}
            />
          </Can>
        </RowActions>
      ),
    },
  ]

  const items = listQuery.data?.items ?? EMPTY_ARRAY
  const { table, display } = useListTable('example', { data: items, columns })

  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col">
        <ListPageShell
          tableDisplay={display}
          actions={
            <Can permission="dict:write">
              <Button
                size="lg"
                onClick={() => setCreateOpen(true)}
                data-testid="example-create-btn"
              >
                <Plus className="size-4" />
                {m.example_create()}
              </Button>
            </Can>
          }
          filters={
            <TableSearchInput
              value={keyword}
              onChange={changeKeyword}
              placeholder={m.example_search()}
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
          <DataTable table={table} />
        </ListPageShell>
      </div>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{m.example_create_title()}</DialogTitle>
            <DialogDescription>{m.example_create_description()}</DialogDescription>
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
                  <FormLabel>{m.example_code()}</FormLabel>
                  <FormControl>
                    <Input
                      placeholder={m.example_code_placeholder()}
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
                  <FormLabel>{m.example_name()}</FormLabel>
                  <FormControl>
                    <Input
                      placeholder={m.example_name_placeholder()}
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
                  <FormLabel>{m.example_description()}</FormLabel>
                  <FormControl>
                    <Input
                      placeholder={m.example_description_placeholder()}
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
                  <FormLabel>{m.example_sort_order()}</FormLabel>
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
                {m.example_cancel()}
              </Button>
              <Button type="submit" disabled={createMutation.isPending}>
                {m.example_submit()}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <DetailDrawerShell
        open={rowDrawer.open}
        onOpenChange={rowDrawer.onOpenChange}
        onOpenChangeComplete={rowDrawer.onOpenChangeComplete}
        title={
          selectedRow
            ? m.example_details_with_name({ name: selectedRow.name })
            : m.example_details()
        }
        description={selectedRow?.code}
      >
        {selectedRow && (
          <dl className="grid grid-cols-2 gap-y-3 text-sm">
            <dt className="text-muted-foreground">ID</dt>
            <dd className="font-mono text-xs tabular-nums">{selectedRow.id}</dd>
            <dt className="text-muted-foreground">{m.example_code()}</dt>
            <dd className="font-mono text-xs">{selectedRow.code}</dd>
            <dt className="text-muted-foreground">{m.example_name()}</dt>
            <dd>{selectedRow.name}</dd>
            <dt className="text-muted-foreground">{m.example_status()}</dt>
            <dd>
              <RecordStatusBadge status={selectedRow.status} />
            </dd>
            <dt className="text-muted-foreground">{m.example_created_at()}</dt>
            <dd className="text-xs tabular-nums">{selectedRow.createdAt}</dd>
            <dt className="text-muted-foreground">{m.example_description()}</dt>
            <dd className="text-muted-foreground">{selectedRow.description ?? '—'}</dd>
          </dl>
        )}
      </DetailDrawerShell>
    </>
  )
}
