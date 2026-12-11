import { expect, test } from '@playwright/test'

import type { ApprovalDefinition, ApprovalGraph, ApprovalVersion } from '@verluma/contract'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

const id = '0195b4e2-0000-7000-8000-000000000990'
const versionId = '0195b4e2-0000-7000-8000-000000000991'
const roleId = '0195b4e2-0000-7000-8000-000000000992'
const date = '2026-11-25T00:00:00Z'

test('自动保存节点与草稿，发布后模拟历史版本', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用审批设计接口模拟')
  await page.addInitScript(() => localStorage.setItem('layout_tab_cache_enabled', 'true'))
  await installMockApi(page)
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({
      json: {
        json: { ...ADMIN_PROFILE, permissions: [...ADMIN_PROFILE.permissions, 'approval:design'] },
      },
    }),
  )
  const initialGraph: ApprovalGraph = {
    version: 3,
    steps: [
      { id: 'start', title: '开始', config: { kind: 'start' }, position: { x: 0, y: 0 } },
      {
        id: 'review',
        title: '签审',
        config: {
          kind: 'approval',
          role: '',
          assignment: { kind: 'organizationLeader' },
          quorum: 1,
        },
        position: { x: 250, y: 0 },
      },
      {
        id: 'approve',
        title: '同意',
        config: { kind: 'end', result: 'approved' },
        position: { x: 500, y: 0 },
      },
      {
        id: 'reject',
        title: '退回',
        config: { kind: 'end', result: 'rejected' },
        position: { x: 500, y: 200 },
      },
    ],
    transitions: [
      { source: 'start', target: 'review', outcome: 'next' },
      { source: 'review', target: 'approve', outcome: 'approve' },
      { source: 'review', target: 'reject', outcome: 'reject' },
    ],
  }
  let definition: ApprovalDefinition = {
    id,
    name: '公告签审',
    key: 'notice-review',
    businessType: 'notice.publish',
    graph: initialGraph,
    revision: 1,
    publishedVersion: null,
    isActive: false,
    createdAt: date,
    updatedAt: date,
  }
  let version: ApprovalVersion | null = null
  let versionsRequests = 0
  let failNextSave = false
  let conflictNextSave = false
  let holdNextSave: Promise<void> | undefined
  const directoryRequests: string[] = []
  await page.route('**/api/rpc/admin/approvals/**', async (route) => {
    const path = new URL(route.request().url()).pathname.split('/').at(-1)
    const { json: input } = route.request().postDataJSON() as { json: Record<string, unknown> }
    let response: unknown
    switch (path) {
      case 'counts':
        response = { pending: 0, unread: 0 }
        break
      case 'listDefinitions':
        response = {
          items: [definition],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }
        break
      case 'getDefinition':
        response = definition
        break
      case 'catalog':
        response = {
          organizationLeader: true,
          adapters: [
            { businessType: 'notice.publish', fields: [] },
            { businessType: 'export.users.full', fields: ['rowCount'] },
          ],
        }
        break
      case 'saveDraft':
        if (conflictNextSave) {
          conflictNextSave = false
          definition = {
            ...definition,
            revision: definition.revision + 1,
            name: '他人已保存的版本',
          }
          await route.fulfill({
            status: 409,
            json: { json: { defined: true, status: 409, code: 'CONFLICT', message: '草稿已更新' } },
          })
          return
        }
        expect(input.expectedRevision).toBe(definition.revision)
        if (failNextSave) {
          failNextSave = false
          await route.fulfill({
            status: 500,
            json: {
              json: { defined: false, code: 'INTERNAL_SERVER_ERROR', message: '测试保存失败' },
            },
          })
          return
        }
        if (holdNextSave) {
          const pending = holdNextSave
          holdNextSave = undefined
          await pending
        }
        definition = {
          ...definition,
          name: String(input.name),
          graph: input.graph as ApprovalGraph,
          revision: definition.revision + 1,
        }
        response = definition
        break
      case 'publish':
        expect(input).toEqual({ id, expectedRevision: definition.revision })
        definition = { ...definition, publishedVersion: 1, revision: definition.revision + 1 }
        version = {
          id: versionId,
          definitionId: id,
          version: 1,
          graph: definition.graph,
          createdAt: date,
        }
        response = version
        break
      case 'setActive':
        expect(input).toEqual({
          id,
          expectedRevision: definition.revision,
          active: !definition.isActive,
        })
        definition = {
          ...definition,
          isActive: input.active === true,
          revision: definition.revision + 1,
        }
        response = definition
        break
      case 'listVersions':
        versionsRequests += 1
        response = { items: version ? [version] : [], hasMore: false, nextCursor: null }
        break
      case 'simulate':
        expect(input).toMatchObject({
          businessType: 'notice.publish',
          fields: {},
          decisions: { review: 'approve' },
        })
        expect(input.graph).toEqual(version?.graph)
        response = { result: 'approved', path: ['start', 'review', 'approve'] }
        break
    }
    await route.fulfill({ json: { json: response } })
  })

  await page.route('**/api/rpc/admin/roles/list', async (route) => {
    const { json: input } = route.request().postDataJSON() as { json: { keyword?: string } }
    directoryRequests.push(input.keyword ?? '')
    await route.fulfill({
      json: {
        json: {
          items: input.keyword === '公告' ? [{ id: roleId, name: '公告管理员' }] : [],
          pagination: { page: 1, pageSize: 20, total: input.keyword ? 1 : 0, totalPages: 1 },
        },
      },
    })
  })

  await page.goto('/approval-flow')
  await page.getByRole('button', { name: '新建流程' }).click()
  const create = page.getByRole('dialog', { name: '新建流程' })
  const businessTypes = create.getByRole('combobox', { name: '业务类型' })
  await expect(businessTypes.locator('option')).toHaveText([
    '选择业务类型',
    '公告发布',
    '全量用户导出',
  ])
  await page.keyboard.press('Escape')
  await expect(page.getByRole('columnheader', { name: '操作' })).toBeVisible()
  await page
    .getByRole('row', { name: /公告签审/ })
    .getByRole('button', { name: '编辑' })
    .click()
  await expect(page).toHaveURL(new RegExp(`/approval-flow/${id}/edit$`))
  const editorTab = page.locator(`[data-tab-key="/approval-flow/${id}/edit"]`)
  await expect(editorTab).toHaveAttribute('aria-selected', 'true')
  await expect(editorTab).toContainText('编辑流程')
  await expect(
    page.locator(`[data-sidebar="menu-button"][href="/approval-flow/${id}/edit"]`),
  ).toHaveCount(0)
  const nameInput = page.getByRole('textbox', { name: '流程名称', exact: true })
  const header = page.locator('header').filter({ has: nameInput })
  const save = header.getByRole('button', { name: '保存草稿' })
  const viewport = page.viewportSize()!
  await expect(header.getByRole('button', { name: '返回流程定义' })).toHaveCount(0)
  await expect(header.getByRole('heading')).toHaveCount(0)
  const positions = async () => ({
    name: (await nameInput.boundingBox())!,
    save: (await save.boundingBox())!,
    header: (await header.boundingBox())!,
  })
  const desktop = await positions()
  expect(desktop.name.x - desktop.header.x).toBeLessThanOrEqual(24)
  expect(desktop.save.y).toBeCloseTo(desktop.name.y, 0)
  await page.setViewportSize({ width: 360, height: viewport.height })
  const mobile = await positions()
  expect(mobile.name.x - mobile.header.x).toBeLessThanOrEqual(24)
  expect(mobile.save.y).toBeGreaterThanOrEqual(mobile.name.y + mobile.name.height)
  expect(mobile.save.x + mobile.save.width).toBeLessThan(mobile.header.x + mobile.header.width)
  await page.setViewportSize(viewport)
  await page.getByLabel('选中节点').selectOption('review')
  await expect(page.getByRole('radio', { name: '申请人所在组织负责人' })).toBeChecked()
  expect(directoryRequests).toEqual([])
  await page.getByRole('radio', { name: '按角色' }).check()
  await page.getByRole('button', { name: '选择角色' }).click()
  await page.getByRole('textbox', { name: '搜索审批角色' }).fill('公告')
  await page.getByRole('button', { name: '公告管理员' }).click()
  const timeout = page.getByLabel('审批时限（分钟）')
  await expect(page.getByRole('button', { name: '保存节点' })).toHaveCount(0)
  await timeout.fill('0')
  await timeout.press('Tab')
  await expect(page.getByText('数值无效，已保留上次的值。')).toBeVisible()
  await timeout.fill('90')
  await page.getByLabel('选中节点').focus()
  await page.getByLabel('选中节点').selectOption('start')
  await page.getByLabel('选中节点').selectOption('review')
  await expect(timeout).toHaveValue('90')
  await expect
    .poll(() => definition.graph.steps.find(({ id }) => id === 'review')?.config)
    .toMatchObject({
      role: roleId,
      assignment: { kind: 'role' },
      timeoutMinutes: 90,
    })
  await expect(header.getByText(new RegExp(`草稿修订 ${definition.revision}`))).toBeVisible()

  failNextSave = true
  await page.getByLabel('流程名称', { exact: true }).fill('公告复核')
  await expect(page.getByRole('button', { name: '发布草稿' })).toBeDisabled()
  await expect(header.getByText(/草稿保存失败/)).toBeVisible()
  await expect(page.getByLabel('流程名称', { exact: true })).toHaveValue('公告复核')
  await page.getByRole('button', { name: '重试保存' }).click()
  await expect(header.getByText(/草稿已保存/)).toBeVisible()
  expect(definition.name).toBe('公告复核')

  const pendingSave = Promise.withResolvers<void>()
  holdNextSave = pendingSave.promise
  const workflowName = page.getByLabel('流程名称', { exact: true })
  await workflowName.fill('第一笔保存')
  try {
    await expect(header.getByText(/正在保存草稿/)).toBeVisible()
    await workflowName.fill('第二笔保存')
  } finally {
    pendingSave.resolve()
  }
  await expect.poll(() => definition.name).toBe('第二笔保存')
  await expect(header.getByText(/草稿已保存/)).toBeVisible()
  await page.getByRole('button', { name: '发布草稿' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '发布草稿' }).click()
  await expect(page.getByText(/版本 1 · 未启用/)).toBeVisible()
  await page.getByRole('button', { name: '启用流程' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '启用流程' }).click()
  await expect(page.getByText(/版本 1 · 已启用/)).toBeVisible()
  await page.getByRole('button', { name: '停用流程' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '停用流程' }).click()
  await expect(page.getByText(/版本 1 · 未启用/)).toBeVisible()
  expect(versionsRequests).toBe(0)
  await page.getByRole('button', { name: '服务端模拟' }).click()
  const dialog = page.getByRole('dialog', { name: '服务端模拟' })
  await expect(dialog.getByText(/模拟版本 · 当前草稿/)).toBeVisible()
  await dialog.getByRole('button', { name: '发布版本' }).click()
  await dialog.getByRole('button', { name: /^版本 1/ }).click()
  await dialog.getByLabel('签审的审批结果').selectOption('approve')
  await dialog.getByRole('button', { name: '开始模拟' }).click()
  await expect(dialog.getByText('模拟结果：审批通过')).toBeVisible()
  await expect(dialog.getByRole('listitem')).toHaveText(['开始', '签审', '同意'])
  expect(versionsRequests).toBe(1)
  await page.keyboard.press('Escape')

  conflictNextSave = true
  await workflowName.fill('本地编辑内容')
  await expect(header.getByText(/草稿已有更新版本/)).toBeVisible()
  await expect(workflowName).toHaveValue('本地编辑内容')
  await expect(header.getByRole('button', { name: '保存草稿' })).toBeDisabled()
  expect(definition.name).toBe('他人已保存的版本')
  const closeEditor = editorTab.getByRole('button', { name: '关闭编辑流程标签' })
  await closeEditor.click()
  const leave = page.getByRole('alertdialog', { name: '离开流程编辑' })
  await leave.getByRole('button', { name: '继续编辑' }).click()
  await expect(editorTab).toHaveAttribute('aria-selected', 'true')
  await expect(workflowName).toHaveValue('本地编辑内容')
  await closeEditor.click()
  await leave.getByRole('button', { name: '放弃修改' }).click()
  await expect(editorTab).toHaveCount(0)
  await expect(page).toHaveURL(/\/approval-flow$/)

  const publishedRow = page.getByRole('row', { name: /他人已保存的版本/ })
  await publishedRow.getByRole('button', { name: '启用流程' }).click()
  const activate = page.getByRole('alertdialog', { name: '启用流程' })
  await activate.getByRole('button', { name: '启用流程' }).click()
  await expect(publishedRow.getByText('已启用')).toBeVisible()
  await expect(publishedRow.getByRole('button', { name: '停用流程' })).toBeVisible()

  await page.goto(`/approval-flow?id=${id}`)
  await expect(page).toHaveURL(new RegExp(`/approval-flow/${id}/edit$`))
  await expect(workflowName).toHaveValue('他人已保存的版本')
  await page.locator('[data-tab-key="/approval-flow"]').click()
  await expect(page).toHaveURL(/\/approval-flow$/)
  await expect(editorTab).toHaveAttribute('aria-selected', 'false')
  await page.reload()
  await expect(editorTab).toHaveAttribute('aria-selected', 'false')
  await editorTab.click()
  await expect(workflowName).toHaveValue('他人已保存的版本')
})

