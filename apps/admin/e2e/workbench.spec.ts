import { expect, test, type Route } from '@playwright/test'

import {
  applyWorkbenchEdits,
  createWorkbenchPreset,
  workbenchEntries,
  type SaveWorkbenchInput,
  type WorkbenchCard,
  type WorkbenchView,
} from '@verluma/contract'

import { installMockApi } from './fixtures/mock-api'

test.skip(Boolean(process.env.E2E_BASE_URL), '仅使用可控工作台和统计响应验证请求及冲突')

const caps = { audit: false, ops: false }
const preset: WorkbenchView = {
  versionId: null,
  sourceVersionId: null,
  createdAt: null,
  title: '系统预设',
  revision: 0,
  presetRevision: 'v1-0-0',
  readOnly: false,
  definition: createWorkbenchPreset(caps),
}
const boardId = '0195b4e2-0000-7000-8000-000000000401'
const dashboard = '**/api/rpc/admin/dashboard/'
const respond = (route: Route, json: unknown) => route.fulfill({ json: { json } })
const metric: WorkbenchCard = {
  type: 'Metric',
  props: { key: 'operations', scope: 'personal', range: '7d', width: 'quarter' },
}

test('四张固定 7 天指标冷启动仅一次统计，删除全部趋势后无共享周期控件', async ({ page }) => {
  await installMockApi(page)
  const cards = Array.from({ length: 4 }, (_, n) => ({ id: 'metric' + n, card: metric }))
  const definition = applyWorkbenchEdits(preset.definition, [{ op: 'rebuild', cards }], caps)
  await page.route(dashboard + 'workbench', (route) => respond(route, { ...preset, definition }))
  const stats: string[] = []
  page.on('request', (req) => {
    if (/\/(dashboard\/(overview|auditStats)|ops\/dashboardStats)$/.test(req.url())) {
      stats.push(
        new URL(req.url()).pathname.split('/').at(-1) + ':' + req.postDataJSON().json.range,
      )
    }
  })
  await page.goto('/')
  await expect(page.getByText('管理操作', { exact: true })).toHaveCount(4)
  await expect(page.getByRole('group', { name: '统计周期' })).toHaveCount(0)
  expect(stats).toEqual(['overview:7d'])
})

test('审计失败、重试和迟到的 7 天请求不污染独立的个人指标与 90 天趋势', async ({ page }) => {
  await installMockApi(page)
  const trend: WorkbenchCard = {
    type: 'Trend',
    props: { scope: 'audit', range: 'shared', width: 'full' },
  }
  const definition = applyWorkbenchEdits(
    preset.definition,
    [
      {
        op: 'rebuild',
        cards: [
          { id: 'personal', card: metric },
          { id: 'audit', card: trend },
          { id: 'copy', card: trend },
        ],
      },
    ],
    { audit: true, ops: false },
  )
  await page.route(dashboard + 'workbench', (route) => respond(route, { ...preset, definition }))
  const calls: string[] = []
  let fail = true
  const slow = Promise.withResolvers<void>()
  await page.route(dashboard + 'auditStats', async (route) => {
    const range = route.request().postDataJSON().json.range
    calls.push(range)
    if (fail) {
      await route.fulfill({
        status: 500,
        json: {
          json: { code: 'INTERNAL_SERVER_ERROR', message: '模拟统计不可用', defined: false },
        },
      })
      return
    }
    if (range === '7d') {
      await slow.promise
    }
    const value = Number.parseInt(range)
    await respond(route, {
      range,
      trend: {
        totalOperations: value,
        totalLogins: 3,
        delta: 0,
        granularity: 'day',
        points: [
          { label: '1', operations: value, logins: 1 },
          { label: '2', operations: 1, logins: 2 },
        ],
      },
    })
  })
  await page.setViewportSize({ width: 320, height: 720 })
  await page.goto('/')
  await expect(page.getByText('管理操作', { exact: true })).toBeVisible()
  await expect(page.getByText(/审计范围加载失败/)).toHaveCount(2)
  await expect(page.getByText('个人操作趋势')).toHaveCount(0)
  fail = false
  await page.getByRole('button', { name: '重新加载' }).first().click()
  await expect(page.getByText('数据范围内操作趋势')).toHaveCount(2)
  await expect(page.getByRole('group', { name: '统计周期' })).toHaveCount(1)
  await page.getByRole('button', { name: '近 7 天' }).click()
  await expect.poll(() => calls.includes('7d')).toBe(true)
  await page.getByRole('button', { name: '近 13 周' }).click()
  await expect(page.getByText('90', { exact: true })).toHaveCount(2)
  slow.resolve()
  const gradients = page.locator('linearGradient[id^="dashboard-"]')
  await expect(gradients).toHaveCount(4)
  expect(new Set(await gradients.evaluateAll((nodes) => nodes.map((node) => node.id))).size).toBe(4)
  await expect(page.getByText('90', { exact: true })).toHaveCount(2)
  await expect(page.getByText('管理操作', { exact: true })).toHaveCount(1)
  expect(
    await page
      .locator('main')
      .last()
      .evaluate((e) => e.scrollWidth - e.clientWidth),
  ).toBe(0)
})

