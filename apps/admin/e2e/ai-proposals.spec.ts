import { expect, test } from '@playwright/test'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

const id = '0195b4e2-0000-7000-8000-000000000921'
const reviewer = '0195b4e2-0000-7000-8000-000000000923'
const link = '/system/dicts#proposal=' + id
const card = {
  id,
  source: 'external',
  client: 'host',
  version: 1,
  digest: 'a'.repeat(64),
  state: 'pending',
  actorId: ADMIN_PROFILE.user.id,
  reviewerId: null,
  decidedBy: null,
  decidedAt: null,
  expiresAt: '2099-12-18T01:00:00Z',
  diff: {
    kind: 'item',
    label: '待处理',
    value: 'pending',
    parent: {
      id: reviewer,
      code: 'order_status',
      name: '订单状态',
      isPublic: true,
      updatedAt: '2026-12-18T00:00:00Z',
    },
  },
  result: null,
  jobStatus: null,
}

test.describe('管理台受控操作', () => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅使用模拟接口')
  for (const mode of ['off', 'enabled', 'drain']) {
    test('受控操作入口遵循构建常驻开关和复核能力 ' + mode, async ({ page }) => {
      await installMockApi(page)
      await page.route('**/api/rpc/admin/proposals/capabilities', (route) =>
        route.fulfill({ json: { json: { inbox: mode !== 'off' } } }),
      )
      await page.goto('/system/dicts')
      await expect(page.locator('[data-slot="admin-header"]')).toBeVisible()
      const visible = process.env.VITE_AGENT_WRITES === 'true' || mode !== 'off'
      await expect(page.getByRole('button', { name: '受控操作' })).toHaveCount(visible ? 1 : 0)
    })
  }
  test('外部交接只能打开，决定应答丢失后查询已提交状态，刷新不重发', async ({ page }) => {
    await installMockApi(page)
    let writes = 0
    await page.route('**/api/rpc/admin/proposals/get', async (route) => {
      expect(route.request().postDataJSON().json).toEqual({ id })
      await route.fulfill({
        json: {
          json: writes
            ? {
                ...card,
                state: 'confirmed',
                decidedBy: card.actorId,
                decidedAt: '2026-12-18T00:15:00Z',
                result: { kind: 'item', id: reviewer, value: 'pending' },
              }
            : card,
        },
      })
    })
    await page.route('**/api/rpc/admin/proposals/decide', async (route) => {
      expect(route.request().postDataJSON().json).toEqual({
        id,
        version: 1,
        digest: card.digest,
        decision: { action: 'confirm' },
      })
      writes++
      await route.abort('connectionreset')
    })
    await page.goto(link)
    const dialog = page.getByRole('dialog', { name: '受控操作' })
    await expect(dialog).toContainText('订单状态')
    await expect(dialog).toContainText('公开可读')
    await expect(dialog).toContainText('pending')
    await expect(dialog).toContainText('发起人 我')
    await expect(dialog).toContainText('2099-12-18 09:00:00')
    await expect(dialog.getByText(id, { exact: false })).toBeHidden()
    await dialog.getByText('核对完整编号').click()
    await expect(dialog.getByText(id, { exact: false })).toBeVisible()
    expect(writes).toBe(0)
    await dialog.getByRole('button', { name: '确认执行' }).click()
    await expect(dialog).toContainText('已新增')
    await page.reload()
    await expect(dialog).toContainText('本人已确认')
    await expect(dialog.getByRole('button', { name: '确认执行' })).toHaveCount(0)
    expect(writes).toBe(1)
  })
  test('同一轮连点确认只提交一次，其他客户端取消胜出时显示实际回执', async ({ page }) => {
    await installMockApi(page)
    const gate = Promise.withResolvers<void>()
    const calls: unknown[] = []
    let cancelled = false
    const get = () =>
      cancelled
        ? {
            ...card,
            state: 'cancelled',
            version: 2,
            decidedBy: card.actorId,
            decidedAt: '2026-12-18T00:15:00Z',
          }
        : card
    await page.route('**/api/rpc/admin/proposals/get', (route) =>
      route.fulfill({ json: { json: get() } }),
    )
    await page.route('**/api/rpc/admin/proposals/decide', async (route) => {
      calls.push(route.request().postDataJSON().json.decision)
      await gate.promise
      cancelled = true
      await route.fulfill({ json: { json: get() } })
    })
    await page.goto(link)
    const dialog = page.getByRole('dialog', { name: '受控操作' })
    const confirm = dialog.getByRole('button', { name: '确认执行' })
    const cancel = dialog.getByRole('button', { name: '取消任务' })
    try {
      await expect(confirm).toBeEnabled()
      // 同步派发，覆盖 React 尚未提交禁用状态的窗口。
      await confirm.evaluate((button: HTMLButtonElement) => {
        button.click()
        button.click()
      })
      await expect(confirm).toBeDisabled()
      await expect(cancel).toBeDisabled()
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      await page.evaluate((id) => {
        window.dispatchEvent(new CustomEvent('verluma:proposal', { detail: { id } }))
      }, id)
      await expect(dialog).toContainText('订单状态')
      await expect(confirm).toBeDisabled()
      await expect(cancel).toBeDisabled()
    } finally {
      gate.resolve()
    }
    await expect(dialog).toContainText('已取消')
    await expect(dialog).not.toContainText('本人已确认')
    await expect(confirm).toHaveCount(0)
    await expect(cancel).toHaveCount(0)
    expect(calls).toEqual([{ action: 'confirm' }])
  })

  test('决定提交时提案已过期，按冲突后的查询结果收起操作', async ({ page }) => {
    await installMockApi(page)
    let writes = 0
    await page.route('**/api/rpc/admin/proposals/get', (route) =>
      route.fulfill({ json: { json: writes ? { ...card, state: 'expired' } : card } }),
    )
    await page.route('**/api/rpc/admin/proposals/decide', (route) => {
      writes++
      return route.fulfill({
        status: 409,
        json: { json: { defined: true, status: 409, code: 'CONFLICT', message: '提案已过期' } },
      })
    })
    await page.goto(link)
    const dialog = page.getByRole('dialog', { name: '受控操作' })
    await dialog.getByRole('button', { name: '确认执行' }).click()
    await expect(dialog).toContainText('已过期')
    await expect(dialog.getByRole('button', { name: /确认执行|拒绝|取消任务/ })).toHaveCount(0)
    await expect(dialog).not.toContainText('未取得决定回执')
    expect(writes).toBe(1)
  })

  test('本人不能选择自己审批，未提交审批不显示批准操作', async ({ page }) => {
    await installMockApi(page)
    const diff = {
      kind: 'disable',
      targets: ['A', 'B'].map((username, i) => ({
        id: i ? id : '0195b4e2-0000-7000-8000-000000000922',
        username,
        updatedAt: '2026-12-18T00:00:00Z',
        departmentId: null,
        authorityVersion: 'v1',
      })),
    }
    let submitted = false
    const get = () => ({
      ...card,
      source: 'embedded',
      diff,
      ...(submitted ? { version: 2, state: 'review', reviewerId: reviewer } : {}),
    })
    await page.route('**/api/rpc/admin/proposals/get', (route) =>
      route.fulfill({ json: { json: get() } }),
    )
    await page.route('**/api/rpc/admin/proposals/decide', (route) => {
      expect(route.request().postDataJSON().json.decision).toEqual({
        action: 'submit',
        reviewerId: reviewer,
      })
      submitted = true
      return route.fulfill({ json: { json: get() } })
    })
    await page.goto(link)
    const dialog = page.getByRole('dialog', { name: '受控操作' })
    await expect(dialog).toContainText('批量停用 2 个账号')
    const field = dialog.getByLabel('审批人用户 ID')
    await field.fill(card.actorId)
    const submit = dialog.getByRole('button', { name: '提交独立审批' })
    await expect(submit).toBeDisabled()
    await field.fill(id)
    await expect(submit).toBeDisabled()
    await field.fill(reviewer)
    await submit.click()
    await expect(dialog).toContainText('等待独立审批')
    await expect(dialog.getByRole('button', { name: '批准并停用' })).toHaveCount(0)
  })

  test('审批人从待办打开完整名单，拒绝后不能再批准', async ({ page }) => {
    await installMockApi(page)
    await page.route('**/api/rpc/admin/proposals/capabilities', (route) =>
      route.fulfill({ json: { json: { inbox: true } } }),
    )
    const actor = reviewer
    const diff = {
      kind: 'disable',
      targets: ['测试甲', '测试乙'].map((username, i) => ({
        id: i ? id : '0195b4e2-0000-7000-8000-000000000922',
        username,
        departmentId: null,
        updatedAt: card.expiresAt,
        authorityVersion: 'v1',
      })),
    }
    let rejected = false
    const get = () => ({
      ...card,
      actorId: actor,
      source: 'embedded',
      diff,
      reviewerId: card.actorId,
      version: rejected ? 3 : 2,
      state: rejected ? 'rejected' : 'review',
      decidedBy: rejected ? card.actorId : null,
      decidedAt: rejected ? '2026-12-18T00:15:00Z' : null,
    })
    await page.route('**/api/rpc/admin/proposals/list', (route) =>
      route.fulfill({
        json: { json: [{ id, assigned: true, closed: false, createdAt: card.expiresAt }] },
      }),
    )
    await page.route('**/api/rpc/admin/proposals/get', (route) =>
      route.fulfill({ json: { json: get() } }),
    )
    await page.route('**/api/rpc/admin/proposals/decide', (route) => {
      expect(route.request().postDataJSON().json).toEqual({
        id,
        version: 2,
        digest: card.digest,
        decision: { action: 'reject' },
      })
      rejected = true
      return route.fulfill({ json: { json: get() } })
    })
    await page.goto('/system/dicts')
    await page.getByRole('button', { name: '受控操作' }).click()
    const dialog = page.getByRole('dialog', { name: '受控操作' })
    await dialog.getByRole('button', { name: /指派给我/ }).click()
    await expect(dialog).toContainText('测试甲')
    await expect(dialog).toContainText('测试乙')
    const approve = dialog.getByRole('button', { name: '批准并停用' })
    await expect(approve).toBeEnabled()
    await dialog.getByRole('button', { name: '拒绝' }).click()
    await expect(dialog).toContainText('已拒绝')
    await expect(approve).toHaveCount(0)
  })

  test('已受理的导出可在刷新后核对，下载另行检查权限', async ({ page }) => {
    await installMockApi(page)
    let ready = false
    let downloads = 0
    const get = () => ({
      ...card,
      source: 'embedded',
      version: 2,
      state: 'confirmed',
      decidedBy: card.actorId,
      decidedAt: '2026-12-18T00:15:00Z',
      jobStatus: ready ? 'succeeded' : 'pending',
      result: { kind: 'export', id: reviewer },
      diff: {
        kind: 'export',
        status: 'active',
        keyword: 'order',
        rows: [
          {
            id,
            code: 'order_status',
            name: '订单状态',
            status: 'active',
            sortOrder: 1,
            createdAt: card.expiresAt,
          },
        ],
      },
    })
    await page.route('**/api/rpc/admin/proposals/get', (route) =>
      route.fulfill({ json: { json: get() } }),
    )
    await page.route('**/api/rpc/admin/exports/presignDownload', (route) => {
      downloads++
      expect(route.request().postDataJSON().json).toEqual({ id: reviewer })
      return route.fulfill({
        status: 403,
        json: { json: { code: 'FORBIDDEN', message: '无权下载' } },
      })
    })
    await page.goto(link)
    const dialog = page.getByRole('dialog', { name: '受控操作' })
    await expect(dialog).toContainText('已受理，等待生成')
    const download = dialog.getByRole('button', { name: '核权并下载' })
    await expect(download).toHaveCount(0)
    ready = true
    await page.reload()
    await expect(dialog).toContainText('文件已生成')
    expect(downloads).toBe(0)
    await download.click()
    await expect(page.getByText('无法下载，请检查权限或文件有效期')).toBeVisible()
    expect(downloads).toBe(1)
  })
})
