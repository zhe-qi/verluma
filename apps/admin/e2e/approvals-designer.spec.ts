import { expect, test, type Page } from '@playwright/test'

import type { ApprovalDefinition, ApprovalGraph, ApprovalVersion } from '@verluma/contract'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

const id = '0195b4e2-0000-7000-8000-000000000990'
const versionId = '0195b4e2-0000-7000-8000-000000000991'
const roleId = '0195b4e2-0000-7000-8000-000000000992'
const date = '2026-11-25T00:00:00Z'

const editPath = `/approval-flow/${id}/edit`

test.beforeEach(async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用审批设计接口模拟')
  await installMockApi(page)
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({
      json: {
        json: { ...ADMIN_PROFILE, permissions: [...ADMIN_PROFILE.permissions, 'approval:design'] },
      },
    }),
  )
})

async function installDesigner(page: Page, { published = false } = {}) {
  await page.addInitScript(() => localStorage.setItem('layout_tab_cache_enabled', 'true'))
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
    publishedVersion: published ? 1 : null,
    isActive: false,
    createdAt: date,
    updatedAt: date,
  }
  let version: ApprovalVersion | null = published
    ? { id: versionId, definitionId: id, version: 1, graph: initialGraph, createdAt: date }
    : null
  const mock = {
    get definition() {
      return definition
    },
    versionsRequests: 0,
    directoryRequests: [] as string[],
    saves: [] as string[],
    nextSave: undefined as 'fail' | 'conflict' | Promise<void> | undefined,
  }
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
      case 'saveDraft': {
        expect(input.expectedRevision).toBe(definition.revision)
        mock.saves.push(String(input.name))
        const next = mock.nextSave
        mock.nextSave = undefined
        if (next === 'conflict') {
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
        if (next === 'fail') {
          await route.fulfill({
            status: 500,
            json: {
              json: { defined: false, code: 'INTERNAL_SERVER_ERROR', message: '测试保存失败' },
            },
          })
          return
        }
        if (next) {
          await next
        }
        definition = {
          ...definition,
          name: String(input.name),
          graph: input.graph as ApprovalGraph,
          revision: definition.revision + 1,
        }
        response = definition
        break
      }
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
        mock.versionsRequests += 1
        response = { items: version ? [version] : [], hasMore: false, nextCursor: null }
        break
      case 'simulate':
        expect(input).toMatchObject({
          businessType: 'notice.publish',
          fields: {},
          decisions: { review: 'approve' },
        })
        expect(input.graph).toEqual(version?.graph)
        expect(input.graph).not.toEqual(definition.graph)
        response = { result: 'approved', path: ['start', 'review', 'approve'] }
        break
    }
    await route.fulfill({ json: { json: response } })
  })

  await page.route('**/api/rpc/admin/roles/list', async (route) => {
    const { json: input } = route.request().postDataJSON() as { json: { keyword?: string } }
    mock.directoryRequests.push(input.keyword ?? '')
    await route.fulfill({
      json: {
        json: {
          items: input.keyword === '公告' ? [{ id: roleId, name: '公告管理员' }] : [],
          pagination: { page: 1, pageSize: 20, total: input.keyword ? 1 : 0, totalPages: 1 },
        },
      },
    })
  })

  const nameInput = page.getByRole('textbox', { name: '流程名称', exact: true })
  return {
    mock,
    nameInput,
    header: page.locator('header').filter({ has: nameInput }),
    editorTab: page.locator(`[data-tab-key="${editPath}"]`),
  }
}

test('新建流程按业务目录提供选项，编辑页签适配桌面和窄屏', async ({ page }) => {
  const { editorTab, nameInput, header } = await installDesigner(page)
  await page.goto('/approval-flow')
  await page.getByRole('button', { name: '新建流程' }).click()
  const create = page.getByRole('dialog', { name: '新建流程' })
  const businessTypes = create.getByRole('combobox', { name: '业务类型' })
  await expect(businessTypes).toContainText('选择业务类型')
  await businessTypes.click()
  await expect(page.getByRole('option')).toHaveText(['公告发布', '全量用户导出'])
  await page.getByRole('option', { name: '公告发布' }).click()
  await expect(businessTypes).toContainText('公告发布')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('columnheader', { name: '操作' })).toBeVisible()
  await page
    .getByRole('row', { name: /公告签审/ })
    .getByRole('button', { name: '编辑' })
    .click()
  await expect(page).toHaveURL(editPath)
  await expect(editorTab.getByRole('tab')).toHaveAttribute('aria-selected', 'true')
  await expect(editorTab).toContainText('编辑流程')
  await expect(page.locator(`[data-sidebar="menu-button"][href="${editPath}"]`)).toHaveCount(0)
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
})

