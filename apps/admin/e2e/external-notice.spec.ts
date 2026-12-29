import { expect, test, type Page } from '@playwright/test'

import type { Notice, ProposalCard } from '@verluma/contract'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

const pagePath = '/system/notices'
const ref = 'x'.repeat(43)
const handoff = pagePath + '#handoff=' + ref
const expectedVersion = 'b'.repeat(64)
const createdAt = '2026-12-22T00:00:00Z'
const notice: Notice = {
  id: '0195b4e2-0000-7000-8000-000000000911',
  title: '维护安排',
  content: '原计划周二维护。',
  noticeType: 'announcement',
  status: 'draft',
  isPinned: true,
  targetScope: 'roles',
  targetRoleIds: ['0195b4e2-0000-7000-8000-000000000101'],
  targetDepartmentIds: [],
  publishedAt: null,
  revokedAt: null,
  publisherId: null,
  publisherName: null,
  readCount: 0,
  createdAt,
  updatedAt: createdAt,
}
const draft = { content: '改为周三维护。' }
const proposal = {
  id: '0195b4e2-0000-7000-8000-000000000922',
  actorId: ADMIN_PROFILE.user.id,
  client: 'notice-cli',
  source: 'external',
  version: 1,
  digest: 'a'.repeat(64),
  expiresAt: '2099-12-22T01:00:00Z',
  reviewerId: null,
  decidedBy: null,
  decidedAt: null,
  state: 'pending',
  diff: {
    kind: 'notice',
    id: notice.id,
    before: { title: notice.title, content: notice.content },
    after: { title: '维护时间调整', content: '请查看 [新时间](https://example.test/times)' },
    targetVersion: expectedVersion,
    approvalRequired: true,
  },
  result: null,
  jobStatus: null,
} satisfies ProposalCard
const link = pagePath + '#proposal=' + proposal.id

async function setup(page: Page, canWrite = true) {
  await installMockApi(page)
  const permissions = canWrite ? ['notice:read', 'notice:write'] : ['notice:read']
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({ json: { json: { ...ADMIN_PROFILE, permissions } } }),
  )
  const writes: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (
      /^\/api\/rpc\/admin\/(notices\/(update|create|publish)|approvals\/start|proposals\/decide)$/.test(
        path,
      )
    ) {
      writes.push(path.split('/').at(-1)!)
    }
  })
  const { content: _content, ...row } = notice
  await page.route('**/api/rpc/admin/notices/list', (route) =>
    route.fulfill({
      json: {
        json: {
          items: [row],
          pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
          approvalRequired: true,
        },
      },
    }),
  )
  return writes
}