test('取消草稿、冲突后另存、刷新、预览与切回预设互不覆盖', async ({ page }) => {
  await installMockApi(page, 'member')
  let current = preset
  let saved: WorkbenchView | undefined
  const inputs: SaveWorkbenchInput[] = []
  await page.route(dashboard + 'workbench', (route) => respond(route, current))
  await page.route(dashboard + 'saveWorkbench', async (route) => {
    const input: SaveWorkbenchInput = route.request().postDataJSON().json
    inputs.push(input)
    if (input.mode === 'select') {
      current = { ...preset, revision: 1 }
      await route.fulfill({
        status: 409,
        json: { json: { defined: false, code: 'CONFLICT', message: '工作台已变化' } },
      })
      return
    }
    const definition = applyWorkbenchEdits(preset.definition, input.edits, caps)
    saved = {
      ...current,
      versionId: boardId,
      title: '测试版本',
      createdAt: '2026-12-23T00:00:00Z',
      definition,
    }
    await respond(route, {
      requestId: input.requestId,
      versionId: boardId,
      title: saved.title,
      sourceVersionId: null,
      revision: current.revision,
      selected: false,
    })
  })
  await page.route(dashboard + 'selectWorkbench', (route) => {
    const { versionId, revision } = route.request().postDataJSON().json
    expect(revision).toBe(current.revision)
    current = { ...(versionId === boardId ? saved! : preset), revision: revision + 1 }
    return respond(route, current)
  })
  await page.route(dashboard + 'workbenchHistory', (route) =>
    respond(route, {
      items: [
        {
          versionId: boardId,
          title: saved!.title,
          sourceVersionId: null,
          createdAt: saved!.createdAt,
        },
      ],
      total: 1,
    }),
  )
  await page.route(dashboard + 'workbenchPreview', (route) => respond(route, preset))
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  const remove = async () => {
    await click('编辑布局')
    await expect(page.getByRole('button', { name: '保存为新版本' })).toBeDisabled()
    await click('第 4 张卡片操作')
    await page.getByRole('menuitem', { name: '移除卡片' }).click()
    await expect(page.getByText('登录终端分布')).toHaveCount(0)
  }
  await page.goto('/')
  await remove()
  await click('取消')
  await expect(page.getByText('登录终端分布')).toBeVisible()
  expect(inputs).toEqual([])
  await remove()
  await click('第 3 张卡片操作')
  await page.getByRole('menuitem', { name: '卡片宽度' }).hover()
  await page.getByRole('menuitem', { name: '整行' }).click()
  await click('第 3 张卡片操作')
  await page.getByRole('menuitem', { name: '向前移动' }).click()
  await click('保存为新版本')
  await click('查看最新版本')
  await expect(page.getByText('登录终端分布')).toBeVisible()
  await click('返回草稿')
  await expect(page.getByText('登录终端分布')).toHaveCount(0)
  await click('仅另存到历史')
  await expect(page.getByText('登录终端分布')).toBeVisible()
  await click('使用此版本')
  await expect(page.getByRole('heading', { name: '测试版本' })).toBeVisible()
  expect(inputs[1]).toMatchObject({
    sourceVersionId: null,
    mode: 'history',
    edits: inputs[0]!.edits,
  })
  expect(inputs[1]!.requestId).not.toBe(inputs[0]!.requestId)
  expect(workbenchEntries(current.definition)[1]).toMatchObject({
    card: { type: 'Trend', props: { width: 'full' } },
  })
  await page.reload()
  await expect(page.getByRole('heading', { name: '测试版本' })).toBeVisible()
  const preview = async () => {
    await click('工作台历史')
    await click('预览')
    await expect(page.getByText('登录终端分布')).toBeVisible()
  }
  await preview()
  await click('退出预览')
  await expect(page.getByText('登录终端分布')).toHaveCount(0)
  expect(current.versionId).toBe(boardId)
  await preview()
  await click('使用此版本')
  await expect(page.getByRole('button', { name: '编辑布局' })).toBeVisible()
  expect(current.versionId).toBeNull()
  expect(inputs).toHaveLength(2)
})

test('读取失败时回退只读预设，重试恢复所选版本且不写入', async ({ page }) => {
  await installMockApi(page, 'member')
  let fail = true
  let writes = 0
  const definition = applyWorkbenchEdits(preset.definition, [{ op: 'remove', id: 'card6' }], caps)
  await page.route(dashboard + 'workbench', (route) =>
    fail
      ? route.fulfill({
          status: 500,
          json: {
            json: { code: 'INTERNAL_SERVER_ERROR', defined: false, message: '模拟工作台不可用' },
          },
        })
      : respond(route, {
          ...preset,
          versionId: boardId,
          title: '已选版本',
          definition,
          readOnly: true,
        }),
  )
  page.on('request', (req) => {
    if (/\/(selectWorkbench|saveWorkbench)$/.test(req.url())) {
      writes += 1
    }
  })
  await page.goto('/')
  await expect(page.getByText(/未能读取工作台/)).toBeVisible()
  await expect(page.getByText('登录终端分布')).toBeVisible()
  await expect(page.getByRole('button', { name: '编辑布局' })).toHaveCount(0)
  fail = false
  await page.getByRole('button', { name: '重新加载' }).click()
  await expect(page.getByRole('heading', { name: '已选版本' })).toBeVisible()
  await expect(page.getByText('登录终端分布')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '编辑布局' })).toHaveCount(0)
  expect(writes).toBe(0)
})

test('从组件目录搜索个人卡片，加入草稿后可以撤销', async ({ page }) => {
  await installMockApi(page)
  await page.goto('/dashboard')
  await page.getByRole('button', { name: '添加组件', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox').fill('登录终端')
  await expect(dialog.getByText('管理操作')).toHaveCount(0)
  await dialog.getByRole('button', { name: '添加「个人 · 登录终端分布」' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('button', { name: '保存为新版本' })).toBeEnabled()
  await page.getByRole('button', { name: '撤销', exact: true }).click()
  await expect(page.getByRole('button', { name: '保存为新版本' })).toBeDisabled()
})
