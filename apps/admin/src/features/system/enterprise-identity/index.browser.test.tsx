import '@/styles/index.css'

import { installed as departmentsInstalled } from '@/app/modules/departments.gen'
import { LayoutProvider } from '@/context/layout-provider'
import { StepUpDialog } from '@/features/auth/step-up-dialog'
import { clearStepUp } from '@/lib/step-up'
import { useAuthStore, type AdminAuthProfile } from '@/stores/auth-store'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'

import type { EnterpriseMapping, EnterpriseStatus } from '@verluma/contract'

import { EnterpriseIdentityPage } from './index'

const app = { platform: 'dingtalk', enterpriseId: 'demo-org', appId: 'demo-app' } as const
const id = crypto.randomUUID()
const departmentId = crypto.randomUUID()
const mapping: EnterpriseMapping = {
  roots: ['1'],
  departments: [{ externalId: '1', departmentId }],
  primaryOverrides: [],
  links: [],
  rules: [],
  allowCreate: false,
}
const admin: AdminAuthProfile = {
  id: crypto.randomUUID(),
  name: '本地超管',
  username: 'admin',
  isSuperAdmin: true,
  permissions: ['user:write'],
  departmentName: null,
  avatarUrl: null,
  roles: [],
  mustChangePassword: false,
  twoFactorEnabled: true,
}

const workspace = (name: string) => page.getByRole('tab', { name, exact: true })
async function openJson() {
  await workspace('连接设置').click()
  await page.getByRole('button', { name: '高级 JSON', exact: true }).click()
}

const stepProof = 'p'.repeat(43)
function stepUpRequired(operation: string) {
  return Response.json(
    {
      json: {
        defined: true,
        code: 'STEP_UP_REQUIRED',
        message: '请再次验证身份',
        data: {
          stepUp: {
            challenge: 'c'.repeat(43),
            method: 'totp',
            operation,
            rpId: 'localhost',
            reusable: false,
          },
        },
      },
    },
    { status: 403 },
  )
}

