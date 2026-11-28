import { expect, test, type Page } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

interface Tool {
  name: string
  inputSchema: object
  execute: (input: unknown) => unknown
}

interface TestDocument extends Document {
  modelContext: { tools: Map<string, Tool> }
}

async function installModelContext(page: Page) {
  await page.addInitScript(() => {
    const tools = new Map<string, Tool>()
    Object.defineProperty(document, 'modelContext', {
      value: {
        tools,
        registerTool(tool: Tool, { signal }: { signal: AbortSignal }) {
          tools.set(tool.name, tool)
          signal.addEventListener('abort', () => tools.delete(tool.name), { once: true })
        },
      },
    })
  })
}

function listTools(page: Page) {
  return page.evaluate(() => [...(document as TestDocument).modelContext.tools.keys()])
}

function callTool(page: Page, name: string, input: unknown) {
  return page.evaluate(
    ({ name, input }) => {
      const tool = (document as TestDocument).modelContext.tools.get(name)
      if (!tool) {
        throw new Error(`工具未注册 ${name}`)
      }
      return tool.execute(input)
    },
    { name, input },
  )
}

test.describe('字典管理 WebMCP', () => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用模拟会话验证工具权限与页面交互')

  test('工具同步筛选和表单，切换标签后撤销注册', async ({ page }) => {
    await installMockApi(page)
    await installModelContext(page)
    await page.goto('/system/dicts')
    await expect.poll(() => listTools(page)).toEqual(['filter_dicts', 'prepare_dict'])

    const listRequest = page.waitForRequest((request) => {
      if (!request.url().endsWith('/api/rpc/admin/dicts/list')) {
        return false
      }
      const { json } = request.postDataJSON() as { json?: { keyword?: string; page?: number } }
      return json?.keyword === 'record_status' && json.page === 1
    })
    await callTool(page, 'filter_dicts', { keyword: ' record_status ' })
    await expect(page.getByPlaceholder('搜索字典编码或名称...')).toHaveValue('record_status')
    await listRequest

    const draft = { code: 'payment_channel', name: '支付渠道' }
    await expect(callTool(page, 'prepare_dict', { ...draft, isPublic: true })).rejects.toThrow(
      '工具参数不符合字典契约',
    )

    let createRequests = 0
    page.on('request', (request) => {
      if (request.url().endsWith('/api/rpc/admin/dicts/create')) {
        createRequests += 1
      }
    })
    await callTool(page, 'prepare_dict', draft)
    const dialog = page.getByRole('dialog', { name: '新建数据字典' })
    await expect(dialog.getByRole('textbox', { name: '字典编码' })).toHaveValue(draft.code)
    await expect(dialog.getByRole('textbox', { name: '字典名称' })).toHaveValue(draft.name)
    await expect(callTool(page, 'prepare_dict', { ...draft, name: '另一份草稿' })).rejects.toThrow(
      '请先处理当前字典操作',
    )
    await expect(dialog.getByRole('textbox', { name: '字典名称' })).toHaveValue(draft.name)
    expect(createRequests).toBe(0)
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(dialog).toBeHidden()
    expect(createRequests).toBe(1)

    await page.getByRole('link', { name: '系统参数' }).click()
    await expect.poll(() => listTools(page)).toEqual([])
    await page.getByRole('link', { name: '字典管理' }).click()
    await expect.poll(() => listTools(page)).toEqual(['filter_dicts', 'prepare_dict'])
  })

  test('只读成员只注册筛选工具', async ({ page, context }) => {
    await context.clearCookies()
    await installMockApi(page, 'member')
    await installModelContext(page)
    await page.goto('/system/dicts')
    await expect.poll(() => listTools(page)).toEqual(['filter_dicts'])
    await expect(page.getByRole('button', { name: '新建字典' })).toHaveCount(0)
  })
})
