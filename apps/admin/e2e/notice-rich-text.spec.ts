import { expect, test } from '@playwright/test'

import type { InboxNoticeItem, Notice } from '@verluma/contract'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

const createdAt = '2026-11-25T00:00:00Z'
const legacyNotice: Notice = {
  id: '0195b4e2-0000-7000-8000-000000000401',
  title: '旧公告',
  content: '第一行\n第二行',
  status: 'draft',
  noticeType: 'announcement',
  targetScope: 'all',
  targetDepartmentIds: [],
  targetRoleIds: [],
  isPinned: false,
  publishedAt: null,
  revokedAt: null,
  publisherId: null,
  publisherName: null,
  readCount: 0,
  createdAt,
  updatedAt: createdAt,
}

test('直接发布提交预览版本，冲突后重新读取正文和受众', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用本地公告接口模拟')
  await installMockApi(page)
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({
      json: { json: { ...ADMIN_PROFILE, permissions: ['notice:read', 'notice:write'] } },
    }),
  )
  const revision = 'a'.repeat(64)
  let latest = false
  let payload: unknown
  await page.route('**/api/rpc/admin/notices/list', (route) =>
    route.fulfill({
      json: {
        json: {
          approvalRequired: false,
          items: [legacyNotice],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        },
      },
    }),
  )
  await page.route('**/api/rpc/admin/notices/getById', (route) =>
    route.fulfill({
      json: {
        json: latest
          ? {
              ...legacyNotice,
              version: 'b'.repeat(64),
              content: '修订后正文',
              targetScope: 'roles',
              targetRoleIds: [ADMIN_PROFILE.user.id],
            }
          : { ...legacyNotice, version: revision },
      },
    }),
  )
  await page.route('**/api/rpc/admin/notices/publish', (route) => {
    payload = route.request().postDataJSON().json
    return route.fulfill({
      status: 409,
      json: { json: { code: 'OPTIMISTIC_LOCK_CONFLICT', status: 409, message: '草稿有变更' } },
    })
  })
  await page.goto('/system/notices')
  await page
    .getByRole('row', { name: /旧公告/ })
    .getByRole('button', { name: '查看' })
    .click()
  const detail = page.getByRole('dialog', { name: '公告详情' })
  await detail.getByRole('button', { name: '发布公告' }).click()
  latest = true
  await page.getByRole('alertdialog').getByRole('button', { name: '确认发布' }).click()
  await expect.poll(() => payload).toEqual({ id: legacyNotice.id, expectedVersion: revision })
  await expect(detail.getByText('修订后正文')).toBeVisible()
  await expect(detail.getByText(ADMIN_PROFILE.user.id)).toBeVisible()
})

