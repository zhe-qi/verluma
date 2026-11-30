import '@/styles/index.css'

import { DataTable } from '@/components/data-table'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import { Button } from '@/components/ui/button'
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { useForm } from '@tanstack/react-form'
import {
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
} from '@tanstack/react-table'
import { useState, type ReactNode, type Ref } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'

function render(ui: ReactNode) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  onTestFinished(() => {
    root.unmount()
    container.remove()
  })
  root.render(ui)
}

function DrawerForm({
  controlRef,
  inputRef,
}: {
  controlRef: Ref<HTMLElement>
  inputRef: Ref<HTMLInputElement>
}) {
  const [open, setOpen] = useState(false)
  const form = useForm({
    defaultValues: { name: '' },
    validators: {
      onSubmit: ({ value }) => ({
        fields: { name: value.name.trim() ? undefined : '请输入部门名称' },
      }),
    },
  })

  return (
    <>
      <Button onClick={() => setOpen(true)}>编辑部门</Button>
      <DetailDrawerShell
        open={open}
        onOpenChange={setOpen}
        title="部门设置"
        description="维护部门的显示名称"
        footer={
          <Button type="submit" form="department-form">
            保存
          </Button>
        }
      >
        <form
          id="department-form"
          onSubmit={(event) => {
            event.preventDefault()
            void form.handleSubmit()
          }}
        >
          <FormField
            form={form}
            name="name"
            render={({ field }) => (
              <FormItem>
                <FormLabel>部门名称</FormLabel>
                <FormControl ref={controlRef}>
                  <Input
                    ref={inputRef}
                    value={field.state.value}
                    onChange={(event) => field.handleChange(event.target.value)}
                    onBlur={field.handleBlur}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </form>
      </DetailDrawerShell>
    </>
  )
}

test('详情抽屉展示表单，提交空名称时关联字段错误，并可按 Esc 关闭', async () => {
  const cleanControl = vi.fn<() => void>()
  const cleanInput = vi.fn<() => void>()
  render(<DrawerForm controlRef={() => cleanControl} inputRef={() => cleanInput} />)
  await page.getByRole('button', { name: '编辑部门' }).click()

  const drawer = page.getByRole('dialog', { name: '部门设置' })
  const nameField = drawer.getByRole('textbox', { name: '部门名称' })
  await expect.element(drawer).toBeVisible()
  await expect.element(nameField).toBeVisible()
  await expect.element(nameField).not.toHaveFocus()
  await document.fonts.ready
  await expect(drawer).toMatchScreenshot('department-drawer')

  await drawer.getByRole('button', { name: '保存' }).click()
  await expect.element(nameField).toHaveAttribute('aria-invalid', 'true')
  await expect.element(nameField).toHaveAccessibleDescription('请输入部门名称')
  await expect(drawer).toMatchScreenshot('department-drawer-invalid')

  await userEvent.keyboard('{Escape}')
  await expect.element(drawer).not.toBeInTheDocument()
  expect(cleanControl).toHaveBeenCalled()
  expect(cleanInput).toHaveBeenCalled()
})

const departments = [
  { name: '运营部', members: 12 },
  { name: '技术部', members: 4 },
  { name: '财务部', members: 7 },
]

const columns: ColumnDef<(typeof departments)[number]>[] = [
  { accessorKey: 'name', header: '部门', meta: { className: 'min-w-40' } },
  {
    accessorKey: 'members',
    header: ({ column }) => (
      <Button variant="ghost" size="sm" onClick={() => column.toggleSorting(false)}>
        按成员数升序
      </Button>
    ),
    meta: { className: 'w-40 text-right' },
  },
]

function DepartmentTable() {
  const table = useReactTable({
    data: departments,
    columns,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  })

  return (
    <section aria-label="部门列表" className="bg-card w-lg rounded-lg border">
      <DataTable table={table} />
    </section>
  )
}

test('数据表格按成员数排序并呈现排序后的布局', async () => {
  render(<DepartmentTable />)
  const region = page.getByRole('region', { name: '部门列表' })
  const rows = region.getByRole('row')
  await expect.element(rows.nth(1).getByRole('cell').first()).toHaveTextContent('运营部')

  await region.getByRole('button', { name: '按成员数升序' }).click()
  await expect.element(rows.nth(1).getByRole('cell').first()).toHaveTextContent('技术部')
  await expect.element(rows.nth(2).getByRole('cell').first()).toHaveTextContent('财务部')
  await expect.element(rows.nth(3).getByRole('cell').first()).toHaveTextContent('运营部')
  await document.fonts.ready
  await expect(region).toMatchScreenshot('department-table-sorted')
})
