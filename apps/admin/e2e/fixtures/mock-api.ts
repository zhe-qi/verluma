import { type Page } from '@playwright/test'

import {
  createWorkbenchPreset,
  isPermission,
  type AuthUser,
  type DashboardAuditStatsOutput,
  type DashboardOpsStatsOutput,
  type DashboardOverviewOutput,
  type DictType,
} from '@verluma/contract'

export type MockRole = 'admin' | 'member'

export const ADMIN_PROFILE = {
  user: {
    id: '0195b4e2-0000-7000-8000-000000000201',
    email: 'admin@verluma.dev',
    username: 'admin',
    name: '系统超管',
    avatarUrl: null,
    status: 'active',
    mustChangePassword: false,
    twoFactorEnabled: false,
    createdAt: '2026-11-25T00:00:00Z',
  } satisfies AuthUser,
  department: {
    id: '0195b4e2-0000-7000-8000-000000000001',
    code: 'HQ',
    name: '总公司',
  },
  roles: ['super_admin'],
  permissions: [
    'department:read',
    'department:write',
    'dict:read',
    'dict:write',
    'param:read',
    'param:write',
    'audit:read',
    'ops:read',
    'role:read',
    'role:write',
    'user:read',
  ],
  isSuperAdmin: true,
}

export const MEMBER_PROFILE = {
  user: {
    id: '0195b4e2-0000-7000-8000-000000000202',
    email: 'member@verluma.dev',
    username: 'member',
    name: '研发成员',
    avatarUrl: null,
    status: 'active',
    mustChangePassword: false,
    twoFactorEnabled: false,
    createdAt: '2026-11-25T00:00:00Z',
  } satisfies AuthUser,
  department: {
    id: '0195b4e2-0000-7000-8000-000000000002',
    code: 'RD',
    name: '研发中心',
  },
  roles: ['member'],
  permissions: ['dict:read', 'param:read', 'resource:read'],
  isSuperAdmin: false,
}

const dashboardOverview = {
  range: '30d',
  generatedAt: '2026-11-25T12:00:00Z',
  kpis: [
    {
      key: 'operations',
      label: '管理操作',
      value: '5',
      numericValue: 5,
      delta: 0,
      deltaUnit: 'percent',
      hint: '审计日志记录的管理操作总量',
      spark: [2, 3],
    },
    {
      key: 'loginSuccessRate',
      label: '登录成功率',
      value: '100%',
      numericValue: 100,
      delta: 0,
      deltaUnit: 'points',
      hint: '登录成功次数占登录尝试的比例',
      spark: [100, 100],
    },
  ],
  trend: {
    totalOperations: 5,
    totalLogins: 2,
    delta: 0,
    granularity: 'day',
    footnote: '按日统计',
    points: [],
  },
  clientDistribution: { total: 2, items: [] },
  moduleActivity: { total: 5, topShare: 0, items: [] },
  recentActivities: [
    {
      id: 'activity-earlier',
      kind: 'audit',
      title: '更新字典',
      description: '',
      actorName: '系统超管',
      createdAt: '2026-11-25T14:30:00.123456+08:00',
      actionPath: null,
    },
    {
      id: 'activity-notice',
      kind: 'notice',
      title: '公告发布：本周例行数据库维护窗口预告（02:00 - 02:30）',
      description: '公告已发布',
      actorName: '系统超管',
      createdAt: '2026-11-24T11:07:50+08:00',
      actionPath: '/system/notices',
    },
  ],
} satisfies DashboardOverviewOutput

const dashboardAudit = {
  ...dashboardOverview,
  kpis: [
    {
      key: 'activeUsers',
      label: '活跃用户',
      value: '124',
      numericValue: 124,
      delta: 0,
      deltaUnit: 'percent',
      hint: '当前周期去重登录用户与在线会话',
      spark: [60, 64],
    },
    { ...dashboardOverview.kpis[0], value: '76', numericValue: 76, spark: [35, 41] },
    { ...dashboardOverview.kpis[1], value: '96.5%', numericValue: 96.5, spark: [96, 97] },
  ],
  trend: { ...dashboardOverview.trend, totalOperations: 76, totalLogins: 200 },
  clientDistribution: {
    total: 200,
    items: [
      { key: 'desktop_web', label: '桌面浏览器', count: 140, share: 70 },
      { key: 'mobile', label: '移动端', count: 60, share: 30 },
    ],
  },
  moduleActivity: { ...dashboardOverview.moduleActivity, total: 76 },
  loginSecurity: { current: 96.5, previous: 96.5 },
  recentActivities: [
    {
      ...dashboardOverview.recentActivities[0],
      kind: 'audit',
      id: 'activity-later',
      title: '发布字典',
      createdAt: '2026-11-25T06:30:00.123457Z',
    },
  ],
} satisfies DashboardAuditStatsOutput

