import '@/styles/index.css'

import { SidebarProvider } from '@/components/ui/sidebar'
import { TooltipProvider } from '@/components/ui/tooltip'
import { LayoutProvider } from '@/context/layout-provider'
import { ThemeProvider } from '@/context/theme-provider'
import { appHotkeys } from '@/lib/app-hotkeys'
import { orpc } from '@/lib/orpc'
import { useAuthStore } from '@/stores/auth-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { AppHotkeysProvider } from '@tanstack/react-hotkeys'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test, vi } from 'vitest'
import { page } from 'vitest/browser'

import { SettingsModal } from './index'

const { listPasskeys, supportsPasskeys } = vi.hoisted(() => ({
  listPasskeys: vi.fn<() => Promise<never[]>>(() => Promise.resolve([])),
  supportsPasskeys: vi.fn<() => boolean>(() => false),
}))

vi.mock('@/lib/auth-client', () => ({
  authClient: {
    useListPasskeys: function useListPasskeys() {
      return useQuery({ queryKey: ['passkeys'], queryFn: listPasskeys })
    },
    passkey: {
      addPasskey: vi.fn<() => Promise<unknown>>(),
      deletePasskey: vi.fn<() => Promise<unknown>>(),
    },
    twoFactor: {
      enable: vi.fn<() => Promise<unknown>>(),
      verifyTotp: vi.fn<() => Promise<unknown>>(),
      disable: vi.fn<() => Promise<unknown>>(),
    },
  },
  supportsPasskeys,
}))

function renderSettingsModal(
  initialSection?: 'appearance' | 'layout' | 'tables' | 'access' | 'security',
  factors?: { twoFactorAvailable?: boolean; twoFactorEnabled?: boolean },
) {
  const previousAuth = useAuthStore.getState().auth
  useAuthStore.setState({
    auth: {
      ...previousAuth,
      user: {
        id: '01950000-0000-7000-8000-000000000001',
        name: '周沪琪',
        username: 'huqi',
        image: null,
        departmentName: '产品研发部',
        roles: ['超级管理员'],
        permissions: ['user:read', 'role:read'],
        isSuperAdmin: true,
        mustChangePassword: false,
        twoFactorEnabled: false,
        ...factors,
      },
    },
  })

  useSettingsModalStore.getState().reset()
  useSettingsModalStore.getState().openSettings(initialSection ?? 'appearance')

  const queryClient = new QueryClient()
  const sessionsQueryKey = orpc.auth.listSessions.queryOptions().queryKey
  queryClient.setQueryDefaults(sessionsQueryKey, { staleTime: Infinity })
  queryClient.setQueryData(sessionsQueryKey, { items: [] })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)

  onTestFinished(() => {
    root.unmount()
    queryClient.clear()
    host.remove()
    useAuthStore.setState({ auth: previousAuth })
    useSettingsModalStore.getState().reset()
    window.localStorage.removeItem('layout_table_scroll')
    window.localStorage.removeItem('layout_content_padding')
    window.localStorage.removeItem('layout_settings_modal_style')
    window.localStorage.removeItem('verluma-ui-theme')
  })

  flushSync(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <TooltipProvider>
            <LayoutProvider>
              <SidebarProvider>
                <AppHotkeysProvider appHotkeys={appHotkeys}>
                  <SettingsModal />
                </AppHotkeysProvider>
              </SidebarProvider>
            </LayoutProvider>
          </TooltipProvider>
        </ThemeProvider>
      </QueryClientProvider>,
    )
  })

  return { host, queryClient }
}

test.for([{}, { twoFactorAvailable: false, twoFactorEnabled: true }])(
  '未开放两步验证时，账号安全和跨分类搜索均隐藏绑定及恢复码入口 %j',
  async (factors) => {
    renderSettingsModal('security', factors)
    const dialog = page.getByRole('dialog', { name: '设置' })
    await expect.element(dialog.getByRole('button', { name: '修改密码' })).toBeVisible()
    expect(dialog.getByRole('button', { name: /两步验证|重新生成恢复码/ }).elements()).toHaveLength(
      0,
    )
    expect(dialog.getByText(/2FA|备用恢复码/).elements()).toHaveLength(0)
    await dialog.getByRole('textbox', { name: '搜索设置' }).fill('动态验证码')
    await expect.element(dialog.getByText(/未找到相关设置/)).toBeVisible()
  },
)

