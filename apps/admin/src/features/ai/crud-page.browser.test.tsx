import '@/styles/index.css'

import { EditorDialog, useAiEditor } from '@/components/editor-dialog'
import { ListPageShell } from '@/components/shells/list-page-shell'
import type { AiFormPage, SavedForm } from '@/config/ai-form'
import { LayoutProvider } from '@/context/layout-provider'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useForm } from '@tanstack/react-form'
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { Activity, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { assert, expect, onTestFinished, test, vi } from 'vitest'
import { page } from 'vitest/browser'
import { z } from 'zod'

let editor: AiFormPage | undefined
const finish = vi.fn<(saved?: SavedForm) => void>()

vi.mock('@/app/modules/ai.gen', async () => ({
  ...(await import('./use-ai-list-search')),
  getAiCreateForm: () => ({ required: ['dict:read', 'dict:write'], input: ['code'] }),
  useAiFormRun: (_path: string, options: AiFormPage) => {
    editor = options
    return { finish }
  },
}))

function render(ui: ReactNode) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  onTestFinished(() => {
    root.unmount()
    container.remove()
    useAiAssistantStore.getState().reset()
    finish.mockClear()
  })
  root.render(ui)
  return root
}

test('列表按注册表绑定搜索，未声明的状态、分页和详情不参与读写', async () => {
  const pathname = '/system/roles'
  const changeFilters = vi.fn<(patch: { keyword?: string }) => void>()
  const filters = { keyword: '旧条件', status: 'active' as const, page: 2, detailId: '详情' }
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: [pathname + '?keyword=next&status=disabled'] }),
    routeTree: createRootRoute({
      component: () => (
        <LayoutProvider>
          <ListPageShell aiSearch={{ pathname, filters, changeFilters }}>{null}</ListPageShell>
        </LayoutProvider>
      ),
    }),
  })
  render(<RouterProvider router={router} />)
  await expect.poll(() => changeFilters.mock.calls).toEqual([[{ keyword: 'next' }]])
  expect(useAiAssistantStore.getState().pageSnapshots[pathname]).toEqual({
    activeFilters: { keyword: '旧条件' },
  })
})

const schema = z.object({ code: z.string().trim().min(1) })

test('预填拒绝非白名单字段，人工保存等待期间隐藏页面仍按真实提交发送回执', async () => {
  const saved = Promise.withResolvers<void>()
  const submit = vi.fn<() => Promise<void>>(() => saved.promise)
  const response = { id: 'id', updatedAt: 'revision', code: '响应值' }
  function CreateDialog() {
    const [open, setOpen] = useState(false)
    const ai = useAiEditor('/system/dicts', schema, setOpen)
    const form = useForm({
      defaultValues: { code: '' },
      onSubmit: async ({ value }) => {
        const values = { ...schema.parse(value), privateValue: '仅业务使用' }
        await submit()
        ai.saved(values, response)
      },
    })
    return (
      <EditorDialog
        ai={ai}
        open={open}
        title="创建"
        form={form}
        saveLabel="保存"
        onClose={() => setOpen(false)}
      >
        <form.Field name="code">
          {(field) => (
            <input value={field.state.value} onChange={(e) => field.handleChange(e.target.value)} />
          )}
        </form.Field>
      </EditorDialog>
    )
  }
  const root = render(
    <Activity mode="visible">
      <CreateDialog />
    </Activity>,
  )
  await expect.poll(() => editor?.blocked).toBe(false)
  assert.isDefined(editor)
  expect(editor.required).toEqual(['dict:read', 'dict:write'])
  const signal = new AbortController().signal
  expect(await editor.prepare({ code: '预填', extra: '越界' }, signal)).toBeUndefined()
  expect(await editor.prepare({ code: ' ' }, signal)).toBeUndefined()
  const apply = await editor.prepare({ code: '预填' }, signal)
  expect(apply?.()).toBe(true)
  const field = page.getByRole('textbox')
  await expect.element(field).toHaveValue('预填')
  expect(editor.blocked).toBe(true)
  expect(submit).not.toHaveBeenCalled()
  await field.fill(' 用户改写 ')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  expect(submit).toHaveBeenCalledOnce()
  flushSync(() =>
    root.render(
      <Activity mode="hidden">
        <CreateDialog />
      </Activity>,
    ),
  )
  saved.resolve()
  await expect
    .poll(() => finish.mock.calls[0]?.[0])
    .toEqual({
      id: response.id,
      updatedAt: response.updatedAt,
      values: { code: '用户改写' },
    })
})