function mount(user: AdminAuthProfile, handler: typeof window.fetch) {
  const { auth } = useAuthStore.getState()
  useAuthStore.setState({ auth: { ...auth, user } })
  const host = document.createElement('div')
  host.className = '@container/content'
  document.body.append(host)
  const root = createRoot(host)
  const route = createRootRoute()
  const path = '/system/enterprise-identity'
  const history = createMemoryHistory({ initialEntries: [path] })
  const router = createRouter({
    history,
    routeTree: route.addChildren([
      createRoute({
        getParentRoute: () => route,
        path,
        component: () => (
          <>
            <EnterpriseIdentityPage />
            <span>页面已挂载</span>
          </>
        ),
      }),
      createRoute({ getParentRoute: () => route, path: '/', component: () => <p>已离开</p> }),
    ]),
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const fetcher = vi.spyOn(window, 'fetch').mockImplementation(async (url, init) => {
    const href = url instanceof Request ? url.url : String(url)
    if (
      href.endsWith('/departments/list') &&
      typeof init?.body === 'string' &&
      !JSON.parse(init.body).json.limit
    ) {
      return Response.json({
        json: { items: [{ id: departmentId, name: '本地总部', code: 'hq' }] },
      })
    }
    return handler(url, init)
  })
  onTestFinished(() => {
    clearStepUp()
    fetcher.mockRestore()
    root.unmount()
    history.destroy()
    client.clear()
    useAuthStore.setState({ auth })
    host.remove()
    return page.viewport(1024, 720)
  })
  root.render(
    <QueryClientProvider client={client}>
      <LayoutProvider>
        <RouterProvider router={router} />
        <StepUpDialog />
      </LayoutProvider>
    </QueryClientProvider>,
  )
  return { fetcher, history }
}

test('未授权时不展示企业应用，也不请求连接器状态', async () => {
  const { fetcher } = mount({ ...admin, enterpriseManaged: departmentsInstalled }, async () =>
    Response.json({}),
  )
  await expect.element(page.getByText('页面已挂载')).toBeVisible()
  expect(page.getByRole('heading', { name: '企业通讯录同步' }).query()).toBeNull()
  expect(fetcher).not.toHaveBeenCalled()
})

test.skipIf(!departmentsInstalled)(
  '预置应用连接、校验和差异预览，修改废弃旧凭据，复验后仅应用已预览的映射',
  async () => {
    const status: EnterpriseStatus = { configured: true, applications: [app], connectors: [] }
    const calls: Array<{ action: string; input: unknown }> = []
    const proof = 'a'.repeat(64)
    const summary = [
      {
        subjectId: 'existing-member',
        userId: crypto.randomUUID(),
        primaryId: departmentId,
        departmentIds: [departmentId],
        status: 'active',
        departments: [{ id: departmentId, name: '研发中心' }],
        add: [
          {
            sourceId: 'member-rule',
            roleId: crypto.randomUUID(),
            departmentId,
            roleName: '研发主管',
            departmentName: '研发中心',
          },
        ],
        removedGrants: [
          {
            sourceId: 'old-rule',
            roleId: crypto.randomUUID(),
            departmentId,
            roleName: '普通成员',
            departmentName: '研发中心',
          },
        ],
        remove: ['old-rule'],
      },
      { subjectId: 'conflicting-member', conflict: '保护超级管理员' },
    ]
    const { history } = mount(admin, async (url, init) => {
      const href = url instanceof Request ? url.url : String(url)
      const action = href.split('/').at(-1)!
      const input = typeof init?.body === 'string' ? JSON.parse(init.body).json : undefined
      const response = (json: unknown) => Response.json({ json })
      if (action === 'status') {
        return response(status)
      }
      if (action === 'history') {
        return response({ items: [], next: null })
      }
      calls.push({ action, input })
      switch (action) {
        case 'connect':
          status.connectors.push({
            ...app,
            id,
            lastState: null,
            lastSuccessAt: null,
            mapping: null,
            reason: null,
          })
          return response({ id })
        case 'preview':
          return response({ state: 'preview', proof, summary, expansions: 1 })
        case 'confirm':
          if (new Headers(init?.headers).get('x-verluma-step-up') !== stepProof) {
            return stepUpRequired('admin.enterpriseIdentity.confirm')
          }
          status.connectors[0]!.mapping = mapping
          status.connectors[0]!.lastState = 'applied'
          status.connectors[0]!.lastSuccessAt = '2026-12-01T00:00:00Z'
          return response({
            state: 'applied',
            summary: summary.map((row) => ({
              ...row,
              outcome: row.conflict ? 'skipped' : 'applied',
            })),
            expansions: 1,
          })
        case 'verifyStepUp':
          return response({ proof: stepProof })
        case 'reconcile':
          return response({ state: 'blocked', reason: '已被较新的同步替代' })
        default:
          throw new Error(action)
      }
    })
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const editor = page.getByRole('textbox', { name: '映射 JSON' })
    await expect.element(button('建立连接')).toBeDisabled()
    await page.getByLabelText('预置应用').click()
    await page.getByRole('option', { name: /demo-app/ }).click()
    await button('建立连接').click()
    await openJson()
    await expect.element(editor).toBeEnabled()
    expect(calls).toEqual([{ action: 'connect', input: app }])
    await expect.element(button('手动核对')).not.toBeInTheDocument()
    await button('预览变更').click()
    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent('请检查 departments.0.departmentId 的格式、必填值和 ID。')
    await editor.fill('{')
    await button('预览变更').click()
    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent('JSON 格式错误，请检查引号、逗号和括号。')
    expect(calls).toHaveLength(1)
    await editor.fill(JSON.stringify(mapping))
    await button('预览变更').click()
    await expect.element(page.getByText('保护超级管理员')).toBeVisible()
    await expect.element(page.getByText('研发主管 · 研发中心')).toBeVisible()
    await expect.element(page.getByText('普通成员 · 研发中心')).toBeVisible()
    await expect.element(page.getByText(/拟新增 1 项授权，撤销 1 项授权/)).toBeVisible()
    await expect.element(button('确认同步')).toBeEnabled()
    await editor.fill(JSON.stringify({ ...mapping, allowCreate: true }))
    await expect.element(button('确认同步')).not.toBeInTheDocument()
    await editor.fill(JSON.stringify(mapping))
    await button('预览变更').click()
    await expect.element(button('确认同步')).toBeEnabled()
    await page.viewport(375, 720)
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(375)
    await button('确认同步').click()
    await expect
      .element(page.getByRole('alertdialog').getByText(/拟新增 1 项授权，撤销 1 项授权/))
      .toBeVisible()
    await expect
      .element(page.getByRole('alertdialog').getByText(/研发主管 · 研发中心/))
      .toBeVisible()
    await button('复验并应用').click()
    const dialog = page.getByRole('dialog')
    await expect.element(dialog.getByText(/即将执行「确认同步」/)).toBeVisible()
    await dialog.getByRole('textbox', { name: '动态验证码' }).fill('123456')
    await button('验证并继续').click()
    await expect.element(button('预览变更')).toBeEnabled()
    await expect.element(page.getByText('2026-12-01 08:00:00')).toBeVisible()
    await expect.element(page.getByText(/已应用 1 人，暂停新增 0 人，跳过 1 人/)).toBeVisible()
    await expect.element(page.getByText(/已新增 1 项授权，撤销 1 项授权/)).toBeVisible()
    expect(calls.map((c) => c.action)).toEqual([
      'connect',
      'preview',
      'preview',
      'confirm',
      'verifyStepUp',
      'confirm',
    ])
    expect(calls.at(-1)?.input).toEqual({ id, mapping, proof })
    await workspace('同步记录').click()
    await button('手动核对').click()
    await button('复验并应用').click()
    await expect.element(page.getByText('已被较新的同步替代')).toBeVisible()
    expect(calls.at(-1)).toEqual({ action: 'reconcile', input: { id } })
    history.push('/')
    await expect.element(page.getByText('已离开')).toBeVisible()
  },
)

const button = (name: string) => page.getByRole('button', { name, exact: true })

test.skipIf(!departmentsInstalled)(
  '离开页面、切换连接器和新建连接均保护未保存的映射，放弃后不能复用旧预览',
  async () => {
    const current = { ...app, id, mapping, lastState: null, lastSuccessAt: null, reason: null }
    const status: EnterpriseStatus = {
      configured: true,
      applications: [{ ...app, appId: 'new-app' }],
      connectors: [current, { ...current, id: crypto.randomUUID(), appId: 'another-app' }],
    }
    const { history, fetcher } = mount(admin, async (url) => {
      const action = (url instanceof Request ? url.url : String(url)).split('/').at(-1)
      if (action === 'status') {
        return Response.json({ json: status })
      }
      if (action === 'preview') {
        return Response.json({ json: { state: 'preview', proof: 'a'.repeat(64), summary: [] } })
      }
      throw new Error(String(action))
    })
    const select = async (name: RegExp) => {
      await page.getByLabelText('当前连接器').click()
      await page.getByRole('option', { name }).click()
    }
    await openJson()
    const editor = page.getByLabelText('映射 JSON')
    const draft = JSON.stringify({ ...mapping, allowCreate: true })
    await editor.fill(draft)
    await button('预览变更').click()
    await expect.element(button('确认同步')).toBeEnabled()
    history.push('/')
    await button('继续编辑').click()
    await expect.element(editor).toHaveValue(draft)
    await page.getByLabelText('预置应用').click()
    await page.getByRole('option', { name: /new-app/ }).click()
    await button('建立连接').click()
    await button('继续编辑').click()
    expect(
      fetcher.mock.calls.some(([url]) =>
        (url instanceof Request ? url.url : String(url)).endsWith('/connect'),
      ),
    ).toBe(false)
    await select(/another-app/)
    await button('继续编辑').click()
    await expect.element(editor).toHaveValue(draft)
    await select(/another-app/)
    await button('放弃修改').click()
    await expect.element(button('确认同步')).not.toBeInTheDocument()
    await select(/demo-app/)
    await openJson()
    await expect.element(editor).toHaveValue(JSON.stringify(mapping, null, 2))
    await expect.element(button('确认同步')).not.toBeInTheDocument()
    await editor.fill('{')
    history.push('/')
    await button('放弃修改').click()
    await expect.element(page.getByText('已离开')).toBeVisible()
    history.push('/system/enterprise-identity')
    await openJson()
    await expect.element(editor).toHaveValue(JSON.stringify(mapping, null, 2))
    await expect.element(button('确认同步')).not.toBeInTheDocument()
  },
)

test.skipIf(!departmentsInstalled)(
  '整批拦截时保留撤权结果，未建号和冲突成员进入异常统计，历史计划不能冒充执行结果',
  async () => {
    connected((action) =>
      action === 'history'
        ? { items: [], next: null }
        : {
            state: 'blocked',
            reason: '批量扩权待重新预览确认',
            expansions: 2,
            summary: [
              { subjectId: 'held-new', status: 'active', outcome: 'held', blocked: true, add: [] },
              {
                subjectId: 'held-existing',
                status: 'active',
                userId: crypto.randomUUID(),
                outcome: 'held',
                blocked: true,
                remove: ['old-rule'],
              },
              { subjectId: 'skipped', conflict: '账号被停用', outcome: 'skipped' },
              {
                subjectId: 'completed',
                userId: crypto.randomUUID(),
                outcome: 'applied',
                status: 'active',
              },
              {
                subjectId: 'incomplete',
                add: [{ sourceId: 'planned', roleId: crypto.randomUUID(), departmentId }],
              },
            ],
          },
    )
    await workspace('同步记录').click()
    await button('手动核对').click()
    await button('复验并应用').click()
    await expect.element(page.getByText('批量扩权待重新预览确认')).toBeVisible()
    await expect.element(page.getByText(/已应用 1 人，暂停新增 2 人，跳过 1 人/)).toBeVisible()
    await expect.element(page.getByText(/已新增 0 项授权，撤销 1 项授权/)).toBeVisible()
    await expect.element(page.getByText('未建号')).toBeVisible()
    await expect.element(page.getByText('old-rule')).toBeVisible()
    await expect.element(page.getByText('执行结果待核实')).toBeVisible()
    await expect.element(page.getByText('已新增授权', { exact: true })).not.toBeInTheDocument()
    await button('仅看异常').click()
    await expect.element(page.getByText('completed', { exact: true })).not.toBeInTheDocument()
    await expect.element(page.getByText('held-new')).toBeVisible()
    await expect.element(page.getByText('skipped', { exact: true })).toBeVisible()
  },
)

function connected(
  handler: (action: string, input: unknown, headers: Headers) => unknown,
  applications: EnterpriseStatus['applications'] = [],
) {
  const status: EnterpriseStatus = {
    configured: true,
    applications,
    connectors: [
      {
        ...app,
        id,
        lastState: 'applied',
        lastSuccessAt: '2026-12-01T00:00:00Z',
        reason: null,
        mapping,
      },
    ],
  }
  const calls: { action: string; input: unknown }[] = []
  mount(admin, async (url, init) => {
    const href = url instanceof Request ? url.url : String(url)
    const action = href.split('/').at(-1)!
    const input: unknown = typeof init?.body === 'string' ? JSON.parse(init.body).json : undefined
    if (action === 'status') {
      return Response.json({ json: status })
    }
    const key = action === 'list' ? href.split('/').at(-2)! : action
    calls.push({ action: key, input })
    const result = handler(key, input, new Headers(init?.headers))
    return result instanceof Response ? result : Response.json({ json: result })
  })
  return calls
}

test.skipIf(!departmentsInstalled)(
  '窄屏读取平台权限、折叠组织树、映射部门并从候选选择账号与部门角色',
  async () => {
    const child = crypto.randomUUID()
    const userId = crypto.randomUUID()
    const roleId = crypto.randomUUID()
    const calls = connected((action) => {
      switch (action) {
        case 'inspect':
          return {
            complete: true,
            departments: [
              { externalId: '1', parentId: null, name: '总部' },
              { externalId: '2', parentId: '1', name: '研发组' },
            ],
            members: [
              {
                subjectId: 'member-9',
                departmentIds: ['1', '2'],
                primaryId: null,
                leaderDepartmentIds: ['2'],
                status: 'active',
                roleIds: ['ext-1'],
              },
            ],
            capabilities: [
              { key: 'roles', state: 'limited', detail: '未开放角色管理范围' },
              { key: 'events', state: 'unverified', detail: '事件权限待核验' },
            ],
          }
        case 'departments':
          return { items: [{ id: child, name: '本地研发', code: 'rd' }] }
        case 'getById':
          return { id: roleId, name: '研发负责人', code: 'rd_lead', isSystem: false }
        case 'roles':
          return {
            items: [
              {
                id: roleId,
                name: '研发负责人',
                code: 'rd_lead',
                isSystem: false,
                permissions: ['user:read'],
                dataScope: 'DEPT_ONLY',
                scopeOverrides: [],
              },
              {
                id: crypto.randomUUID(),
                name: '全局授权',
                code: 'unsafe',
                isSystem: false,
                permissions: ['role:write'],
                dataScope: 'ALL',
                scopeOverrides: [],
              },
            ],
          }
        case 'users':
          return {
            items: [
              { id: userId, username: 'member-local', isSuperAdmin: false },
              { id: crypto.randomUUID(), username: 'root-protected', isSuperAdmin: true },
            ],
          }
        case 'preview':
          return {
            state: 'preview',
            proof: 'a'.repeat(64),
            summary: [{ subjectId: 'member-9', status: 'active', primaryId: child }],
          }
        default:
          throw new Error(action)
      }
    })
    await page.viewport(375, 780)
    await page.getByLabelText('要核验的外部角色 ID').fill('ext-1')
    await button('读取组织与权限').click()
    await expect.element(page.getByText('未开放角色管理范围')).toBeVisible()
    expect(calls[0]).toEqual({
      action: 'inspect',
      input: { id, roots: ['1'], roleIds: ['ext-1'] },
    })
    await page.getByRole('img', { name: '展开或收起 总部' }).click()
    await expect
      .element(page.getByRole('treeitem', { name: '研发组 2', exact: true }))
      .not.toBeInTheDocument()
    await page.getByRole('img', { name: '展开或收起 总部' }).click()
    await page.getByRole('treeitem', { name: /研发组/ }).click()
    await expect.element(page.getByRole('heading', { name: '总部 / 研发组' })).toBeVisible()
    await page.getByLabelText('对应本地部门', { exact: true }).fill('研发')
    await page.getByRole('option', { name: /本地研发/ }).click()
    await button('添加规则').click()
    await page.getByLabelText('适用成员').click()
    await page.getByRole('option', { name: '指定外部角色' }).click()
    await page.getByLabelText('外部角色 ID', { exact: true }).fill('ext-1')
    await page.getByLabelText('授予本地角色', { exact: true }).fill('研')
    await expect.element(page.getByRole('option', { name: /研发负责人/ })).toBeVisible()
    expect(page.getByRole('option', { name: /全局授权/ }).query()).toBeNull()
    await page.getByRole('option', { name: /研发负责人/ }).click()
    await workspace('成员管理').click()
    await button('处置成员').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabelText('本地账号', { exact: true }).fill('member')
    await expect.element(page.getByRole('option', { name: /member-local/ })).toBeVisible()
    expect(page.getByRole('option', { name: /root-protected/ }).query()).toBeNull()
    await page.getByRole('option', { name: /member-local/ }).click()
    await dialog.getByLabelText('主部门', { exact: true }).click()
    await page.getByRole('option', { name: /研发组/ }).click()
    await button('更新草稿').click()
    await button('预览变更').click()
    await expect.element(button('确认同步')).toBeEnabled()
    expect(calls.at(-1)).toMatchObject({
      action: 'preview',
      input: {
        id,
        mapping: {
          departments: [...mapping.departments, { externalId: '2', departmentId: child }],
          primaryOverrides: [{ subjectId: 'member-9', externalId: '2' }],
          links: [{ subjectId: 'member-9', userId }],
          rules: [
            {
              id: expect.any(String),
              externalId: '2',
              kind: 'role',
              externalRoleId: 'ext-1',
              roleId,
            },
          ],
        },
      },
    })
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(375)
    await workspace('组织映射').click()
    await expect
      .element(page.getByLabelText('授予本地角色', { exact: true }))
      .toHaveValue('研发负责人')
    await button('删除规则').click()
    await expect.element(button('确认同步')).not.toBeInTheDocument()
  },
)

test.skipIf(!departmentsInstalled)(
  '按人核对，载入旧批次只更新草稿，断点恢复须明确确认',
  async () => {
    const calls = connected((action) => {
      switch (action) {
        case 'preview':
          return {
            state: 'preview',
            proof: 'b'.repeat(64),
            summary: [{ subjectId: 'member-X', conflict: '账号冲突' }],
          }
        case 'reconcile':
          return { state: 'blocked', reason: '已提交部分成员' }
        case 'history':
          return {
            items: [
              {
                version: '7',
                state: 'running',
                createdAt: '2026-12-03T00:00:00Z',
                processed: 3,
                total: 5,
                trigger: 'callback',
                resumable: true,
                summary: [],
                mapping: { ...mapping, allowCreate: true },
              },
            ],
            next: null,
          }
        case 'resume':
          return { state: 'applied', reason: '恢复完成' }
        default:
          throw new Error(action)
      }
    })
    await button('预览变更').click()
    await button('仅看异常').click()
    await button('按人核对').click()
    await expect.element(page.getByText(/重新核对成员 member-X/)).toBeVisible()
    await button('复验并应用').click()
    await expect.element(page.getByText('已提交部分成员')).toBeVisible()
    expect(calls.find((c) => c.action === 'reconcile')?.input).toEqual({
      id,
      subjectId: 'member-X',
    })
    await button('查看历史与恢复选项').click()
    await expect.element(page.getByText('已处理 3 / 5 人')).toBeVisible()
    await expect.element(page.getByText('事件回调')).toBeVisible()
    await expect.element(page.getByText(/同步根部门 ID · 1/)).toBeVisible()
    await button('载入映射草稿').click()
    await page.getByRole('alertdialog').getByRole('button', { name: '载入映射草稿' }).click()
    await openJson()
    await expect
      .element(page.getByLabelText('映射 JSON'))
      .toHaveValue(JSON.stringify({ ...mapping, allowCreate: true }, null, 2))
    expect(calls.some((c) => c.action === 'confirm' || c.action === 'resume')).toBe(false)
    await workspace('同步记录').click()
    await button('恢复同步').click()
    await button('复验并应用').click()
    await expect.element(page.getByText('恢复完成')).toBeVisible()
    expect(calls.find((c) => c.action === 'resume')?.input).toEqual({ id, version: '7' })
  },
)

test.skipIf(!departmentsInstalled)(
  '复职只能从可申请冲突行勾选，重新预览并确认后清除临时申请',
  async () => {
    const calls = connected((action, input) => {
      if (action === 'preview') {
        const requested = JSON.stringify(input).includes('reactivate')
        return {
          state: 'preview',
          proof: 'c'.repeat(64),
          summary: [
            requested
              ? { subjectId: 'returnee', reactivating: true }
              : { subjectId: 'returnee', conflict: '离职账号', canReactivate: true },
          ],
        }
      }
      if (action === 'confirm') {
        return { state: 'applied', reason: '复职完成' }
      }
      throw new Error(action)
    })
    await button('预览变更').click()
    await button('处置成员').click()
    await page.getByRole('switch', { name: '本次同步申请复职' }).click()
    await button('更新草稿').click()
    await expect.element(button('确认同步')).not.toBeInTheDocument()
    await button('预览变更').click()
    await expect.element(page.getByText('复职', { exact: true })).toBeVisible()
    await button('确认同步').click()
    await button('复验并应用').click()
    await expect.element(page.getByText('复职完成')).toBeVisible()
    expect(calls.find((c) => c.action === 'confirm')?.input).toMatchObject({
      mapping: { reactivate: ['returnee'] },
    })
    await openJson()
    const editor = page.getByLabelText('映射 JSON')
    await expect.element(editor).toBeVisible()
    const value = editor.element()
    expect(value instanceof HTMLTextAreaElement && JSON.parse(value.value)).toEqual(mapping)
  },
)

test.skipIf(!departmentsInstalled)(
  '按部门核对只接受已确认映射中的外部部门，忽略当前草稿',
  async () => {
    const calls = connected((action) => {
      if (action === 'history') {
        return { items: [], next: null }
      }
      if (action === 'reconcile') {
        return { state: 'applied', reason: '部门核对完成' }
      }
      throw new Error(action)
    })
    await page.viewport(375, 720)
    await openJson()
    await page.getByLabelText('映射 JSON').fill(
      JSON.stringify({
        ...mapping,
        departments: [{ externalId: 'draft-only', departmentId }],
      }),
    )
    await workspace('同步记录').click()
    await button('按部门核对').click()
    await expect.element(button('复验并应用')).toBeDisabled()
    await page.getByLabelText('选择已确认映射的外部部门').click()
    await expect.element(page.getByRole('option', { name: /draft-only/ })).not.toBeInTheDocument()
    await page.getByRole('option', { name: /^1/ }).click()
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(375)
    await button('复验并应用').click()
    await expect.element(page.getByText('部门核对完成')).toBeVisible()
    expect(calls.filter((item) => item.action !== 'history')).toEqual([
      { action: 'reconcile', input: { id, externalDepartmentId: '1' } },
    ])
  },
)

test.skipIf(!departmentsInstalled)('同名应用属于其他企业时不允许轮换凭证', async () => {
  connected(
    (action) => {
      throw new Error(action)
    },
    [{ ...app, enterpriseId: 'another-org' }],
  )
  await workspace('连接设置').click()
  await expect.element(button('高级 JSON')).toBeEnabled()
  expect(button('轮换凭证').query()).toBeNull()
})

test.skipIf(!departmentsInstalled)(
  '同一预置应用轮换凭证需确认，只提交连接器 ID 并清除旧预览、保留映射草稿',
  async () => {
    const calls = connected(
      (action, _input, headers) => {
        if (action === 'preview') {
          return { state: 'preview', proof: 'd'.repeat(64), summary: [] }
        }
        if (action === 'verifyStepUp') {
          return { proof: stepProof }
        }
        if (action === 'rotate') {
          return headers.get('x-verluma-step-up') === stepProof
            ? { id }
            : stepUpRequired('admin.enterpriseIdentity.rotate')
        }
        throw new Error(action)
      },
      [app],
    )
    await page.viewport(375, 720)
    await openJson()
    const draft = JSON.stringify({ ...mapping, allowCreate: true })
    await page.getByLabelText('映射 JSON').fill(draft)
    await button('预览变更').click()
    await expect.element(button('确认同步')).toBeEnabled()
    await button('轮换凭证').click()
    const dialog = page.getByRole('alertdialog')
    await expect.element(dialog.getByText(/demo-org \/ demo-app/)).toBeVisible()
    await expect.element(dialog.getByText(/未完成的旧批次和预览将失效/)).toBeVisible()
    await button('取消').click()
    expect(calls.map((item) => item.action)).toEqual(['preview'])
    await expect.element(button('确认同步')).toBeEnabled()
    await button('轮换凭证').click()
    await button('复验并应用').click()
    const verification = page.getByRole('dialog')
    await expect.element(verification.getByText(/即将执行「轮换凭证」/)).toBeVisible()
    await verification.getByRole('textbox', { name: '动态验证码' }).fill('123456')
    await button('验证并继续').click()
    await expect.element(button('确认同步')).not.toBeInTheDocument()
    await expect.element(button('轮换凭证')).toBeEnabled()
    await expect.element(page.getByLabelText('映射 JSON')).toHaveValue(draft)
    expect(calls.at(-1)).toEqual({ action: 'rotate', input: { id } })
  },
)

test.skipIf(!departmentsInstalled)(
  '历史记录不能撤权，复职预览按部门和账号逐项复核、撤销旧手动授权并强制重新预览',
  async () => {
    const userId = crypto.randomUUID()
    const scoped = { roleId: crypto.randomUUID(), roleCode: 'retired_reader', departmentId }
    const global = { roleId: crypto.randomUUID(), roleCode: 'legacy_admin', departmentId: null }
    const subjectId = 'returning-worker'
    const draft = JSON.stringify({ ...mapping, reactivate: [subjectId], allowCreate: true })
    let remaining = [scoped, global]
    const removals: unknown[] = []
    const calls = connected((action, input, headers) => {
      const conflict = { subjectId, userId, conflict: '复职将恢复旧授权', manualReview: remaining }
      switch (action) {
        case 'history':
          return {
            items: [
              {
                version: '3',
                state: 'preview',
                trigger: 'preview',
                createdAt: '2026-12-03T00:00:00Z',
                processed: 0,
                total: 1,
                summary: [conflict],
                resumable: false,
                mapping,
              },
            ],
            next: null,
          }
        case 'preview':
          return {
            state: 'preview',
            proof: 'a'.repeat(64),
            summary: [remaining.length ? conflict : { subjectId, userId, reactivating: true }],
          }
        case 'assignRoles':
          if (!removals.length && headers.get('x-verluma-step-up') !== stepProof) {
            return stepUpRequired('admin.users.assignRoles')
          }
          removals.push(input)
          remaining = remaining.slice(1)
          return { id: userId }
        case 'verifyStepUp':
          return { proof: stepProof }
        default:
          throw new Error(action)
      }
    })
    await page.viewport(375, 720)
    await workspace('同步记录').click()
    await button('查看成员明细 · 1 人').click()
    await expect.element(page.getByText('复职将恢复旧授权')).toBeVisible()
    expect(button('处置成员').query()).toBeNull()
    expect(page.getByRole('button', { name: /撤销授权 · retired_reader/ }).query()).toBeNull()
    await openJson()
    await page.getByLabelText('映射 JSON').fill(draft)
    await button('预览变更').click()
    await button('处置成员').click()
    await expect.element(page.getByText('复核旧手动授权')).toBeVisible()
    const departmentAction = button('撤销授权 · retired_reader · 适用部门 ' + departmentId)
    await departmentAction.click()
    const confirmation = page.getByRole('alertdialog')
    await expect
      .element(confirmation.getByText('企业成员 ' + subjectId + ' · 本地账号 ' + userId))
      .toBeVisible()
    await expect
      .element(confirmation.getByText('retired_reader · 适用部门 ' + departmentId))
      .toBeVisible()
    await expect.element(confirmation.getByText(/不会撤销其他来源/)).toBeVisible()
    await button('取消').click()
    expect(calls.some((item) => item.action === 'assignRoles')).toBe(false)
    await departmentAction.click()
    await button('撤销授权').click()
    const verification = page.getByRole('dialog')
    await expect.element(verification.getByText(/即将执行「分配角色」/)).toBeVisible()
    await verification.getByRole('textbox', { name: '动态验证码' }).fill('123456')
    await button('验证并继续').click()
    const notice = page.getByText(/已撤销一项手动授权/)
    await expect.element(notice).toBeVisible()
    await expect.element(button('确认同步')).not.toBeInTheDocument()
    await expect.element(page.getByLabelText('映射 JSON')).toHaveValue(draft)
    expect(removals).toEqual([
      { id: userId, departmentId, addRoleIds: [], removeRoleIds: [scoped.roleId] },
    ])
    await button('预览变更').click()
    await button('处置成员').click()
    expect(departmentAction.query()).toBeNull()
    await button('撤销授权 · legacy_admin · 账号级').click()
    await expect.element(confirmation.getByText('legacy_admin · 账号级')).toBeVisible()
    await button('撤销授权').click()
    await expect.element(notice).toBeVisible()
    expect(removals).toHaveLength(2)
    expect(removals[1]).toEqual({ id: userId, addRoleIds: [], removeRoleIds: [global.roleId] })
    await button('预览变更').click()
    await expect.element(page.getByText('复职', { exact: true })).toBeVisible()
    await expect.element(button('确认同步')).toBeEnabled()
    expect(calls.filter((item) => item.action === 'preview')).toHaveLength(3)
    expect(calls.some((item) => item.action === 'confirm')).toBe(false)
  },
)

test.skipIf(!departmentsInstalled)(
  '明确显示已有绑定，解绑与解除人工停用分别申请并重新预览',
  async () => {
    const account = crypto.randomUUID()
    const calls = connected((action, input) => {
      if (action !== 'preview') {
        throw new Error(action)
      }
      const excluded = JSON.stringify(input).includes('excluded')
      return {
        state: 'preview',
        proof: 'c'.repeat(64),
        summary: [
          {
            subjectId: 'local',
            userId: account,
            boundUserId: account,
            canUnlink: true,
            unlinking: excluded,
          },
          { subjectId: 'managed', conflict: '人工停用', canReleaseHold: true },
        ],
      }
    })
    await button('预览变更').click()
    await button('处置成员').nth(1).click()
    const dialog = page.getByRole('dialog')
    await expect.element(dialog.getByText('当前已绑定账号 · ' + account)).toBeVisible()
    await expect.element(dialog.getByText(/清空草稿中的账号并确认后/)).toBeVisible()
    await dialog.getByRole('switch', { name: '解绑本地账号并排除自动建号' }).click()
    await button('更新草稿').click()
    await expect.element(button('确认同步')).not.toBeInTheDocument()
    await button('预览变更').click()
    await expect.element(page.getByText(/将解除 1 个绑定/)).toBeVisible()
    await button('处置成员').nth(0).click()
    await dialog.getByRole('switch', { name: '本次同步解除人工停用' }).click()
    await button('更新草稿').click()
    await button('预览变更').click()
    await expect.element(button('确认同步')).toBeEnabled()
    expect(calls.at(-1)?.input).toMatchObject({
      mapping: { excluded: ['local'], releaseHold: ['managed'], links: [] },
    })
  },
)

test.skipIf(!departmentsInstalled)(
  '大型组织树滚动至末尾、搜索折叠子树并恢复原折叠状态',
  async () => {
    connected((action) => {
      if (action === 'inspect') {
        return {
          complete: true,
          departments: [
            { externalId: '1', parentId: null, name: '总部' },
            ...Array.from({ length: 5000 }, (_, index) => ({
              externalId: 'TEAM-' + index,
              parentId: '1',
              name: '研发组' + index,
            })),
            { externalId: 'outside', parentId: 'missing', name: '独立分部' },
          ],
          members: [],
          capabilities: [],
        }
      }
      throw new Error(action)
    })
    await page.viewport(375, 780)
    await button('读取组织与权限').click()
    const toggle = page.getByRole('img', { name: '展开或收起 总部' })
    await expect.element(toggle).toBeVisible()
    const list = toggle.element().closest('ul')!
    expect(list.querySelectorAll('li').length).toBeLessThan(32)
    const scroll = list.parentElement!
    const root = page.getByRole('treeitem', { name: /^总部 1/ })
    const control = root.element()
    if (!(control instanceof HTMLButtonElement)) {
      throw new Error('未找到折叠按钮')
    }
    control.focus()
    await userEvent.keyboard('{ArrowRight}')
    const first = page.getByRole('treeitem', { name: '研发组0 TEAM-0' })
    await expect.element(first).toHaveFocus()
    await expect.element(first).toHaveAttribute('aria-level', '2')
    await expect.element(first).toHaveAttribute('aria-setsize', '5000')
    await expect.element(root).toHaveAttribute('aria-selected', 'true')
    await userEvent.keyboard('{ArrowLeft}')
    await expect.element(root).toHaveFocus()
    await userEvent.keyboard('{End}')
    await expect.element(page.getByRole('treeitem', { name: '独立分部 outside' })).toHaveFocus()
    await userEvent.keyboard('{Home}')
    await expect.element(root).toHaveFocus()
    scroll.scrollTop = scroll.scrollHeight
    await expect
      .element(page.getByRole('treeitem', { name: '独立分部 outside', exact: true }))
      .toBeInTheDocument()
    expect(document.activeElement).toBe(root.element())
    expect(list.querySelectorAll('li').length).toBeLessThan(32)
    scroll.scrollTop = 0
    await toggle.click()
    await expect
      .element(page.getByRole('treeitem', { name: '研发组0 TEAM-0', exact: true }))
      .not.toBeInTheDocument()
    const search = page.getByLabelText('搜索部门名称或 ID')
    await search.fill('team-4999')
    await page.getByRole('treeitem', { name: /研发组4999/ }).click()
    await expect.element(page.getByRole('heading', { name: '总部 / 研发组4999' })).toBeVisible()
    await search.fill('')
    await expect.element(root).toHaveAttribute('aria-expanded', 'false')
    await toggle.click()
    await expect
      .element(page.getByRole('treeitem', { name: '研发组0 TEAM-0', exact: true }))
      .toBeVisible()
  },
)

test.skipIf(!departmentsInstalled)(
  '预览只在控件旁提示，自动定位其他部门的错误并逐项清除',
  async () => {
    const calls = connected((action) => {
      if (action === 'inspect') {
        return {
          complete: true,
          departments: [
            { externalId: '1', parentId: null, name: '总部' },
            { externalId: '2', parentId: '1', name: '研发组' },
          ],
          members: [],
          capabilities: [],
        }
      }
      if (action === 'departments') {
        return { items: [{ id: departmentId, name: '本地总部', code: 'hq' }] }
      }
      throw new Error(action)
    })
    await button('读取组织与权限').click()
    await button('添加规则').click()
    await page.getByLabelText('适用成员').click()
    await page.getByRole('option', { name: '指定外部角色' }).click()
    await page.getByRole('treeitem', { name: /研发组/ }).click()
    await page.getByLabelText('对应本地部门', { exact: true }).fill('总部')
    await page.getByRole('option', { name: /本地总部/ }).click()
    await expect.element(page.getByText('该本地部门已关联「总部」，请选择其他部门。')).toBeVisible()
    await button('预览变更').click()
    await expect.element(page.getByRole('alert')).not.toBeInTheDocument()
    await expect.element(page.getByLabelText('对应本地部门', { exact: true })).toHaveFocus()
    await button('清除对应本地部门').click()
    await button('预览变更').click()
    const external = page.getByLabelText('外部角色 ID', { exact: true })
    await expect.element(external).toHaveFocus()
    await expect.element(page.getByText('请填写外部角色 ID，最多 256 个字符。')).toBeVisible()
    await expect.element(page.getByText('请选择要授予的本地角色。')).toBeVisible()
    await external.fill('601')
    await expect
      .element(page.getByText('请填写外部角色 ID，最多 256 个字符。'))
      .not.toBeInTheDocument()
    await expect
      .element(page.getByLabelText('授予本地角色', { exact: true }))
      .toHaveAttribute('aria-invalid', 'true')
    expect(calls.some(({ action }) => action === 'preview')).toBe(false)
  },
)

test.skipIf(!departmentsInstalled)(
  '根部门失焦提示空项，修正后可预览，改动规则废弃确认凭证',
  async () => {
    const calls = connected((action) => {
      if (action === 'preview') {
        return { state: 'preview', proof: 'b'.repeat(64), summary: [] }
      }
      throw new Error(action)
    })
    const roots = page.getByLabelText('同步根部门 ID')
    await expect.element(roots).toHaveAttribute('aria-invalid', 'false')
    await roots.fill('1,')
    await page.getByLabelText('要核验的外部角色 ID').click()
    await expect.element(roots).toHaveAttribute('aria-invalid', 'true')
    await expect.element(button('读取组织与权限')).toBeDisabled()
    await button('预览变更').click()
    expect(calls).toHaveLength(0)
    await roots.fill('1')
    await expect.element(page.getByRole('alert')).not.toBeInTheDocument()
    await button('预览变更').click()
    await expect.element(button('确认同步')).toBeEnabled()
    await button('添加规则').click()
    await expect.element(button('确认同步')).not.toBeInTheDocument()
    await button('删除规则').click()
    await button('预览变更').click()
    await expect.element(button('确认同步')).toBeEnabled()
  },
)

test.skipIf(!departmentsInstalled)(
  '切换工作区保留映射和预览，成员编辑后自动定位跨区错误',
  async () => {
    const calls = connected((action) => {
      if (action === 'history') {
        return { items: [], next: null }
      }
      if (action === 'preview') {
        return { state: 'preview', proof: 'c'.repeat(64), summary: [] }
      }
      throw new Error(action)
    })
    await expect.element(workspace('组织映射')).toHaveAttribute('aria-selected', 'true')
    await expect.element(page.getByText('换绑验证器')).not.toBeInTheDocument()
    await expect
      .element(page.getByLabelText('对应本地部门', { exact: true }))
      .toHaveValue('本地总部')
    await button('预览变更').click()
    await expect.element(button('确认同步')).toBeEnabled()
    await workspace('同步记录').click()
    await expect.element(page.getByText('核对使用最近确认的映射，不会应用当前草稿。')).toBeVisible()
    await expect.element(button('确认同步')).not.toBeInTheDocument()
    await workspace('连接设置').click()
    await expect.element(page.getByText('换绑验证器')).toBeVisible()
    await workspace('组织映射').click()
    await expect.element(button('确认同步')).toBeEnabled()
    await button('添加规则').click()
    await workspace('成员管理').click()
    await expect.element(button('确认同步')).not.toBeInTheDocument()
    await button('预览变更').click()
    await expect.element(workspace('组织映射')).toHaveAttribute('aria-selected', 'true')
    await expect.element(page.getByLabelText('授予本地角色', { exact: true })).toHaveFocus()
    expect(calls.filter((call) => call.action === 'preview')).toHaveLength(1)
  },
)

test.skipIf(!departmentsInstalled)('无效 JSON 跨区保留，撤销后恢复可视化草稿', async () => {
  const calls = connected((action) => {
    if (action === 'history') {
      return { items: [], next: null }
    }
    throw new Error(action)
  })
  const roots = page.getByLabelText('同步根部门 ID')
  await roots.fill('3')
  await openJson()
  const editor = page.getByLabelText('映射 JSON')
  await editor.fill('{')
  await workspace('同步记录').click()
  await workspace('成员管理').click()
  await expect.element(workspace('连接设置')).toHaveAttribute('aria-selected', 'true')
  await expect.element(editor).toHaveValue('{')
  await expect.element(editor).toHaveFocus()
  await button('撤销本次 JSON 编辑').click()
  await expect.element(workspace('组织映射')).toHaveAttribute('aria-selected', 'true')
  await expect.element(roots).toHaveValue('3')
  expect(calls.every((item) => item.action === 'history')).toBe(true)
})