test('磨砂玻璃设置弹窗支持双栏分类导航、历史前后退、透视预览和跨分类搜索', async () => {
  renderSettingsModal('appearance', { twoFactorAvailable: true })

  const dialog = page.getByRole('dialog', { name: '设置' })
  await expect.element(dialog).toBeVisible()

  const windowEl = document.querySelector('[data-slot="settings-glass-window"]')!
  expect(windowEl).toHaveAttribute('data-settings-style', 'shadcn')
  expect(getComputedStyle(windowEl).backdropFilter).toBe('none')
  // 打开后键盘焦点应落入弹窗内部，而不是残留在背景页控件上
  await expect.poll(() => windowEl.contains(document.activeElement)).toBe(true)

  // 切换为磨砂玻璃风格后应启用毛玻璃，再切回经典 shadcn 关闭模糊
  const styleGroup = dialog.getByRole('group', { name: '设置窗口风格' })
  await styleGroup.getByRole('button', { name: '磨砂玻璃' }).click()
  await expect.poll(() => windowEl.getAttribute('data-settings-style')).toBe('frosted')
  expect(getComputedStyle(windowEl).backdropFilter).toContain('blur(')
  await styleGroup.getByRole('button', { name: '经典 shadcn' }).click()
  await expect.poll(() => windowEl.getAttribute('data-settings-style')).toBe('shadcn')
  expect(getComputedStyle(windowEl).backdropFilter).toBe('none')

  // 账号概览与分类导航切换
  const nav = dialog.getByRole('navigation', { name: '设置分类' })
  await nav.getByRole('button', { name: '数据表格' }).click()
  await expect.element(dialog.getByRole('heading', { name: '数据表格', level: 2 })).toBeVisible()

  // 双列可视化卡片切换表格滚动方式
  const pageScrollBtn = dialog.getByRole('button', { name: /页面滚动/ })
  await pageScrollBtn.click()
  await expect.element(pageScrollBtn).toHaveAttribute('aria-pressed', 'true')

  // 历史回退与前进按钮联动
  const backBtn = dialog.getByRole('button', { name: '上一分组' })
  const forwardBtn = dialog.getByRole('button', { name: '下一分组' })
  await backBtn.click()
  await expect.element(dialog.getByRole('heading', { name: '界面外观', level: 2 })).toBeVisible()
  await forwardBtn.click()
  await expect.element(dialog.getByRole('heading', { name: '数据表格', level: 2 })).toBeVisible()

  // 透视按钮按下时给窗口挂 data-peeking="true"，保持居中不偏移，且支持 window blur 兜底释放
  const beforeRect = windowEl.getBoundingClientRect()
  const beforeCenterX = beforeRect.left + beforeRect.width / 2
  const beforeCenterY = beforeRect.top + beforeRect.height / 2
  const peekBtn = dialog.getByRole('button', { name: '按住透视背景页面' }).element()
  peekBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
  await expect.poll(() => windowEl.getAttribute('data-peeking')).toBe('true')
  const peekRect = windowEl.getBoundingClientRect()
  expect(Math.abs(peekRect.left + peekRect.width / 2 - beforeCenterX)).toBeLessThanOrEqual(2)
  expect(Math.abs(peekRect.top + peekRect.height / 2 - beforeCenterY)).toBeLessThanOrEqual(2)
  window.dispatchEvent(new Event('blur'))
  await expect.poll(() => windowEl.getAttribute('data-peeking')).toBeNull()

  // 跨分类搜索与 Escape 仅清空搜索
  const search = dialog.getByRole('textbox', { name: '搜索设置' })
  await search.fill('动态验证码')
  await expect.element(dialog.getByRole('heading', { name: '搜索结果', level: 2 })).toBeVisible()
  await dialog.getByRole('button', { name: '开启两步验证' }).click()
  const enroll = page.getByRole('dialog', { name: '开启两步验证' })
  await expect.element(enroll.getByLabelText('当前密码', { exact: true })).toBeVisible()
  await enroll.getByRole('button', { name: '取消' }).click()

  await search.fill('')
  await expect.element(dialog.getByRole('heading', { name: '数据表格', level: 2 })).toBeVisible()
})

test.for([1024, 360])('通行密钥空列表加载前后保持高度（%i px）', async (width) => {
  await page.viewport(width, 720)
  const response = Promise.withResolvers<never[]>()
  listPasskeys.mockReturnValueOnce(response.promise)
  supportsPasskeys.mockReturnValue(true)
  onTestFinished(() => {
    listPasskeys.mockReset()
    supportsPasskeys.mockReset()
    return page.viewport(1024, 720)
  })
  renderSettingsModal()

  const dialog = page.getByRole('dialog', { name: '设置' })
  if (width === 360) {
    await dialog.getByRole('combobox', { name: '设置分类' }).selectOptions('security')
  } else {
    await dialog
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: '账号安全' })
      .click()
  }

  await expect.element(dialog.getByText('正在加载通行密钥…')).toBeVisible()
  const passkeyTitle = dialog.getByText('通行密钥', { exact: true }).element()
  const changePassword = dialog.getByRole('button', { name: '修改密码' }).element()
  const getDistance = () =>
    changePassword.getBoundingClientRect().top - passkeyTitle.getBoundingClientRect().top
  const loadingDistance = getDistance()

  response.resolve([])
  await expect.element(dialog.getByText('尚未添加通行密钥。')).toBeVisible()
  await expect.element(dialog.getByRole('button', { name: '添加通行密钥' })).toBeVisible()
  expect(getDistance()).toBe(loadingDistance)
})

