import { expect, test, type Page } from '@playwright/test'

import {
  AiRunSchema,
  ContinueAiRunInputSchema,
  StartAiRunInputSchema,
  type AiRun,
  type ContinueAiRunInput,
} from '@verluma/contract'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

const code = 'order_status'
const name = '订单状态'
const draft = { type: 'draft', code, name } as const
const id = '0195b4e2-0000-7000-8000-000000000399'

type Pilot = {
  start(): Promise<AiRun['action']>
  respond(receipt: ContinueAiRunInput['receipt']): Promise<AiRun['action']>
  intent?: string
  holdDetails?: Promise<void>
  readOnly?: boolean
  invalid?: 'expired' | 'other-tab'
}

async function open(page: Page, pilot: Pilot) {
  const calls: string[] = []
  const receipts: ContinueAiRunInput['receipt'][] = []
  const runId = crypto.randomUUID()
  let cursor: Omit<ContinueAiRunInput, 'receipt'> | undefined
  await installMockApi(page)
  await page.route('**/api/rpc/admin/dicts/getById', async (route) => {
    expect(route.request().postDataJSON()?.json).toEqual({ id })
    await pilot.holdDetails
    return route.fulfill({ json: { json: { id, code, name, status: 'disabled' } } })
  })
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({
      json: {
        json: {
          ...ADMIN_PROFILE,
          permissions: pilot.readOnly
            ? ['ai:use', 'dict:read']
            : [...ADMIN_PROFILE.permissions, 'ai:use'],
        },
      },
    }),
  )
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path.includes('/api/')) {
      calls.push(path)
    }
  })
  await page.route('**/api/rpc/admin/ai/**', async (route) => {
    const raw = route.request().postDataJSON()?.json
    let action: AiRun['action']
    if (route.request().url().endsWith('/startRun')) {
      const { intent, tabId, viewVersion } = StartAiRunInputSchema.parse(raw)
      if (pilot.intent) {
        expect(intent).toBe(pilot.intent)
      } else {
        expect(intent).toContain(code)
      }
      cursor = { tabId, viewVersion, runId, version: 1, callId: crypto.randomUUID() }
      action = await pilot.start()
    } else {
      expect(route.request().url()).toContain('/continueRun')
      const { receipt, ...binding } = ContinueAiRunInputSchema.parse(raw)
      expect(binding).toEqual(cursor)
      receipts.push(receipt)
      cursor = { ...binding, version: binding.version + 1, callId: crypto.randomUUID() }
      action = await pilot.respond(receipt)
    }
    const expiresAt = new Date(
      Date.now() + (pilot.invalid === 'expired' ? -1 : 60_000),
    ).toISOString()
    const tabId = pilot.invalid === 'other-tab' ? crypto.randomUUID() : cursor.tabId
    const run = AiRunSchema.parse({ ...cursor, tabId, action, expiresAt })
    await route.fulfill({ json: { json: run } })
  })
  await page.goto('/system/dicts')
  await page.getByRole('button', { name: '字典助手' }).click()
  if (pilot.intent) {
    await page.getByRole('textbox', { name: '要查哪个字典？' }).fill(pilot.intent)
  }
  await page.getByRole('button', { name: '开始查找' }).click()
  return { calls, receipts }
}

