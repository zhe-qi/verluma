import { type Page } from '@playwright/test'

export type MockRole = 'admin' | 'member'

const ADMIN_PROFILE = {
  user: {
    id: '0195b4e2-0000-7000-8000-000000000201',
    email: 'admin@verluma.dev',
    username: 'admin',
    name: '系统超管',
    avatarUrl: null,
    status: 'active',
    createdAt: '2026-11-25T00:00:00Z',
  },
  department: {
    id: '0195b4e2-0000-7000-8000-000000000001',
    code: 'HQ',
    name: '总公司',
  },
  dataScope: 'ALL',
  roles: ['super_admin'],
  permissions: [
    'dict:read',
    'dict:write',
    'param:read',
    'param:write',
    'session:read',
    'audit:read',
  ],
  isSuperAdmin: true,
}

const MEMBER_PROFILE = {
  user: {
    id: '0195b4e2-0000-7000-8000-000000000202',
    email: 'member@verluma.dev',
    username: 'member',
    name: '研发成员',
    avatarUrl: null,
    status: 'active',
    createdAt: '2026-11-25T00:00:00Z',
  },
  department: {
    id: '0195b4e2-0000-7000-8000-000000000002',
    code: 'RD',
    name: '研发中心',
  },
  dataScope: 'SELF_ONLY',
  roles: ['member'],
  permissions: ['dict:read', 'param:read', 'resource:read'],
  isSuperAdmin: false,
}

/**
 * 为 Smoke E2E 挂载可控的 Better Auth + oRPC + SSE 响应桩（当未设置 `E2E_BASE_URL` 时启用）。
 */