test.describe('外部公告草稿', () => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅使用交接和提案响应夹具')

  test('断网时保留引用，重试成功后才打开草稿', async ({ page }) => {
    const writes = await setup(page)
    let online = false
    await page.route('**/api/rpc/admin/externalNotices/open', (route) => {
      expect(route.request().postDataJSON().json).toEqual({ ref })
      return online
        ? route.fulfill({ json: { json: { notice, draft, expectedVersion } } })
        : route.abort('internetdisconnected')
    })
    await page.goto(handoff)
    const retry = page.getByRole('button', { name: '重试', exact: true })
    await expect(retry).toBeVisible()
    await expect(page).toHaveURL(handoff)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByText(/公告草稿已变化/)).toHaveCount(0)
    online = true
    await retry.click()
    await expect(page.getByRole('dialog').getByLabel('公告标题')).toHaveValue(notice.title)
    await expect(page).toHaveURL(pagePath)
    expect(writes).toEqual([])
  })

  test('临时不可用后撤回授权，重试不展示对象且清除引用', async ({ page }) => {
    const writes = await setup(page)
    let revoked = false
    await page.route('**/api/rpc/admin/externalNotices/open', (route) =>
      revoked
        ? route.fulfill({
            status: 403,
            json: { json: { defined: true, code: 'FORBIDDEN', message: '敏感草稿名' } },
          })
        : route.fulfill({ status: 503, body: '暂不可用' }),
    )
    await page.goto(handoff)
    const retry = page.getByRole('button', { name: '重试', exact: true })
    await expect(retry).toBeVisible()
    await expect(page).toHaveURL(handoff)
    revoked = true
    await retry.click()
    await expect(page.getByText(/公告草稿已变化/)).toBeVisible()
    await expect(page).toHaveURL(pagePath)
    await expect(page.getByText('敏感草稿名')).toHaveCount(0)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(retry).toBeHidden()
    expect(writes).toEqual([])
  })

  test('只预填改动，核对原稿后按本人输入与原版本保存，不能改受众或发布', async ({ page }) => {
    const writes = await setup(page)
    await page.route('**/api/rpc/admin/externalNotices/open', (route) => {
      expect(route.request().postDataJSON().json).toEqual({ ref })
      return route.fulfill({ json: { json: { notice, draft, expectedVersion } } })
    })
    await page.route('**/api/rpc/admin/notices/update', (route) => {
      const title = '员工确认的维护安排'
      expect(route.request().postDataJSON().json).toEqual({
        id: notice.id,
        expectedVersion,
        title,
        ...draft,
      })
      return route.fulfill({ json: { json: { ...notice, title, ...draft } } })
    })
    await page.goto(handoff)
    const dialog = page.getByRole('dialog', { name: '编辑公告草稿' })
    await expect(dialog.getByLabel('公告标题')).toHaveValue(notice.title)
    await expect(dialog.getByRole('textbox', { name: '公告正文' })).toHaveText(draft.content)
    await expect(dialog).toContainText('重新送审')
    await dialog.getByText(/查看原稿/).click()
    await expect(dialog.getByText(notice.content)).toBeVisible()
    await expect(dialog.getByText(/置顶展示|创建后立即发布|可见范围/)).toHaveCount(0)
    await expect(page).toHaveURL(/\/system\/notices$/)
    expect(writes).toEqual([])
    await dialog.getByLabel('公告标题').fill('员工确认的维护安排')
    await dialog.getByRole('button', { name: '保存草稿' }).click()
    await expect(dialog).toBeHidden()
    expect(writes).toEqual(['update'])
  })

  test('链接失效后清除引用，不打开编辑器', async ({ page }) => {
    const writes = await setup(page)
    await page.route('**/api/rpc/admin/externalNotices/open', (route) =>
      route.fulfill({
        status: 404,
        json: { json: { defined: true, code: 'NOT_FOUND', message: '交接已失效' } },
      }),
    )
    await page.goto(handoff)
    await expect(page.getByText(/公告草稿已变化/)).toBeVisible()
    await expect(page).toHaveURL(/\/system\/notices$/)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    expect(writes).toEqual([])
  })

  test('交接后原稿被修改，保留人工输入且不自动重试', async ({ page }) => {
    const writes = await setup(page)
    await page.route('**/api/rpc/admin/externalNotices/open', (route) =>
      route.fulfill({ json: { json: { notice, draft, expectedVersion } } }),
    )
    const error = {
      defined: true,
      code: 'OPTIMISTIC_LOCK_CONFLICT',
      message: '公告已被并发修改，请刷新后重试',
    }
    await page.route('**/api/rpc/admin/notices/update', (route) =>
      route.fulfill({ status: 409, json: { json: error } }),
    )
    await page.goto(handoff)
    const dialog = page.getByRole('dialog', { name: '编辑公告草稿' })
    await dialog.getByLabel('公告标题').fill('未保存的改动')
    const save = dialog.getByRole('button', { name: '保存草稿' })
    await save.click()
    await expect(page.getByText(error.message)).toBeVisible()
    await expect(dialog.getByLabel('公告标题')).toHaveValue('未保存的改动')
    await expect(save).toBeEnabled()
    expect(writes).toEqual(['update'])
  })

  test('迟到的交接不覆盖人工编辑', async ({ page }) => {
    const writes = await setup(page)
    const gate = Promise.withResolvers<void>()
    await page.route('**/api/rpc/admin/externalNotices/open', async (route) => {
      await gate.promise
      await route.fulfill({ json: { json: { notice, draft, expectedVersion } } })
    })
    const opening = page.waitForRequest('**/api/rpc/admin/externalNotices/open')
    await page.goto(handoff)
    await opening
    await page.getByRole('button', { name: '新建公告' }).click()
    const field = page.getByRole('dialog').getByLabel('公告标题')
    await field.fill('未保存的输入')
    gate.resolve()
    await expect(page.getByText(/请先处理当前公告操作/)).toBeVisible()
    await expect(field).toHaveValue('未保存的输入')
    expect(writes).toEqual([])
  })

  test('确认前显示原稿与建议和重审提示，丢失回执后仅查询最终状态', async ({ page }) => {
    const writes = await setup(page)
    await page.setViewportSize({ width: 360, height: 780 })
    let current: ProposalCard = proposal
    await page.route('**/api/rpc/admin/proposals/get', (route) =>
      route.fulfill({ json: { json: current } }),
    )
    await page.route('**/api/rpc/admin/proposals/decide', (route) => {
      expect(route.request().postDataJSON().json).toEqual({
        id: proposal.id,
        digest: proposal.digest,
        version: proposal.version,
        decision: { action: 'confirm' },
      })
      current = {
        ...proposal,
        state: 'confirmed',
        decidedAt: createdAt,
        decidedBy: proposal.actorId,
        result: { kind: 'notice', id: notice.id, updatedAt: createdAt },
      }
      return route.abort('connectionreset')
    })
    await page.goto(link)
    const dialog = page.getByRole('dialog', { name: '受控操作' })
    await expect(dialog).toContainText('维护时间调整')
    await expect(dialog).toContainText(notice.content)
    await expect(dialog).toContainText(proposal.diff.after.content)
    await expect(dialog).toContainText('重新送审')
    await expect(dialog.getByRole('link')).toHaveCount(0)
    expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    )
    expect(writes).toEqual([])
    const submit = dialog.getByRole('button', { name: '确认保存草稿' })
    const refresh = page.waitForRequest('**/api/rpc/admin/notices/list')
    await submit.click()
    await expect(dialog).toContainText('保存，未发布')
    await refresh
    await expect(submit).toHaveCount(0)
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    await page.reload()
    await expect(dialog).toContainText('本人已确认')
    expect(writes).toEqual(['decide'])
  })

  test('拒绝提案只记录决定，不保存、不送审', async ({ page }) => {
    const writes = await setup(page)
    let current: ProposalCard = proposal
    await page.route('**/api/rpc/admin/proposals/get', (route) =>
      route.fulfill({ json: { json: current } }),
    )
    await page.route('**/api/rpc/admin/proposals/decide', (route) => {
      expect(route.request().postDataJSON().json.decision).toEqual({ action: 'reject' })
      current = {
        ...proposal,
        state: 'rejected',
        decidedAt: createdAt,
        decidedBy: proposal.actorId,
      }
      return route.fulfill({ json: { json: current } })
    })
    await page.goto(link)
    const dialog = page.getByRole('dialog', { name: '受控操作' })
    await dialog.getByRole('button', { name: '拒绝' }).click()
    await expect(dialog).toContainText('已拒绝')
    await expect(dialog.getByRole('button', { name: '确认保存草稿' })).toHaveCount(0)
    expect(writes).toEqual(['decide'])
  })

  for (const { reason, canWrite, actorId } of [
    { reason: '撤销写权限后', canWrite: false, actorId: proposal.actorId },
    { reason: '跨用户打开', canWrite: true, actorId: '0195b4e2-0000-7000-8000-000000000923' },
  ]) {
    test(reason + '不能查看预览或确认', async ({ page }) => {
      const writes = await setup(page, canWrite)
      const card = { ...proposal, actorId }
      await page.route('**/api/rpc/admin/proposals/get', (route) =>
        route.fulfill({ json: { json: card } }),
      )
      await page.goto(link)
      const dialog = page.getByRole('dialog', { name: '受控操作' })
      await expect(dialog).toContainText('无法核对该操作')
      await expect(dialog).not.toContainText(proposal.diff.after.title)
      await expect(dialog.getByRole('button', { name: '确认保存草稿' })).toHaveCount(0)
      expect(writes).toEqual([])
    })
  }
})