test('指定人员多选折叠为单行，搜索之外的人员也能从已选列表移除，确认后才应用', async ({ page }) => {
  const { mock } = await installDesigner(page)
  const people = Array.from({ length: 5 }, (_, i) => ({
    id: crypto.randomUUID(),
    name: `成员 ${i + 1}`,
  }))
  await page.route('**/api/rpc/admin/users/list', (route) => {
    const keyword = route.request().postDataJSON().json.keyword ?? ''
    const items = people.filter((person) => person.name.includes(keyword))
    return route.fulfill({
      json: {
        json: { items, pagination: { page: 1, pageSize: 20, total: items.length, totalPages: 1 } },
      },
    })
  })
  await page.goto(editPath)
  await page.getByRole('combobox', { name: '选中节点' }).click()
  await page.getByRole('option', { name: '签审', exact: true }).click()
  await page.getByRole('radio', { name: '指定人员' }).check()
  await page.getByRole('button', { name: '选择审批人' }).click()
  const dialog = page.getByRole('dialog', { name: '选择审批人' })
  const field = dialog.getByRole('group', { name: '已选人员' })
  const height = await field.evaluate((element) => element.clientHeight)
  for (const person of people) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- 逐个点击以固定选择顺序，后续验证折叠项和提交顺序。
    await dialog.getByRole('button', { name: person.name, exact: true }).click()
  }
  const more = field.getByRole('button', { name: /查看全部已选项/ })
  await expect(more).toHaveText('+2')
  expect(await field.evaluate((element) => element.clientHeight)).toBe(height)
  await field.getByRole('textbox').fill('成员 1')
  await expect(dialog.getByRole('button', { name: '成员 5', exact: true })).toHaveCount(0)
  await more.click()
  await page.getByRole('button', { name: '移除 成员 5' }).click()
  await page.keyboard.press('Escape')
  await expect(more).toHaveText('+1')
  expect(mock.saves).toEqual([])
  await dialog.getByRole('button', { name: '确认选择' }).click()
  await expect
    .poll(() => mock.definition.graph.steps.find(({ id }) => id === 'review')?.config)
    .toMatchObject({ assignment: { kind: 'people', ids: people.slice(0, 4).map(({ id }) => id) } })
})

test('选择审批角色和时限后切换节点，草稿自动保存有效值', async ({ page }) => {
  const { mock, header } = await installDesigner(page)
  await page.goto(editPath)
  await page.getByRole('combobox', { name: '选中节点' }).click()
  await page.getByRole('option', { name: '签审', exact: true }).click()
  await expect(page.getByRole('radio', { name: '申请人所在组织负责人' })).toBeChecked()
  expect(mock.directoryRequests).toEqual([])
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
  await page.getByRole('combobox', { name: '选中节点' }).click()
  await page.getByRole('option', { name: '开始', exact: true }).click()
  await page.getByRole('combobox', { name: '选中节点' }).click()
  await page.getByRole('option', { name: '签审', exact: true }).click()
  await expect(timeout).toHaveValue('90')
  await expect
    .poll(() => mock.definition.graph.steps.find(({ id }) => id === 'review')?.config)
    .toMatchObject({
      role: roleId,
      assignment: { kind: 'role' },
      timeoutMinutes: 90,
    })
  await expect(header.getByText(new RegExp(`草稿修订 ${mock.definition.revision}`))).toBeVisible()

  expect(mock.directoryRequests).toContain('公告')
})

test('草稿保存失败可重试，保存期间的下一次编辑按修订顺序提交', async ({ page }) => {
  const { mock, nameInput, header } = await installDesigner(page)
  await page.goto(editPath)
  mock.nextSave = 'fail'
  await nameInput.fill('公告复核')
  await expect(page.getByRole('button', { name: '发布草稿' })).toBeDisabled()
  await expect(header.getByText(/草稿保存失败/)).toBeVisible()
  await expect(nameInput).toHaveValue('公告复核')
  await page.getByRole('button', { name: '重试保存' }).click()
  await expect(header.getByText(/草稿已保存/)).toBeVisible()
  expect(mock.definition.name).toBe('公告复核')

  const pendingSave = Promise.withResolvers<void>()
  mock.nextSave = pendingSave.promise
  await nameInput.fill('第一笔保存')
  try {
    await expect(header.getByText(/正在保存草稿/)).toBeVisible()
    await expect.poll(() => mock.saves.at(-1)).toBe('第一笔保存')
    await nameInput.fill('第二笔保存')
  } finally {
    pendingSave.resolve()
  }
  await expect.poll(() => mock.definition.name).toBe('第二笔保存')
  await expect(header.getByText(/草稿已保存/)).toBeVisible()
  expect(mock.saves).toEqual(['公告复核', '公告复核', '第一笔保存', '第二笔保存'])
})