const dashboardOps = {
  range: dashboardOverview.range,
  generatedAt: dashboardOverview.generatedAt,
  asyncHealthKpi: {
    key: 'asyncHealthRate',
    label: '异步任务健康度',
    value: '98.7%',
    numericValue: 98.7,
    delta: 0,
    deltaUnit: 'points',
    hint: '回调、导出与导入任务的成功占比',
    spark: [98, 99.4],
  },
  healthRadar: [
    { key: 'webhook_reliability', axis: '回调成功率', current: 100, baseline: 100 },
    { key: 'export_stability', axis: '导出稳定性', current: 98, baseline: 98 },
    { key: 'import_pass_rate', axis: '导入通过率', current: 98.1, baseline: 98.1 },
    { key: 'account_activation', axis: '账号启用率', current: 100, baseline: 95 },
    { key: 'notice_reach', axis: '通知触达率', current: 100, baseline: 85 },
  ],
} satisfies DashboardOpsStatsOutput

/**
 * 为 Smoke E2E 挂载可控的 Better Auth + oRPC + SSE 响应桩（当未设置 `E2E_BASE_URL` 时启用）。
 */
export async function installMockApi(page: Page, initialRole: MockRole = 'admin'): Promise<void> {
  if (process.env.E2E_BASE_URL) {
    return
  }

  let currentRole: MockRole = initialRole
  const dictItems: DictType[] = [
    {
      id: '0195b4e2-0000-7000-8000-000000000301',
      code: 'record_status',
      name: '通用启停状态',
      description: '系统内通用的启用/停用状态字典',
      status: 'active',
      sortOrder: 1,
      isPublic: false,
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
        items: [
          { value, label, sortOrder, isDefault, extra },
          { value: 'pending', label: '等待中', sortOrder: 2, isDefault: false, extra: null },
        ],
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

    if (path === 'proposals/capabilities') {
      await ok({ inbox: false })
      return
    }

    if (path === 'auth/me') {
      await ok(currentRole === 'member' ? MEMBER_PROFILE : ADMIN_PROFILE)
      return
    }

    if (path === 'dashboard/workbench') {
      const admin = currentRole === 'admin'
      const ops = admin && isPermission('ops:read')
      await ok({
        title: '系统预设',
        versionId: null,
        sourceVersionId: null,
        createdAt: null,
        definition: createWorkbenchPreset({ audit: admin, ops }),
        revision: 0,
        presetRevision: `v1-${Number(admin)}-${Number(ops)}`,
        readOnly: false,
      })
      return
    }

    if (path === 'dashboard/overview') {
      await ok({ ...dashboardOverview, range: route.request().postDataJSON().json.range })
      return
    }

    if (path === 'dashboard/auditStats') {
      await ok({ ...dashboardAudit, range: route.request().postDataJSON().json.range })
      return
    }

    if (path === 'ops/dashboardStats') {
      await ok({ ...dashboardOps, range: route.request().postDataJSON().json.range })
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
      const created: DictType = {
        id: '0195b4e2-0000-7000-8000-000000000399',
        code: input.code ?? 'new_code',
        name: input.name ?? '新建字典',
        description: null,
        status: 'active',
        sortOrder: 10,
        isPublic: false,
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

    if (path === 'users/listSessions' || path === 'auth/listSessions') {
      await ok({
        items: [
          {
            id: '0195b4e2-0000-7000-8000-000000000501',
            ipAddress: '127.0.0.1',
            userAgent: 'Playwright Chromium',
            deviceBound: false,
            expiresAt: '2026-12-01T00:00:00Z',
            createdAt: '2026-11-25T00:00:00Z',
            isCurrent: true,
          },
        ],
      })
      return
    }

    if (path === 'auditLogs/list' || path === 'auditLogs/getById') {
      const auditLog = {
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
        createdAt: '2026-11-25T00:00:00Z',
      }
      if (path === 'auditLogs/getById') {
        const input: { json: { id: string } } = route.request().postDataJSON()
        if (currentRole === 'member' || input.json.id !== auditLog.id) {
          await fail(403, 'FORBIDDEN', '无权查看该业务审计日志', { traceId: 'trace-e2e-403' })
          return
        }
        await ok({
          ...auditLog,
          beforeSnapshot: { status: 'disabled' },
          afterSnapshot: { status: 'active' },
        })
        return
      }
      await ok({
        items: [auditLog],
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
            departmentCode: ADMIN_PROFILE.department.code,
            departmentName: ADMIN_PROFILE.department.name,
            status: 'active',
            mustChangePassword: false,
            twoFactorEnabled: false,
            isSuperAdmin: true,
            memberships: [ADMIN_PROFILE.department],
            departmentIds: [ADMIN_PROFILE.department.id],
            roleBindings: [
              {
                roleId: '0195b4e2-0000-7000-8000-000000000101',
                roleCode: 'super_admin',
                departmentId: null,
                source: 'manual',
                sourceId: 'manual',
                createdAt: ADMIN_PROFILE.user.createdAt,
              },
            ],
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
            customDepartmentIds: [],
            scopeOverrides: [],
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

    if (path === 'departments/list' || path === 'departments/listLevel') {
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
            ...(path === 'departments/listLevel' && { hasChildren: false }),
            leaders: [],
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
