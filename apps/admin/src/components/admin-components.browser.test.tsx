import '@/styles/index.css'

import { DataTable } from '@/components/data-table'
import { EditorDialog, useAiEditor } from '@/components/editor-dialog'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import { Button } from '@/components/ui/button'
import { DatePicker } from '@/components/ui/date-picker'
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import {
  Select,
  SelectTrigger,
  SelectContent,
  SelectItem,
  SelectGroup,
  SelectLabel,
  SelectSeparator,
  SelectValue,
} from '@/components/ui/select'
import { Slider } from '@/components/ui/slider'
import { Switch } from '@/components/ui/switch'
import { adminTableFeatures, useTable, type AdminColumnDef } from '@/lib/table'
import { useForm } from '@tanstack/react-form'
import { useState, type ReactNode, type Ref } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { z } from 'zod'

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

test('未注册预填能力或卸载助手后，编辑框仍由用户提交一次并关闭', async () => {
  const save = vi.fn<(code: string) => void>()
  const schema = z.object({ code: z.string().trim() })
  function ManualEditor() {
    const [open, setOpen] = useState(true)
    const ai = useAiEditor('/unregistered', schema, setOpen)
    const form = useForm({
      defaultValues: { code: '' },
      onSubmit: ({ value }) => {
        const values = schema.parse(value)
        save(values.code)
        ai.saved(values, { id: 'id', updatedAt: 'revision' })
      },
    })
    return (
      <EditorDialog
        ai={ai}
        open={open}
        title="新增"
        form={form}
        saveLabel="保存"
        onClose={() => setOpen(false)}
      >
        <form.Field name="code">
          {(field) => (
            <Input value={field.state.value} onChange={(e) => field.handleChange(e.target.value)} />
          )}
        </form.Field>
      </EditorDialog>
    )
  }
  render(<ManualEditor />)
  const dialog = page.getByRole('dialog', { name: '新增' })
  await dialog.getByRole('textbox').fill(' 手工录入 ')
  expect(save).not.toHaveBeenCalled()
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect.element(dialog).not.toBeInTheDocument()
  expect(save.mock.calls).toEqual([['手工录入']])
})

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

const columns: AdminColumnDef<(typeof departments)[number]>[] = [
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
  const table = useTable({
    features: adminTableFeatures,
    data: departments,
    columns,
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

test('日期选择器回填本地日期，再次选择同一天可清空', async () => {
  function DateForm() {
    const [date, setDate] = useState<Date | undefined>(new Date(2026, 0, 10))
    return <DatePicker value={date} onChange={setDate} placeholder="选择日期" />
  }

  render(<DateForm />)
  await page.getByRole('button', { name: '2026-01-10' }).click()
  const day = page.getByText('15', { exact: true })
  await day.click()
  await expect.element(day).not.toBeInTheDocument()
  await page.getByRole('button', { name: '2026-01-15' }).click()
  await day.click()
  await expect.element(page.getByRole('button', { name: '选择日期' })).toBeVisible()
})

test('表单控件支持选择、切换和键盘调整', async () => {
  render(
    <div className="grid gap-6 p-6">
      <Select defaultValue="day" items={{ day: '每天', week: '每周' }}>
        <SelectTrigger aria-label="周期">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            <SelectLabel>周期</SelectLabel>
            <SelectItem value="day">每天</SelectItem>
            <SelectSeparator />
            <SelectItem value="week">每周</SelectItem>
          </SelectGroup>
        </SelectContent>
      </Select>
      <RadioGroup defaultValue="email">
        <RadioGroupItem value="email" aria-label="邮件" />
        <RadioGroupItem value="app" aria-label="站内信" />
      </RadioGroup>
      <Switch aria-label="启用提醒" />
      <Slider defaultValue={5} max={10} />
    </div>,
  )
  const trigger = page.getByRole('combobox')
  await trigger.click()
  await page.getByRole('option', { name: '每周' }).click()
  await expect.element(trigger.getByText('每周')).toBeVisible()
  const radio = page.getByRole('radio', { name: '站内信' })
  await radio.click()
  await expect.element(radio).toBeChecked()
  const toggle = page.getByRole('switch')
  await toggle.click()
  await expect.element(toggle).toBeChecked()
  const slider = page.getByRole('slider')
  slider.element().focus()
  await userEvent.keyboard('{ArrowRight}')
  await expect.element(slider).toHaveAttribute('aria-valuenow', '6')
})