test('发布、启停后修改草稿，模拟仍使用选中的历史版本', async ({ page }) => {
  const { mock, header } = await installDesigner(page)
  await page.goto(editPath)
  await page.getByRole('button', { name: '发布草稿' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '发布草稿' }).click()
  await expect(page.getByText(/版本 1 · 未启用/)).toBeVisible()
  await page.getByRole('button', { name: '启用流程' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '启用流程' }).click()
  await expect(page.getByText(/版本 1 · 已启用/)).toBeVisible()
  await page.getByRole('button', { name: '停用流程' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '停用流程' }).click()
  await expect(page.getByText(/版本 1 · 未启用/)).toBeVisible()
  // 让草稿和发布版本的图实际不同，才能检出误用当前草稿的模拟请求。
  await page.getByRole('combobox', { name: '选中节点' }).click()
  await page.getByRole('option', { name: '签审', exact: true }).click()
  const timeout = page.getByLabel('审批时限（分钟）')
  await timeout.fill('120')
  await timeout.press('Tab')
  await expect
    .poll(() => mock.definition.graph.steps.find(({ id }) => id === 'review')?.config)
    .toMatchObject({ timeoutMinutes: 120 })
  await expect(header.getByText(/草稿已保存/)).toBeVisible()
  expect(mock.versionsRequests).toBe(0)
  await page.getByRole('button', { name: '服务端模拟' }).click()
  const dialog = page.getByRole('dialog', { name: '服务端模拟' })
  await expect(dialog.getByText(/模拟版本 · 当前草稿/)).toBeVisible()
  await dialog.getByRole('button', { name: '发布版本' }).click()
  await dialog.getByRole('button', { name: /^版本 1/ }).click()
  await dialog.getByRole('combobox', { name: '签审的审批结果' }).click()
  await page.getByRole('option', { name: '通过', exact: true }).click()
  await dialog.getByRole('button', { name: '开始模拟' }).click()
  await expect(dialog.getByText('模拟结果：审批通过')).toBeVisible()
  await expect(dialog.getByRole('listitem')).toHaveText(['开始', '签审', '同意'])
  expect(mock.versionsRequests).toBe(1)
  await page.keyboard.press('Escape')

  await expect(dialog).toBeHidden()
})

test('修订冲突保留本地输入，放弃修改后从列表启用他人已保存的版本', async ({ page }) => {
  const { mock, nameInput, header, editorTab } = await installDesigner(page, { published: true })
  await page.goto('/approval-flow')
  await page
    .getByRole('row', { name: /公告签审/ })
    .getByRole('button', { name: '编辑' })
    .click()
  mock.nextSave = 'conflict'
  await nameInput.fill('本地编辑内容')
  await expect(header.getByText(/草稿已有更新版本/)).toBeVisible()
  await expect(nameInput).toHaveValue('本地编辑内容')
  await expect(header.getByRole('button', { name: '保存草稿' })).toBeDisabled()
  expect(mock.definition.name).toBe('他人已保存的版本')
  const closeEditor = editorTab.getByRole('button', { name: '关闭编辑流程标签' })
  await closeEditor.click()
  const leave = page.getByRole('alertdialog', { name: '离开流程编辑' })
  await leave.getByRole('button', { name: '继续编辑' }).click()
  await expect(editorTab.getByRole('tab')).toHaveAttribute('aria-selected', 'true')
  await expect(nameInput).toHaveValue('本地编辑内容')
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

  await expect(publishedRow.getByRole('link', { name: '他人已保存的版本' })).toBeVisible()
})

test('直接打开独立编辑页签，刷新列表再切回仍能读取草稿', async ({ page }) => {
  const { nameInput, editorTab, header } = await installDesigner(page)
  await page.goto('/approval-flow')
  await expect(page.getByRole('row', { name: /公告签审/ })).toBeVisible()
  await page.goto(editPath)
  await expect(nameInput).toHaveValue('公告签审')
  await nameInput.fill('重新打开的草稿')
  await expect(header.getByText(/草稿已保存/)).toBeVisible()
  await page.locator('[data-tab-key="/approval-flow"]').click()
  await expect(page).toHaveURL(/\/approval-flow$/)
  await expect(editorTab.getByRole('tab')).toHaveAttribute('aria-selected', 'false')
  await page.reload()
  await expect(editorTab.getByRole('tab')).toHaveAttribute('aria-selected', 'false')
  await editorTab.click()
  await expect(nameInput).toHaveValue('重新打开的草稿')
})

test('窄屏流程定义使用共享表格与分页', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 760 })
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
  await published.getByRole('button', { name: '更多操作' }).click()
  const menu = page.getByRole('menu')
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '删除草稿' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await draft.getByRole('button', { name: '更多操作' }).click()
  await menu.getByRole('menuitem', { name: '删除草稿' }).click()
  const confirm = page.getByRole('alertdialog', { name: '确认删除草稿' })
  await confirm.getByRole('button', { name: '取消' }).click()
  await expect(draft).toBeAttached()
  expect(removedDraft).toBe(false)
  await draft.getByRole('button', { name: '更多操作' }).click()
  await menu.getByRole('menuitem', { name: '删除草稿' }).click()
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