test.describe('字典助手', () => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '固定授权、字典与 Run 回执，隔离实际写入')

  test('刷新仅续接同一澄清，显式停止后再刷新不重复恢复', async ({ page }) => {
    const { calls, receipts } = await open(page, {
      start: async () => ({ type: 'clarify', code }),
      respond: async (receipt) =>
        receipt.type === 'resume'
          ? { type: 'clarify', code }
          : { type: 'done', result: 'cancelled' },
    })
    await expect(page.getByRole('textbox', { name: '字典编码', exact: true })).toHaveValue(code)
    await page.reload()
    await expect(page.getByRole('textbox', { name: '字典编码', exact: true })).toHaveValue(code)
    await expect.poll(() => receipts).toEqual([{ type: 'resume' }])
    await page.getByRole('button', { name: '停止核对' }).click()
    await expect.poll(() => receipts).toEqual([{ type: 'resume' }, { type: 'cancelled' }])
    await page.reload()
    await expect(page.getByRole('button', { name: '字典助手' })).toBeVisible()
    expect(calls.filter((path) => path.endsWith('/startRun'))).toHaveLength(1)
    expect(receipts).toHaveLength(2)
  })

  test('预填回执丢失后，联网只核对状态，不再次预填', async ({ page }) => {
    const { calls, receipts } = await open(page, {
      start: async () => ({ type: 'clarify', name }),
      respond: async (receipt) =>
        receipt.type === 'clarified' ? draft : { type: 'done', result: 'found', code },
    })
    await page.route('**/api/rpc/admin/ai/continueRun', async (route) => {
      const input = ContinueAiRunInputSchema.parse(route.request().postDataJSON().json)
      if (input.receipt.type === 'drafted') {
        await route.abort('internetdisconnected')
      } else {
        await route.fallback()
      }
    })
    await page.getByRole('textbox', { name: '字典编码', exact: true }).fill(code)
    await expect(page.getByRole('textbox', { name: '字典名称', exact: true })).toHaveValue(name)
    await page.getByRole('button', { name: '开始查找' }).click()
    const editor = page.getByRole('dialog', { name: '新建数据字典' })
    await expect(editor.getByLabel('字典名称')).toHaveValue(name)
    await editor.getByRole('button', { name: '取消' }).click()
    await expect(page.getByRole('button', { name: '字典助手' })).toBeEnabled()
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect
      .poll(() => receipts.map((receipt) => receipt.type))
      .toEqual(['clarified', 'resume'])
    await expect(editor).toHaveCount(0)
    expect(calls.filter((path) => path.endsWith('/startRun'))).toHaveLength(1)
  })

  test('刷新后只查状态，迟到的恢复请求不覆盖人工草稿', async ({ page }) => {
    const gate = Promise.withResolvers<void>()
    const { calls, receipts } = await open(page, {
      start: async () => draft,
      respond: async (receipt) => {
        if (receipt.type === 'drafted') {
          return { type: 'awaitSave', code }
        }
        await gate.promise
        return { type: 'done', result: 'found', code }
      },
    })
    await expect.poll(() => receipts).toEqual([{ type: 'drafted' }])
    await page.reload()
    await expect.poll(() => receipts).toEqual([{ type: 'drafted' }, { type: 'resume' }])
    await page.getByRole('button', { name: '新建字典' }).click()
    const field = page.getByRole('dialog', { name: '新建数据字典' }).getByLabel('字典名称')
    await field.fill('手工输入')
    gate.resolve()
    await expect(page.getByText(/重新查询已找到 order_status/)).toBeVisible()
    await expect(field).toHaveValue('手工输入')
    expect(calls.filter((path) => path.endsWith('/startRun'))).toHaveLength(1)
    expect(calls.some((path) => path.endsWith('/dicts/create'))).toBe(false)
  })

  test('只有字典读取权限时可查看列表，但无助手入口', async ({ page }) => {
    await installMockApi(page)
    await page.route('**/api/rpc/admin/auth/me', (route) =>
      route.fulfill({
        json: { json: { ...ADMIN_PROFILE, isSuperAdmin: false, permissions: ['dict:read'] } },
      }),
    )
    await page.goto('/system/dicts')
    await expect(page.getByRole('row', { name: /record_status/ })).toBeVisible()
    await expect(page.getByRole('button', { name: '字典助手' })).toHaveCount(0)
  })

  test('无会话预填草稿，手动保存早于预填回执时仍只核对一次', async ({ page }) => {
    const gate = Promise.withResolvers<void>()
    const { calls, receipts } = await open(page, {
      start: async () => draft,
      respond: async (receipt) => {
        if (receipt.type === 'drafted') {
          await gate.promise
          return { type: 'awaitSave', code }
        }
        return { type: 'done', result: 'verified', code }
      },
    })
    const dialog = page.getByRole('dialog', { name: '新建数据字典' })
    await expect(dialog.getByLabel('字典编码')).toHaveValue(code)
    await expect(dialog.getByLabel('字典名称')).toHaveValue(name)
    await expect.poll(() => receipts).toEqual([{ type: 'drafted' }])
    expect(calls.some((path) => path.endsWith('/dicts/create'))).toBe(false)
    await dialog.getByLabel('字典名称').fill('我的订单状态')
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(dialog).toBeHidden()
    expect(receipts).toEqual([{ type: 'drafted' }])
    gate.resolve()
    await expect(page.getByText('已核实字典 order_status 保存成功。')).toBeVisible()
    expect(receipts).toEqual([{ type: 'drafted' }, { type: 'saved', id }])
    expect(calls.filter((path) => path.endsWith('/dicts/create'))).toHaveLength(1)
    expect(calls.some((path) => /chat|[Cc]onversation/.test(path))).toBe(false)
  })

  test('补充编码后只读用户能打开不在列表首屏的字典', async ({ page }) => {
    const { calls, receipts } = await open(page, {
      readOnly: true,
      intent: '帮我查一下状态字典',
      start: async () => ({ type: 'clarify' }),
      respond: async (receipt) =>
        receipt.type === 'clarified'
          ? { type: 'open', id, code }
          : { type: 'done', result: 'opened', code },
    })
    await page.getByRole('textbox', { name: '字典编码', exact: true }).fill(code)
    await page.getByRole('textbox', { name: '字典名称', exact: true }).fill(name)
    await page.getByRole('button', { name: '开始查找' }).click()
    await expect(page.getByRole('dialog', { name: '字典项 · 订单状态' })).toBeVisible()
    await expect
      .poll(() => receipts)
      .toEqual([
        { type: 'clarified', code, name },
        { type: 'opened', id },
      ])
    expect(calls.some((path) => path.endsWith('/dicts/create'))).toBe(false)
  })

  test('人工先打开表单时保留未保存输入并回报阻塞', async ({ page }) => {
    const gate = Promise.withResolvers<void>()
    const { receipts } = await open(page, {
      start: async () => {
        await gate.promise
        return draft
      },
      respond: async () => ({ type: 'done', result: 'blocked', code }),
    })
    await page.getByRole('button', { name: '新建字典' }).click()
    const input = page.getByRole('dialog', { name: '新建数据字典' }).getByLabel('字典名称')
    await input.fill('我的草稿')
    gate.resolve()
    await expect.poll(() => receipts).toEqual([{ type: 'blocked' }])
    await expect(input).toHaveValue('我的草稿')
  })

  test('放弃预填不会写入，后续手动新增不关联旧任务', async ({ page }) => {
    const { calls, receipts } = await open(page, {
      start: async () => draft,
      respond: async (receipt) =>
        receipt.type === 'drafted'
          ? { type: 'awaitSave', code }
          : { type: 'done', result: 'cancelled' },
    })
    const dialog = page.getByRole('dialog', { name: '新建数据字典' })
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect.poll(() => receipts).toEqual([{ type: 'drafted' }, { type: 'cancelled' }])
    expect(calls.some((path) => path.endsWith('/dicts/create'))).toBe(false)
    await page.getByRole('button', { name: '新建字典' }).click()
    await expect(dialog.getByLabel('字典编码')).toHaveValue('')
    await dialog.getByLabel('字典编码').fill('custom_status')
    await dialog.getByLabel('字典名称').fill('自定义状态')
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(dialog).toBeHidden()
    expect(receipts).toHaveLength(2)
  })

  test('保存失败后仍可修正，改成其他编码不会宣称原目标完成', async ({ page }) => {
    const { receipts } = await open(page, {
      start: async () => draft,
      respond: async (receipt) =>
        receipt.type === 'drafted'
          ? { type: 'awaitSave', code }
          : { type: 'done', result: 'unverified', code },
    })
    const dialog = page.getByRole('dialog', { name: '新建数据字典' })
    const save = dialog.getByRole('button', { name: '保存', exact: true })
    await dialog.getByLabel('字典编码').fill('bad_code')
    await save.click()
    await expect(dialog.getByText('编码已被占用或格式不合法')).toBeVisible()
    expect(receipts).toEqual([{ type: 'drafted' }])
    await dialog.getByLabel('字典编码').fill('new_status')
    await save.click()
    await expect(page.getByText('未能核实原编码对应的记录，请重新查找。')).toBeVisible()
    expect(receipts).toEqual([{ type: 'drafted' }, { type: 'saved', id }])
  })

  test('只读账号拒绝预填指令', async ({ page }) => {
    const { receipts } = await open(page, {
      readOnly: true,
      start: async () => draft,
      respond: async () => ({ type: 'done', result: 'blocked' }),
    })
    await expect.poll(() => receipts).toEqual([{ type: 'blocked' }])
    await expect(page.getByRole('dialog', { name: '新建数据字典' })).toHaveCount(0)
  })

  test('已有等待回执的任务在读取详情期间停止，只回传一次取消', async ({ page }) => {
    const gate = Promise.withResolvers<void>()
    const { calls, receipts } = await open(page, {
      holdDetails: gate.promise,
      start: async () => ({ type: 'open', id, code }),
      respond: async () => ({ type: 'done', result: 'cancelled' }),
    })
    await expect.poll(() => calls.some((path) => path.endsWith('/dicts/getById'))).toBe(true)
    await page.getByRole('button', { name: '停止核对' }).click()
    gate.resolve()
    await expect.poll(() => receipts).toEqual([{ type: 'cancelled' }])
    await expect(page.getByRole('dialog', { name: '字典项 · 订单状态' })).toHaveCount(0)
  })

  for (const operation of ['手动停止', '切换标签'] as const) {
    test(`${operation}后中止在途请求，忽略迟到的动作`, async ({ page }) => {
      const gate = Promise.withResolvers<void>()
      const { calls, receipts } = await open(page, {
        start: async () => {
          await gate.promise
          return draft
        },
        respond: async () => ({ type: 'done', result: 'blocked' }),
      })
      await expect.poll(() => calls.some((path) => path.endsWith('/ai/startRun'))).toBe(true)
      const aborted = page.waitForEvent('requestfailed', (request) =>
        request.url().endsWith('/ai/startRun'),
      )
      if (operation === '手动停止') {
        await page.getByRole('button', { name: '停止核对' }).click()
      } else {
        await page.keyboard.press('Control+k')
        await page.getByRole('option', { name: '系统参数', exact: true }).click()
        await expect(page).toHaveURL(/\/system\/params$/)
      }
      gate.resolve()
      await aborted
      expect(receipts).toEqual([])
      await expect(page.getByRole('dialog', { name: '新建数据字典' })).toHaveCount(0)
    })
  }

  for (const invalid of ['expired', 'other-tab'] as const) {
    test(`拒绝失效或非本标签页的指令（${invalid}）`, async ({ page }) => {
      const { calls, receipts } = await open(page, {
        invalid,
        start: async () => draft,
        respond: async () => ({ type: 'done', result: 'blocked' }),
      })
      await expect(page.getByText('本次核对已失效，请重新查找。')).toBeVisible()
      await expect(page.getByRole('dialog', { name: '新建数据字典' })).toHaveCount(0)
      expect(receipts).toEqual([])
      expect(calls.some((path) => path.endsWith('/dicts/create'))).toBe(false)
    })
  }
})