export async function installMockApi(page: Page, initialRole: MockRole = 'admin'): Promise<void> {
  if (process.env.E2E_BASE_URL) {
    return
  }

  let currentRole: MockRole = initialRole
  const dictItems = [
    {
      id: '0195b4e2-0000-7000-8000-000000000301',
      code: 'record_status',
      name: '通用启停状态',
      description: '系统内通用的启用/禁用状态字典',
      status: 'active',
      sortOrder: 1,
      createdAt: '2026-11-25T00:00:00Z',
      updatedAt: '2026-11-25T00:00:00Z',
    },
  ]
  const recordStatusItem = {
    id: '0195b4e2-0000-7000-8000-000000000311',
    dictTypeId: dictItems[0]!.id,
    dictCode: 'record_status',
    value: 'active',
    label: '正常使用',
    description: null,
    status: 'active',
    sortOrder: 1,
    isDefault: true,
    extra: null,
    createdAt: '2026-11-25T00:00:00Z',
    updatedAt: '2026-11-25T00:00:00Z',
  }
  const siteNameParam = {
    id: '0195b4e2-0000-7000-8000-000000000401',
    key: 'sys.site_name',
    name: '平台名称',
    value: 'Verluma 管理平台',
    valueType: 'string',
    description: '系统标题',
    isPublic: true,
    isReadonly: false,
    createdAt: '2026-11-25T00:00:00Z',
    updatedAt: '2026-11-25T00:00:00Z',
  }

  await page.route('**/api/rpc/public/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    const ok = (data: unknown) => route.fulfill({ json: { json: data } })
    if (path.endsWith('/params/startup')) {
      await ok({ siteName: siteNameParam.isPublic ? siteNameParam.value : null })
      return
    }
    if (path.endsWith('/dicts/getByCode')) {
      const { value, label, sortOrder, isDefault, extra } = recordStatusItem
      await ok({
        code: 'record_status',
        name: '通用启停状态',
        items: [{ value, label, sortOrder, isDefault, extra }],
      })
      return
    }
    await route.fallback()
  })

  await page.route('**/api/auth/**', async (route) => {
    const url = route.request().url()
    if (url.includes('/captcha/challenge')) {
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'stub' }),
      })
      return
    }
    if (url.includes('/captcha/redeem')) {
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ success: true, token: 'stub-captcha-token', expires: 0 }),
      })
      return
    }
    if (url.includes('/sign-in/username')) {
      const bodyText = route.request().postData() ?? '{}'
      const parsed = JSON.parse(bodyText) as { username?: string }
      currentRole = parsed.username === 'member' ? 'member' : 'admin'
      const profile = currentRole === 'member' ? MEMBER_PROFILE : ADMIN_PROFILE
      await route.fulfill({
        status: 200,
        headers: {
          'content-type': 'application/json',
          'set-cookie': `verluma_mock_role=${currentRole}; Path=/; SameSite=Lax`,
        },
        body: JSON.stringify({
          token: `mock-token-${currentRole}`,
          user: profile.user,
        }),
      })
      return
    }

    if (url.includes('/sign-out')) {
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ success: true }),
      })
      return
    }

    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
  })

  await page.route('**/api/events/stream', async (route) => {
    await route.fulfill({
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      },
      body: 'event: connected\ndata: {"userId":"mock"}\n\n',
    })
  })

  await page.route('**/api/rpc/admin/**', async (route) => {
    const url = new URL(route.request().url())
    const path = url.pathname.replace(/^.*\/api\/rpc\/admin\//, '')
    const cookieHeader = (await route.request().headerValue('cookie')) ?? ''
    if (cookieHeader.includes('verluma_mock_role=member')) {
      currentRole = 'member'
    } else if (cookieHeader.includes('verluma_mock_role=admin')) {
      currentRole = 'admin'
    }

    const ok = (data: unknown) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ json: data }),
      })

    const fail = (status: number, code: string, message: string, data: Record<string, unknown>) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify({
          json: {
            defined: false,
            code,
            message,
            data,
          },
        }),
      })

    if (path === 'auth/me') {
      await ok(currentRole === 'member' ? MEMBER_PROFILE : ADMIN_PROFILE)
      return
    }

    if (path === 'dicts/list') {
      await ok({
        items: dictItems,
        pagination: { page: 1, pageSize: 10, total: dictItems.length, totalPages: 1 },
      })
      return
    }

    if (path === 'dicts/listItems') {
      await ok({
        items: [recordStatusItem],
        pagination: { page: 1, pageSize: 50, total: 1, totalPages: 1 },
      })
      return
    }

    if (path === 'dicts/updateItem') {
      const { json: input } = route.request().postDataJSON() as { json: { label: string } }
      recordStatusItem.label = input.label
      await ok(recordStatusItem)
      return
    }

    if (path === 'dicts/create') {
      const raw = route.request().postDataJSON() as {
        json?: { code?: string; name?: string }
      } | null
      const input = raw?.json ?? {}
      if (input.code === 'bad_code') {
        await fail(400, 'VALIDATION_ERROR', '请求参数校验失败', {
          traceId: 'trace-e2e-400',
          issues: [{ path: ['code'], message: '编码已被占用或格式不合法' }],
        })
        return
      }
      const created = {
        id: '0195b4e2-0000-7000-8000-000000000399',
        code: input.code ?? 'new_code',
        name: input.name ?? '新建字典',
        description: null,
        status: 'active',
        sortOrder: 10,
        createdAt: '2026-11-25T00:00:00Z',
        updatedAt: '2026-11-25T00:00:00Z',
      }
      dictItems.unshift(created)
      await ok(created)
      return
    }

    if (path === 'params/list') {
      await ok({
        items: [siteNameParam],
        pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
      })
      return
    }

    if (path === 'params/update') {
      const { json: input } = route.request().postDataJSON() as {
        json: { value: string; isPublic: boolean }
      }
      siteNameParam.value = input.value
      siteNameParam.isPublic = input.isPublic
      await ok(siteNameParam)
      return
    }

    if (path === 'sessions/list') {
      if (currentRole === 'member') {
        await fail(403, 'FORBIDDEN', '无权执行操作：session:read', {
          action: 'session:read',
          traceId: 'trace-e2e-403',
        })
        return
      }
      await ok({
        items: [
          {
            id: '0195b4e2-0000-7000-8000-000000000501',
            userId: ADMIN_PROFILE.user.id,
            userName: '系统超管',
            username: 'admin',
            userEmail: 'admin@verluma.dev',
            departmentId: ADMIN_PROFILE.department.id,
            ipAddress: '127.0.0.1',
            userAgent: 'Playwright Chromium',
            expiresAt: '2026-12-01T00:00:00Z',
            createdAt: '2026-11-25T00:00:00Z',
            isCurrent: true,
          },
        ],
        pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
      })
      return
    }

    if (path === 'auditLogs/list') {
      await ok({
        items: [
          {
            id: '0195b4e2-0000-7000-8000-000000000601',
            actorId: ADMIN_PROFILE.user.id,
            actorName: '系统超管',
            departmentId: ADMIN_PROFILE.department.id,
            action: 'dict.create',
            resourceType: 'dict_type',
            resourceId: '0195b4e2-0000-7000-8000-000000000301',
            traceId: 'trace-audit-001',
            ipAddress: '127.0.0.1',
            userAgent: 'Playwright',
            beforeSnapshot: { status: 'disabled' },
            afterSnapshot: { status: 'active' },
            createdAt: '2026-11-25T00:00:00Z',
          },
        ],
        pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
      })
      return
    }

    if (path === 'users/list') {
      await ok({
        items: [
          {
            id: ADMIN_PROFILE.user.id,
            name: ADMIN_PROFILE.user.name,
            email: ADMIN_PROFILE.user.email,
            username: ADMIN_PROFILE.user.username,
            departmentId: ADMIN_PROFILE.department.id,
            departmentName: ADMIN_PROFILE.department.name,
            status: 'active',
            isSuperAdmin: true,
            roleIds: ['0195b4e2-0000-7000-8000-000000000101'],
            roleCodes: ['super_admin'],
            createdAt: '2026-11-25T00:00:00Z',
            updatedAt: '2026-11-25T00:00:00Z',
          },
        ],
        pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
      })
      return
    }

    if (path === 'roles/list') {
      await ok({
        items: [
          {
            id: '0195b4e2-0000-7000-8000-000000000101',
            code: 'super_admin',
            name: '超级管理员',
            description: '拥有平台全部权限',
            dataScope: 'ALL',
            permissions: ADMIN_PROFILE.permissions,
            isSystem: true,
            status: 'active',
            createdAt: '2026-11-25T00:00:00Z',
            updatedAt: '2026-11-25T00:00:00Z',
          },
        ],
        pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
      })
      return
    }

    if (path === 'departments/list') {
      await ok({
        items: [
          {
            id: ADMIN_PROFILE.department.id,
            parentId: null,
            code: ADMIN_PROFILE.department.code,
            name: ADMIN_PROFILE.department.name,
            ancestors: '/',
            sortOrder: 0,
            status: 'active',
            createdAt: '2026-11-25T00:00:00Z',
            updatedAt: '2026-11-25T00:00:00Z',
          },
        ],
      })
      return
    }

    if (path === 'exports/list') {
      await ok({
        items: [],
        pagination: { page: 1, pageSize: 10, total: 0, totalPages: 1 },
      })
      return
    }

    await fail(404, 'NOT_FOUND', `未在 Mock API 注册的测试接口：${path}`, {
      resource: path,
      traceId: 'trace-e2e-404',
    })
  })
}