test('窄屏流程定义使用共享表格与分页', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用审批流程定义接口模拟')
  await page.setViewportSize({ width: 360, height: 760 })
  await installMockApi(page)
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({
      json: {
        json: { ...ADMIN_PROFILE, permissions: [...ADMIN_PROFILE.permissions, 'approval:design'] },
      },
    }),
  )
  await page.route('**/api/rpc/admin/approvals/counts', (route) =>
    route.fulfill({ json: { json: { pending: 0, unread: 0 } } }),
  )
  const requestedPages: number[] = []
  let removedDraft = false
  await page.route('**/api/rpc/admin/approvals/deleteDraft', async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      json: { id: '0195b4e2-0000-7000-8000-000000000021', expectedRevision: 1 },
    })
    removedDraft = true
    await route.fulfill({
      json: { json: { id: '0195b4e2-0000-7000-8000-000000000021', deleted: true } },
    })
  })
  await page.route('**/api/rpc/admin/approvals/listDefinitions', (route) => {
    const {
      json: { page: pageNumber, pageSize },
    } = route.request().postDataJSON() as { json: { page: number; pageSize: number } }
    expect(pageSize).toBe(20)
    requestedPages.push(pageNumber)
    const numbers =
      pageNumber === 2
        ? removedDraft
          ? [22]
          : [21, 22]
        : Array.from({ length: 20 }, (_, index) => index + 1)
    return route.fulfill({
      json: {
        json: {
          items: numbers.map((number) => ({
            id: `0195b4e2-0000-7000-8000-${String(number).padStart(12, '0')}`,
            key: `notice-review-${number}`,
            name: `公告签审 ${number}`,
            businessType: 'notice.publish',
            revision: 1,
            publishedVersion: number === 22 ? 1 : null,
            isActive: false,
            createdAt: date,
            updatedAt: date,
          })),
          pagination: { page: pageNumber, pageSize, total: removedDraft ? 21 : 22, totalPages: 2 },
        },
      },
    })
  })
  const definition = (number: number) =>
    page.getByRole('table').getByRole('link', { name: `公告签审 ${number}`, exact: true })
  await page.goto('/approval-flow')
  await expect(definition(1)).toBeVisible()
  expect(requestedPages).toEqual([1])
  await page.getByRole('button', { name: '下一页' }).click()
  await expect(definition(21)).toBeAttached()
  await expect(definition(1)).not.toBeAttached()
  expect(requestedPages).toEqual([1, 2])
  const draft = page.getByRole('row', { name: /公告签审 21/ })
  const published = page.getByRole('row', { name: /公告签审 22/ })
  await expect(published.getByRole('button', { name: '删除草稿' })).toHaveCount(0)
  await draft.getByRole('button', { name: '删除草稿' }).click()
  const confirm = page.getByRole('alertdialog', { name: '确认删除草稿' })
  await confirm.getByRole('button', { name: '取消' }).click()
  await expect(draft).toBeAttached()
  expect(removedDraft).toBe(false)
  await draft.getByRole('button', { name: '删除草稿' }).click()
  await confirm.getByRole('button', { name: '删除草稿' }).click()
  await expect(draft).not.toBeAttached()
  await expect(published).toBeAttached()
  expect(removedDraft).toBe(true)

  const toolbar = page.locator('[data-slot="responsive-list-toolbar"]')
  await toolbar.getByRole('button', { name: '更多操作' }).press('Enter')
  await page.getByRole('menuitem', { name: '采购审批示例' }).press('Enter')
  await expect(page).toHaveURL(/\/approval-flow\/example$/)
  await page.getByRole('button', { name: '返回流程定义' }).click()
  await expect(page).toHaveURL(/\/approval-flow$/)
  await expect(definition(22)).toBeAttached()
})
