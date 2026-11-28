import { expect, test } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

test.describe('Verluma 管理后台黄金 Smoke E2E', () => {
  test('启动时读取站名，用户页按需读取字典，保存后刷新消费页面', async ({ page }) => {
    test.skip(Boolean(process.env.E2E_BASE_URL), '仅在本地接口模拟下修改配置')
    await installMockApi(page, 'admin')
    let dictRequests = 0
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith('/api/rpc/public/dicts/getByCode')) {
        dictRequests += 1
      }
    })

    await page.goto('/system/params')
    await expect(page).toHaveTitle('Verluma 管理平台')
    expect(dictRequests).toBe(0)
    await page
      .getByRole('row', { name: /sys\.site_name/ })
      .getByRole('button', { name: '编辑' })
      .click()
    const paramDialog = page.getByRole('dialog', { name: '编辑系统参数' })
    await paramDialog.getByRole('textbox', { name: '参数值' }).fill('运营管理台')
    await paramDialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(page).toHaveTitle('运营管理台')
    await expect(page.getByRole('link', { name: /运营管理台/ })).toBeVisible()

    const usersLink = page.getByRole('link', { name: '用户管理' })
    await usersLink.click()
    await expect(page.getByRole('cell', { name: '正常使用', exact: true })).toBeVisible()
    await page.getByRole('combobox', { name: '全部状态' }).click()
    await expect(page.getByRole('option', { name: '正常使用' })).toBeVisible()
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '新建用户' }).click()
    const userDialog = page.getByRole('dialog', { name: '新建用户' })
    await expect(userDialog.getByText('正常使用', { exact: true })).toBeVisible()
    await userDialog.getByRole('button', { name: '取消' }).click()
    expect(dictRequests).toBe(1)

    await page.getByRole('link', { name: '字典管理' }).click()
    await page
      .getByRole('row', { name: /record_status/ })
      .getByRole('button', { name: '字典项' })
      .click()
    await page.getByRole('button', { name: '编辑字典项 正常使用' }).click()
    await expect(page.getByRole('textbox', { name: '值', exact: true })).toBeDisabled()
    await page.getByRole('textbox', { name: '标签' }).fill('允许登录')
    await page.getByRole('button', { name: '保存标签' }).click()
    await expect(page.getByRole('cell', { name: '允许登录', exact: true })).toBeVisible()
    await page
      .getByRole('dialog', { name: /字典项/ })
      .getByRole('button', { name: 'Close', exact: true })
      .click()
    await usersLink.click()
    await expect.poll(() => dictRequests).toBe(2)
    await expect(page.getByRole('cell', { name: '允许登录', exact: true })).toBeVisible()
  })

  test('1. 看板指标与中文界面正常渲染', async ({ page }) => {
    await installMockApi(page, 'admin')
    await page.goto('/')

    await expect(page.getByRole('heading', { name: '概览看板' })).toBeVisible()
    await expect(page.getByText('数据字典总数')).toBeVisible()
    await expect(page.getByText('系统参数配置')).toBeVisible()
    await expect(page.getByText('活跃在线会话')).toBeVisible()
    await expect(page.getByText('异步导出任务')).toBeVisible()
  })

  test('2. 黄金 CRUD 创建与 400 表单字段精准回填', async ({ page }) => {
    await installMockApi(page, 'admin')
    await page.goto('/example')

    await expect(page.getByRole('heading', { name: '黄金 CRUD 样板' })).toBeVisible()
    await page.getByTestId('example-create-btn').click()

    await page.getByPlaceholder('例如 order_status').fill('bad_code')
    await page.getByPlaceholder('例如 订单状态').fill('非法编码测试')
    await page.getByRole('button', { name: '提交创建' }).click()

    // 验证 400 issues 自动回填至编码输入框下方，且 toast 显示 traceId
    await expect(page.getByText('编码已被占用或格式不合法')).toBeVisible()
    await expect(page.getByText(/trace-e2e-400/)).toBeVisible()

    // 修正后重新提交成功
    await page.getByPlaceholder('例如 order_status').fill('order_status')
    await page.getByPlaceholder('例如 订单状态').fill('订单状态')
    await page.getByRole('button', { name: '提交创建' }).click()

    await expect(page.getByText('创建成功')).toBeVisible()
    await expect(page.getByText('订单状态')).toBeVisible()
  })

  test('3. 审计日志 Diff 抽屉展示前后值 JSON 快照', async ({ page }) => {
    await installMockApi(page, 'admin')
    await page.goto('/system/audit-logs')

    await expect(page.getByRole('tablist', { name: '审计日志分类' })).toBeVisible()
    await page.getByRole('button', { name: '查看 Diff' }).first().click()

    await expect(page.getByText('审计变更快照 Diff')).toBeVisible()
    await expect(page.getByText('变更前（Before）')).toBeVisible()
    await expect(page.getByText('变更后（After）')).toBeVisible()
  })

  test('切换菜单直接显示内容，审计日志 TraceId 在列表与详情中共享快照', async ({ page }) => {
    await installMockApi(page, 'admin')
    const transitions: string[][] = []
    await page.exposeFunction('recordViewTransition', (snapshots: string[]) => {
      transitions.push(snapshots)
    })
    await page.addInitScript(() => {
      const start = document.startViewTransition.bind(document)
      document.startViewTransition = (update) => {
        const transition = start(update)
        void transition.ready.then(
          () => {
            const snapshots = document.getAnimations().flatMap((animation) => {
              const effect = animation.effect
              return effect instanceof KeyframeEffect && effect.pseudoElement
                ? [effect.pseudoElement]
                : []
            })
            const probe = window as Window & { recordViewTransition: (names: string[]) => void }
            probe.recordViewTransition(snapshots)
          },
          () => {},
        )
        return transition
      }
    })

    await page.goto('/')
    await expect(page.getByRole('heading', { name: '概览看板' })).toBeVisible()
    await page.getByRole('link', { name: '审计日志' }).click()
    await expect(page.getByRole('tablist', { name: '审计日志分类' })).toBeVisible()
    await expect(page.locator('[data-active-route]')).toHaveCSS('animation-name', 'none')
    expect(transitions).toHaveLength(0)

    const diffButton = page.getByRole('button', { name: '查看 Diff' }).first()
    await diffButton.click()
    await expect(page.getByRole('dialog', { name: '审计变更快照 Diff' })).toBeVisible()
    const sharedTrace = 'audit-log-0195b4e2-0000-7000-8000-000000000601'
    await expect
      .poll(() => transitions)
      .toContainEqual(
        expect.arrayContaining([
          `::view-transition-old(${sharedTrace})`,
          `::view-transition-new(${sharedTrace})`,
        ]),
      )
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog', { name: '审计变更快照 Diff' })).toBeHidden()
    await expect(page.getByRole('cell', { name: 'trace-audit-001' })).toBeVisible()
    await expect(diffButton).toBeFocused()
  })

  test('4. 低权限成员隐藏 <Can /> 写入按钮并拦截 403 接口', async ({ browser }) => {
    const context = await browser.newContext({ storageState: { cookies: [], origins: [] } })
    const page = await context.newPage()
    await installMockApi(page, 'member')

    await page.goto('/sign-in')
    await page.getByRole('button', { name: /^member\b/ }).click()
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.waitForURL('**/')

    // 访问样板页：普通成员没有 dict:write，新建记录按钮必须被 <Can /> 隐藏
    await page.goto('/example')
    await expect(page.getByRole('heading', { name: '黄金 CRUD 样板' })).toBeVisible()
    await expect(page.getByTestId('example-create-btn')).toHaveCount(0)

    // 访问无权限的在线会话页：后端返回 403 并触发错误提示拦截
    await page.goto('/system/sessions')
    await expect(page.getByText('无权执行操作：session:read').first()).toBeVisible()

    await context.close()
  })

  test('5. 侧边栏整栏折叠、菜单分组折叠与弹窗/抽屉关闭后遮罩无滞留', async ({ page }) => {
    await installMockApi(page, 'admin')
    await page.goto('/example')

    const sidebar = page.locator('[data-slot="sidebar"]').first()
    await expect(sidebar).toHaveAttribute('data-state', 'expanded')

    // 1) 菜单分组点击折叠与展开
    const orgGroupTrigger = page.getByRole('button', { name: '折叠或展开组织与权限分组' })
    await expect(page.getByRole('link', { name: '用户管理' })).toBeVisible()
    await orgGroupTrigger.click()
    await expect(page.getByRole('link', { name: '用户管理' })).toBeHidden()
    await orgGroupTrigger.click()
    await expect(page.getByRole('link', { name: '用户管理' })).toBeVisible()

    // 2) 整条侧边栏收起为图标态并重新展开
    await page.keyboard.press('Control+b')
    await expect(sidebar).toHaveAttribute('data-state', 'collapsed')
    await expect(sidebar).toHaveAttribute('data-collapsible', 'icon')
    await page.keyboard.press('Control+b')
    await expect(sidebar).toHaveAttribute('data-state', 'expanded')

    // 3) 弹窗打开并关闭后，遮罩与弹层同步干净卸载
    await page.getByTestId('example-create-btn').click()
    const dialogOverlay = page.locator('[data-slot="dialog-overlay"]')
    const dialogContent = page.locator('[data-slot="dialog-content"]')
    await expect(dialogOverlay).toBeVisible()
    await expect(dialogContent).toBeVisible()
    await dialogContent.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(dialogContent).toHaveCount(0)
    await expect(dialogOverlay).toHaveCount(0)

    // 4) 抽屉打开并关闭后，抽屉与遮罩都退出可见状态
    await page.goto('/system/audit-logs')
    await page.getByRole('button', { name: '查看 Diff' }).first().click()
    const sheetOverlay = page.locator('[data-slot="sheet-overlay"]')
    const sheetContent = page.locator('[data-slot="sheet-content"]')
    await expect(sheetOverlay).toBeVisible()
    await expect(sheetContent).toBeVisible()
    await sheetContent.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(sheetContent).toBeHidden()
    await expect(sheetOverlay).toBeHidden()
  })

  test('侧边栏菜单在实际导航时才请求目标页数据', async ({ page }) => {
    await installMockApi(page, 'admin')
    await page.clock.install()
    let listRequests = 0
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith('/api/rpc/admin/users/list')) {
        listRequests += 1
      }
    })

    await page.goto('/system/params')
    const sidebar = page.locator('[data-slot="sidebar"]').first()
    const usersLink = sidebar.getByRole('link', { name: '用户管理' })

    await usersLink.hover()
    await page.clock.runFor(100)
    expect(listRequests).toBe(0)

    await page.locator('[data-sidebar="trigger"]').click()
    await expect(sidebar).toHaveAttribute('data-state', 'collapsed')
    await usersLink.hover()
    await usersLink.focus()
    await page.clock.runFor(100)
    expect(listRequests).toBe(0)

    await usersLink.press('Enter')
    await expect(page).toHaveURL(/\/system\/users$/)
    await expect.poll(() => listRequests).toBeGreaterThan(0)
  })

  test('6. 多标签页 TabBar 切换、刷新与关闭流程', async ({ page }) => {
    await installMockApi(page, 'admin')
    await page.goto('/system/audit-logs')

    const tabList = page.getByRole('tablist', { name: '已打开页面标签' })
    await expect(tabList.getByRole('tab', { name: /概览看板/ })).toBeVisible()
    await expect(tabList.getByRole('tab', { name: /审计日志/ })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    const loginLogs = page.getByRole('tab', { name: '登录日志' })
    await loginLogs.click()
    await expect(loginLogs).toHaveAttribute('aria-selected', 'true')

    // 通过侧边栏打开新页面，验证自动新增并激活标签
    await page.getByRole('link', { name: '黄金 CRUD 样板' }).click()
    await expect(page.getByTestId('example-create-btn')).toBeVisible()
    await expect(tabList.getByRole('tab', { name: /黄金 CRUD 样板/ })).toHaveAttribute(
      'aria-selected',
      'true',
    )

    // 点击标签页切回审计日志
    await tabList.getByRole('tab', { name: /审计日志/ }).click()
    await expect(loginLogs).toHaveAttribute('aria-selected', 'true')
    await expect(tabList.getByRole('tab', { name: /审计日志/ })).toHaveAttribute(
      'aria-selected',
      'true',
    )

    // 点击刷新当前标签页按钮
    await page.getByRole('button', { name: '刷新当前标签页' }).click()
    await expect(page.getByRole('tab', { name: '操作日志' })).toHaveAttribute(
      'aria-selected',
      'true',
    )

    // 关闭黄金 CRUD 样板标签页
    await page.getByRole('button', { name: '关闭黄金 CRUD 样板标签' }).click()
    await expect(tabList.getByRole('tab', { name: /黄金 CRUD 样板/ })).toHaveCount(0)
  })
})