test('公告排版保存为 Markdown，草稿编辑和两处阅读入口均保留格式', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅在本地接口模拟下验证公告富文本')
  await installMockApi(page)
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({
      json: { json: { ...ADMIN_PROFILE, permissions: ['notice:read', 'notice:write'] } },
    }),
  )

  const version = 'a'.repeat(64)
  const save = Promise.withResolvers<void>()
  let created: Notice | undefined
  await page.route('**/api/rpc/admin/notices/create', async (route) => {
    const { json: input } = route.request().postDataJSON() as {
      json: Pick<Notice, 'title' | 'content'>
    }
    await save.promise
    created = { ...legacyNotice, ...input, id: '0195b4e2-0000-7000-8000-000000000402' }
    await route.fulfill({ json: { json: created } })
  })

  await page.route('**/api/rpc/admin/notices/update', async (route) => {
    const { json: input } = route.request().postDataJSON() as {
      json: Pick<Notice, 'id' | 'title' | 'content'> & { expectedVersion: string }
    }
    expect(input.id).toBe(created?.id)
    expect(input.expectedVersion).toBe(version)
    created = { ...(created ?? legacyNotice), ...input }
    await route.fulfill({ json: { json: created } })
  })

  const detailIds: string[] = []
  await page.route('**/api/rpc/admin/notices/getById', (route) => {
    const { id } = route.request().postDataJSON().json
    detailIds.push(id)
    return route.fulfill({
      json: { json: { ...(id === legacyNotice.id ? legacyNotice : created), version } },
    })
  })
  const reads: string[] = []
  let bodyRequests = 0
  await page.route('**/api/rpc/admin/notifications/getNotice', (route) => {
    bodyRequests++
    expect(route.request().postDataJSON().json.noticeId).toBe(created?.id)
    if (bodyRequests === 1) {
      return route.fulfill({
        status: 404,
        json: { json: { code: 'NOT_FOUND', status: 404, message: '公告不可见' } },
      })
    }
    return route.fulfill({ json: { json: { content: created?.content } } })
  })
  await page.route('**/api/rpc/admin/notifications/markNoticeRead', (route) => {
    const { noticeId } = route.request().postDataJSON().json
    reads.push(noticeId)
    return route.fulfill({ json: { json: { noticeId, readAt: createdAt } } })
  })

  await page.route('**/api/rpc/admin/notices/list', (route) => {
    const items = (created ? [created, legacyNotice] : [legacyNotice]).map(
      ({ content: _content, ...summary }) => summary,
    )
    return route.fulfill({
      json: {
        json: { items, pagination: { page: 1, pageSize: 10, total: items.length, totalPages: 1 } },
      },
    })
  })

  await page.route('**/api/rpc/admin/notifications/listNotices', (route) => {
    const items: InboxNoticeItem[] = created
      ? [
          {
            id: created.id,
            title: created.title,
            noticeType: created.noticeType,
            isPinned: created.isPinned,
            publisherName: null,
            publishedAt: createdAt,
            isRead: false,
            readAt: null,
          },
        ]
      : []
    return route.fulfill({
      json: {
        json: { items, pagination: { page: 1, pageSize: 10, total: items.length, totalPages: 1 } },
      },
    })
  })

  const richTextModules = new Set<string>()
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path.startsWith('/src/components/rich-text/')) {
      richTextModules.add(path)
    }
  })
  await page.goto('/system/notices')
  const editor = page.getByRole('textbox', { name: '公告正文' })
  const legacyRow = page.getByRole('row', { name: /旧公告/ })
  await expect(legacyRow).toBeVisible()
  expect(richTextModules.size).toBe(0)
  expect(detailIds).toEqual([])
  await legacyRow.getByRole('button', { name: '编辑' }).click()
  await expect(editor).toHaveText('第一行第二行')
  await expect(editor.locator('br')).toHaveCount(1)
  await expect(page.getByRole('textbox', { name: '公告标题' })).toHaveValue('旧公告')
  await page.keyboard.press('Escape')
  await expect(editor).toBeHidden()

  await page.getByRole('button', { name: '新建公告' }).click()
  await expect(editor).toHaveText('')
  await page.getByRole('textbox', { name: '公告标题' }).fill('富文本公告')
  await editor.fill('停机安排')
  await page.getByRole('button', { name: '二级标题' }).click()
  await expect(editor.getByRole('heading', { level: 2 })).toHaveText('停机安排')
  await editor.press('End')
  await editor.press('Enter')
  await page.getByRole('button', { name: '加粗' }).click()
  const maintenanceText = '本周维护'
  await page.keyboard.insertText(maintenanceText)
  await expect(editor.locator('strong')).toHaveText(maintenanceText)
  for (let index = 0; index < maintenanceText.length; index += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- 按键需要顺序执行才能逐字扩展选区。
    await editor.press('Shift+ArrowLeft')
  }
  await page.getByRole('button', { name: '链接', exact: true }).click()
  const address = page.getByRole('textbox', { name: '链接地址' })
  await address.fill('javascript:void(0)')
  await expect(page.getByRole('button', { name: '应用链接' })).toBeDisabled()
  await address.fill('https://example.com/maintenance')
  await address.press('Enter')
  await expect(editor.getByRole('link', { name: '本周维护' })).toHaveAttribute(
    'href',
    'https://example.com/maintenance',
  )

  const dialog = page.getByRole('dialog', { name: '新建公告' })
  const submit = dialog.getByRole('button', { name: '创建公告' })
  const form = dialog.locator('form')
  await submit.click()
  try {
    await expect(submit).toBeDisabled()
    await expect(dialog.getByRole('button', { name: '取消', exact: true })).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(form).toBeVisible()
    await expect(form).toHaveAttribute('inert', '')
  } finally {
    save.resolve()
  }
  const createdRow = page.getByRole('row', { name: /富文本公告/ })
  await expect(createdRow).toBeVisible()
  const savedContent = created?.content
  expect(savedContent).toContain('## 停机安排')
  expect(savedContent).toContain('**')
  expect(savedContent).toContain('https://example.com/maintenance')

  await createdRow.getByRole('button', { name: '编辑' }).click()
  await expect(editor.getByRole('heading', { level: 2 })).toHaveText('停机安排')
  await expect(editor.locator('strong')).toHaveText('本周维护')
  await page.getByRole('textbox', { name: '公告标题' }).fill('富文本公告（已编辑）')
  await page.getByRole('button', { name: '保存草稿' }).click()
  await expect(createdRow).toContainText('已编辑')
  expect(created?.content).toBe(savedContent)

  await createdRow.getByRole('button', { name: '查看' }).click()
  const detail = page.getByRole('dialog', { name: '公告详情' })
  await expect(detail.getByRole('heading', { level: 2, name: '停机安排' })).toBeVisible()
  await expect(detail.getByRole('link', { name: '本周维护' })).toBeVisible()
  await page.keyboard.press('Escape')

  expect(detailIds).toEqual([legacyNotice.id, created?.id, created?.id])
  await page.getByRole('button', { name: '消息中心' }).click()
  await page.getByRole('tab', { name: '系统公告' }).click()
  await page.getByRole('button', { name: /富文本公告/ }).click()
  const reader = page.getByRole('dialog', { name: '富文本公告（已编辑）' })
  await expect(reader.getByText('详情加载失败')).toBeVisible()
  expect(reads).toEqual([])
  await reader.getByRole('button', { name: '重试' }).click()
  await expect(reader.getByRole('heading', { level: 2, name: '停机安排' })).toBeVisible()
  await expect(reader.getByRole('link', { name: '本周维护' })).toBeVisible()
  await expect.poll(() => reads).toEqual([created?.id])
})