test('桌面端支持拖拽顶栏移动窗口、拖拽边缘缩放以及双击顶栏还原', async () => {
  renderSettingsModal('appearance')

  const windowEl = document.querySelector<HTMLElement>('[data-slot="settings-glass-window"]')!
  const dragHandle = document.querySelector<HTMLElement>('[data-slot="settings-drag-handle"]')!
  const seHandle = document.querySelector<HTMLElement>('[data-resize-edge="se"]')!

  // 等待入场 zoom-in-95 动画结束后再读取初始布局尺寸
  await expect
    .poll(() => Math.round(windowEl.getBoundingClientRect().width))
    .toBe(windowEl.offsetWidth)
  const initialRect = windowEl.getBoundingClientRect()
  const dragX = initialRect.left + initialRect.width / 2
  const dragY = initialRect.top + 20

  // 拖拽顶栏向右下方移动
  dragHandle.dispatchEvent(
    new PointerEvent('pointerdown', {
      bubbles: true,
      button: 0,
      pointerId: 1,
      clientX: dragX,
      clientY: dragY,
    }),
  )
  window.dispatchEvent(
    new PointerEvent('pointermove', {
      bubbles: true,
      pointerId: 1,
      clientX: dragX + 60,
      clientY: dragY + 40,
    }),
  )
  window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }))

  await expect
    .poll(() => Math.round(windowEl.getBoundingClientRect().left))
    .toBe(Math.round(initialRect.left + 60))
  expect(Math.round(windowEl.getBoundingClientRect().top)).toBe(Math.round(initialRect.top + 40))

  // 从东南角缩小尺寸
  const movedRect = windowEl.getBoundingClientRect()
  seHandle.dispatchEvent(
    new PointerEvent('pointerdown', {
      bubbles: true,
      button: 0,
      pointerId: 2,
      clientX: movedRect.right,
      clientY: movedRect.bottom,
    }),
  )
  window.dispatchEvent(
    new PointerEvent('pointermove', {
      bubbles: true,
      pointerId: 2,
      clientX: movedRect.right - 80,
      clientY: movedRect.bottom - 60,
    }),
  )
  window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 2 }))

  await expect
    .poll(() => Math.round(windowEl.getBoundingClientRect().width))
    .toBe(Math.round(movedRect.width - 80))
  expect(Math.round(windowEl.getBoundingClientRect().height)).toBe(
    Math.round(movedRect.height - 60),
  )

  // 双击顶栏还原默认居中尺寸
  dragHandle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
  await expect
    .poll(() => Math.round(windowEl.getBoundingClientRect().width))
    .toBe(Math.round(initialRect.width))
})

