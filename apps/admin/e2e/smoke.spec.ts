import { expect, test, type Request } from '@playwright/test'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

test.describe('Verluma 管理后台黄金 Smoke E2E', () => {
  test('启动时读取站名，用户页按需读取字典，保存后刷新消费页面', async ({ page }) => {
    test.skip(Boolean(process.env.E2E_BASE_URL), '仅在本地接口模拟下修改配置')
    await installMockApi(page, 'admin')
    await page.route('**/api/rpc/admin/auth/me', (route) =>
      route.fulfill({
        json: {
          json: { ...ADMIN_PROFILE, permissions: [...ADMIN_PROFILE.permissions, 'user:write'] },
        },
      }),
    )
    const dictRequestPath = '/api/rpc/public/dicts/getByCode'
    function isRecordStatusRequest(request: Request) {
      if (
        request.method() !== 'POST' ||
        !new URL(request.url()).pathname.endsWith(dictRequestPath)
      ) {
        return false
      }
      const body = request.postDataJSON() as { json?: { code?: string } } | null
      return body?.json?.code === 'record_status'
    }
    let dictRequests = 0
    let successfulStatusRequests = 0
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith(dictRequestPath)) {
        dictRequests += 1
      }
    })
    page.on('requestfinished', (request) => {
      if (isRecordStatusRequest(request) && request.existingResponse()?.ok()) {
        successfulStatusRequests += 1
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
    await page.getByRole('button', { name: '筛选', exact: true }).click()
    await page.getByRole('combobox', { name: '全部状态' }).click()
    await expect(page.getByRole('option', { name: '正常使用' })).toBeVisible()
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '完成', exact: true }).click()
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
    const dictDrawer = page.getByRole('dialog', { name: '字典项 · 通用启停状态' })
    const statusRow = dictDrawer.getByRole('row').filter({
      has: page.getByRole('cell', { name: 'active', exact: true }),
    })
    await expect(statusRow.getByRole('cell', { name: '正常使用', exact: true })).toBeVisible()
    await statusRow.getByRole('button', { name: '编辑字典项' }).click()
    await expect(dictDrawer.getByRole('textbox', { name: '值', exact: true })).toBeDisabled()
    await dictDrawer.getByRole('textbox', { name: '标签' }).fill('允许登录')
    expect(dictRequests).toBe(1)
    const refreshedDict = page.waitForEvent(
      'requestfinished',
      (request) => isRecordStatusRequest(request) && request.existingResponse()?.ok() === true,
    )
    await dictDrawer.getByRole('button', { name: '保存标签' }).click()
    await expect(statusRow.getByRole('cell', { name: '允许登录', exact: true })).toBeVisible()
    await dictDrawer.getByRole('button', { name: '关闭', exact: true }).click()
    await usersLink.click()
    const response = (await refreshedDict).existingResponse()
    expect(await response?.json()).toMatchObject({
      json: { code: 'record_status', items: [{ value: 'active', label: '允许登录' }] },
    })
    await expect(page.getByRole('cell', { name: '允许登录', exact: true })).toBeVisible()
    // 路由切回时可能取消一次预取，只统计完整且成功的同一字典请求。
    await expect.poll(() => successfulStatusRequests).toBe(2)
  })

  test('1. 看板指标与中文界面正常渲染', async ({ page }) => {
    await installMockApi(page, 'admin')
    await page.goto('/')

    const trendCard = page.locator('[data-slot="card"]').filter({
      has: page.getByText('数据范围内操作趋势', { exact: true }),
    })
    await expect(trendCard.getByRole('button', { name: '近 30 天' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await expect(page.getByRole('heading', { name: '概览看板' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '刷新概览数据' })).toHaveCount(0)
    const metrics = [
      { label: '活跃用户', mockValue: /124\s*人/, realValue: /[\d,]+\s*人/ },
      { label: '管理操作', mockValue: /76\s*次/, realValue: /[\d,]+\s*次/ },
      { label: '登录成功率', mockValue: /96\.5%/, realValue: /\d+(\.\d+)?%/ },
      { label: '异步任务健康度', mockValue: /98\.7%/, realValue: /\d+(\.\d+)?%/ },
    ]
    await Promise.all(
      metrics.map(({ label, mockValue, realValue }) => {
        const card = page.locator('[data-slot="card"]').filter({
          has: page.getByText(label, { exact: true }),
        })
        const value = process.env.E2E_BASE_URL ? realValue : mockValue
        const displayedValue = card.locator('p').filter({ hasText: value })
        return expect(displayedValue).toBeVisible()
      }),
    )
    if (!process.env.E2E_BASE_URL) {
      const activities = page.getByRole('listitem').filter({ hasText: /更新字典|发布字典/ })
      await expect(activities).toHaveCount(2)
      await expect(activities.first()).toContainText('发布字典')
    }

    const last7Days = trendCard.getByRole('button', { name: '近 7 天' })
    await last7Days.click()
    await expect(last7Days).toHaveAttribute('aria-pressed', 'true')
  })

  test('2. 黄金 CRUD 创建与 400 表单字段精准回填', async ({ page }) => {
    await installMockApi(page, 'admin')
    await page.goto('/example')

    await expect(page.getByRole('columnheader', { name: '编码' })).toBeVisible()
    await page.getByRole('button', { name: '新建记录' }).click()

    const createDialog = page.getByRole('dialog', { name: '新建样板记录' })
    const codeInput = createDialog.getByRole('textbox', { name: '编码' })
    const nameInput = createDialog.getByRole('textbox', { name: '名称' })
    const submit = createDialog.getByRole('button', { name: '提交创建' })
    await codeInput.fill('bad_code')
    await nameInput.fill('非法编码测试')
    await submit.click()

    // 验证 400 issues 自动回填至编码输入框下方，且 toast 显示 traceId
    await expect(codeInput).toHaveAttribute('aria-invalid', 'true')
    await expect(codeInput).toHaveAccessibleDescription('编码已被占用或格式不合法')
    await expect(page.getByText(/trace-e2e-400/)).toBeVisible()

    // 修正后重新提交成功
    await codeInput.fill('order_status')
    await nameInput.fill('订单状态')
    await submit.click()

    await expect(createDialog).toBeHidden()
    await expect(page.getByText('创建成功')).toBeVisible()
    const createdRow = page.getByRole('row').filter({
      has: page.getByRole('cell', { name: 'order_status', exact: true }),
    })
    await expect(createdRow.getByRole('cell', { name: '订单状态', exact: true })).toBeVisible()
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
    await expect(page.getByRole('button', { name: '近 30 天' })).toBeVisible()
    await page.getByRole('link', { name: '审计日志' }).click()
    await expect(page.getByRole('tablist', { name: '审计日志分类' })).toBeVisible()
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

  test('4. 低权限成员隐藏写入按钮并拒绝直达在线会话页', async ({ browser }) => {
    const context = await browser.newContext({ storageState: { cookies: [], origins: [] } })
    const page = await context.newPage()
    await installMockApi(page, 'member')

    await page.goto('/sign-in')
    await page.getByRole('button', { name: /^member\b/ }).click()
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.waitForURL('**/')

    // 访问样板页：普通成员没有 dict:write，新建记录按钮必须被 <Can /> 隐藏
    await page.goto('/example')
    await expect(page.getByRole('columnheader', { name: '编码' })).toBeVisible()
    await expect(page.getByRole('button', { name: '新建记录' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '删除' })).toHaveCount(0)

    // 路由守卫在无权用户触发会话请求前跳转到 403。
    let sessionRequests = 0
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith('/api/rpc/admin/sessions/list')) {
        sessionRequests += 1
      }
    })
    await page.goto('/system/sessions')
    await expect(page).toHaveURL(/\/403$/)
    await expect(page.getByRole('heading', { name: '403' })).toBeVisible()
    await expect(page.getByText('无权访问当前页面')).toBeVisible()
    expect(sessionRequests).toBe(0)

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
    await dialogContent.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(dialogContent).toHaveCount(0)
    await expect(dialogOverlay).toHaveCount(0)

    // 4) 抽屉打开并关闭后，抽屉与遮罩都退出可见状态
    await page.goto('/system/audit-logs')
    await page.getByRole('button', { name: '查看 Diff' }).first().click()
    const sheetOverlay = page.locator('[data-slot="sheet-overlay"]')
    const sheetContent = page.locator('[data-slot="sheet-content"]')
    await expect(sheetOverlay).toBeVisible()
    await expect(sheetContent).toBeVisible()
    await sheetContent.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(sheetContent).toBeHidden()
    await expect(sheetOverlay).toBeHidden()
  })

  test('拖拽调整侧边栏宽度，点击折叠和刷新后仍保留宽度', async ({ page }) => {
    await installMockApi(page, 'admin')
    await page.goto('/')

    const sidebar = page.locator('[data-slot="sidebar"]').first()
    const panel = sidebar.locator('[data-slot="sidebar-container"]')
    const gap = sidebar.locator('[data-slot="sidebar-gap"]')
    const rail = sidebar.locator('[data-sidebar="rail"]')
    const initialWidth = (await panel.boundingBox())!.width
    const { x, y, width } = (await rail.boundingBox())!
    const startX = x + width / 2 + 1
    const startY = y + 24

    await page.mouse.move(startX, startY)
    await expect(page.locator('[data-sidebar="rail"]:hover')).toHaveCount(1)
    await page.mouse.down()
    await page.mouse.move(startX + 80, startY, { steps: 4 })
    await expect(panel).toHaveCSS('transition-property', 'none')
    await expect(panel).toHaveCSS('width', `${initialWidth + 80}px`)
    await expect(gap).toHaveCSS('width', `${initialWidth + 80}px`)
    await page.mouse.up()
    await expect(sidebar).toHaveAttribute('data-state', 'expanded')

    await rail.click()
    await expect(sidebar).toHaveAttribute('data-state', 'collapsed')
    await page.keyboard.press('Control+b')
    await expect(sidebar).toHaveAttribute('data-state', 'expanded')
    await expect(panel).toHaveCSS('width', `${initialWidth + 80}px`)

    await page.reload()
    await expect(panel).toHaveCSS('width', `${initialWidth + 80}px`)

    const resizedRail = (await rail.boundingBox())!
    const resizedX = resizedRail.x + resizedRail.width / 2
    await page.mouse.move(resizedX, startY)
    await page.mouse.down()
    await page.mouse.move(resizedX - 140, startY)
    await expect(panel).toHaveCSS('width', '200px')
    await expect(sidebar).toHaveAttribute('data-state', 'expanded')
    await page.mouse.move(resizedX - 170, startY)
    await expect(sidebar).toHaveAttribute('data-state', 'collapsed')
    await page.mouse.up()
    await expect(sidebar).toHaveAttribute('data-state', 'collapsed')
    await page.reload()
    await expect(sidebar).toHaveAttribute('data-state', 'collapsed')
    await rail.click()
    await expect(panel).toHaveCSS('width', `${initialWidth + 80}px`)

    await page.setViewportSize({ width: 700, height: 720 })
    await page.locator('[data-sidebar="trigger"]').click()
    const mobileSidebar = page.locator('[data-sidebar="sidebar"][data-mobile="true"]')
    await expect(mobileSidebar).toBeVisible()
    await expect(mobileSidebar).toHaveCSS('--sidebar-width', '18rem')
    await expect(rail).toBeHidden()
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
    const examplesGroup = page.getByRole('button', { name: '折叠或展开示例分组' })
    if ((await examplesGroup.getAttribute('aria-expanded')) === 'false') {
      await examplesGroup.click()
    }
    await page.getByRole('button', { name: '表格示例', exact: true }).click()
    await page.getByRole('link', { name: '黄金 CRUD 样板' }).click()
    await expect(page.getByTestId('example-create-btn')).toBeVisible()
    const watermark = page.locator('body > [data-slot="security-watermark"]')
    await expect(watermark).toBeVisible()
    await expect(watermark).toHaveCSS('position', 'fixed')
    await expect(watermark).toHaveCSS('z-index', '60')
    await expect(watermark).toHaveCSS('pointer-events', 'none')
    expect(await watermark.evaluate((host) => host.shadowRoot)).toBeNull()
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