test('设置头像使用实际编码字节显示体积、切换质量、保存并恢复默认', async () => {
  renderSettingsModal()
  const original = window.fetch.bind(window)
  const uploadedImageUrl = new URL('/api/avatars/me/test', location.origin).href
  const upload = Promise.withResolvers<void>()
  const download = Promise.withResolvers<void>()
  let uploaded: File | null = null
  const fetcher = vi.spyOn(window, 'fetch').mockImplementation(async (url, init) => {
    const path = url instanceof Request ? url.url : String(url)
    const user = useAuthStore.getState().auth.user
    if (path.includes('/auth/updateProfile')) {
      const part = init?.body instanceof FormData ? init.body.get('0') : null
      uploaded = part instanceof File ? part : null
      if (uploaded) {
        await upload.promise
      }
      return Response.json({
        json: { ...user, image: uploaded ? uploadedImageUrl : null },
      })
    }
    if (path.includes('/auth/me')) {
      return Response.json({
        json: {
          user: { ...user, image: uploaded ? uploadedImageUrl : null },
          department: null,
          roles: [],
          permissions: [],
          isSuperAdmin: true,
        },
      })
    }
    if (path === uploadedImageUrl && uploaded) {
      await download.promise
      return new Response(uploaded)
    }
    return original(url, init)
  })
  onTestFinished(() => {
    fetcher.mockRestore()
  })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('编辑头像').first().click()
  // 生成不依赖默认头像素材的 512 像素测试图，原尺寸验证无损路径。
  await expect.element(button('右转')).toBeVisible()
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 512
  const ctx = canvas.getContext('2d')!
  const gradient = ctx.createLinearGradient(0, 0, 512, 512)
  gradient.addColorStop(0, '#10a2e1')
  gradient.addColorStop(1, '#df001a')
  ctx.fillStyle = gradient
  ctx.fillRect(0, 0, 512, 512)
  const expected = ctx.getImageData(0, 0, 512, 512).data
  const file = await new Promise<Blob>((resolve) => canvas.toBlob((blob) => resolve(blob!)))
  const transfer = new DataTransfer()
  transfer.items.add(new File([file], 'avatar.png', { type: 'image/png' }))
  page
    .getByRole('dialog', { name: '编辑头像' })
    .element()
    .dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer }))
  await expect.element(page.getByText('512 × 512', { exact: true })).toBeVisible()
  await button('右转').click()
  await button('撤销').click()
  await button('下一步').click()
  const dialog = page.getByRole('dialog', { name: '保存头像' })
  const preview = dialog.getByRole('img', { name: '实际显示效果' })
  await expect.element(preview).toBeVisible()
  const read = async () =>
    new Uint8Array(await (await fetch(preview.element().getAttribute('src')!)).arrayBuffer())
  const lossless = await read()
  expect(new TextDecoder().decode(lossless.slice(12, 16))).toBe('VP8L')
  const image = await createImageBitmap(new Blob([lossless]))
  expect([image.width, image.height]).toEqual([512, 512])
  ctx.drawImage(image, 0, 0)
  image.close()
  const decoded = ctx.getImageData(0, 0, 512, 512).data
  expect(decoded.every((v, i) => v === expected[i])).toBe(true)
  await button('自定义').click()
  await expect.element(preview).toBeVisible()
  const previous = preview.element().getAttribute('src')
  const slider = dialog.getByRole('group', { name: '质量' })
  await slider.click()
  await expect.poll(() => preview.elements()[0]?.getAttribute('src') ?? previous).not.toBe(previous)
  const bytes = await read()
  expect(new TextDecoder().decode(bytes.slice(12, 16))).toBe('VP8 ')
  await expect.element(dialog.getByText((bytes.length / 1024).toFixed(1) + ' KiB')).toBeVisible()
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  const displayed = () => button('编辑头像').first().element().querySelector('img')?.src
  await expect.element(dialog).not.toBeInTheDocument()
  await expect.poll(displayed).toMatch(/^blob:/)
  const local = displayed()!
  expect(new Uint8Array(await (await fetch(local)).arrayBuffer())).toEqual(bytes)
  upload.resolve()
  await expect.poll(() => useAuthStore.getState().auth.user?.image).toBe(uploadedImageUrl)
  expect(displayed()).toBe(local)
  download.resolve()
  await expect.poll(displayed).not.toBe(local)
  await expect.poll(displayed).toMatch(/^blob:/)
  expect(new Uint8Array(await (await fetch(displayed()!)).arrayBuffer())).toEqual(bytes)
  await button('编辑头像').first().click()
  await button('恢复默认头像').click()
  await page
    .getByRole('dialog', { name: '恢复默认头像' })
    .getByRole('button', { name: '保存' })
    .click()
  await expect.poll(() => useAuthStore.getState().auth.user?.image).toBeNull()
})

test('头像上传失败撤回预览，退出后的迟到回执不再生效', async () => {
  const { queryClient } = renderSettingsModal()
  const { saveAvatar } = await import('./avatar/save')
  const user = useAuthStore.getState().auth.user!
  const image = await (await fetch('/images/avatar.jpg')).blob()
  const response = Promise.withResolvers<Response>()
  const fetcher = vi
    .spyOn(window, 'fetch')
    .mockRejectedValueOnce(new Error('上传失败'))
    .mockReturnValueOnce(response.promise)
  const revoke = vi.spyOn(URL, 'revokeObjectURL')
  onTestFinished(() => {
    fetcher.mockRestore()
    revoke.mockRestore()
  })
  const failed = saveAvatar(queryClient, user.id, image)
  const local = useAuthStore.getState().auth.pendingAvatar?.src
  expect(local).toMatch(/^blob:/)
  await failed
  expect(useAuthStore.getState().auth.pendingAvatar).toBeUndefined()
  expect(useAuthStore.getState().auth.user).toEqual(user)
  expect(revoke).toHaveBeenCalledWith(local)
  const late = saveAvatar(queryClient, user.id, image)
  const second = useAuthStore.getState().auth.pendingAvatar?.src
  useAuthStore.getState().auth.reset()
  response.resolve(Response.json({ json: { ...user, image: '/api/avatars/me/late' } }))
  await late
  expect(useAuthStore.getState().auth.user).toBeNull()
  expect(useAuthStore.getState().auth.avatarPreview).toBeUndefined()
  expect(revoke).toHaveBeenCalledWith(second)
})
