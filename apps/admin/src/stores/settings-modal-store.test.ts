import { beforeEach, describe, expect, it } from 'vitest'

import { useSettingsModalStore } from './settings-modal-store'

describe('设置弹窗状态管理', () => {
  beforeEach(() => {
    useSettingsModalStore.getState().reset()
  })

  it('打开指定分组时初始化历史栈，并支持分组切换与前后退', () => {
    const store = useSettingsModalStore.getState()
    store.openSettings('layout')

    expect(useSettingsModalStore.getState()).toMatchObject({
      open: true,
      section: 'layout',
      history: ['layout'],
      historyIndex: 0,
    })

    store.selectSection('tables')
    store.selectSection('security')
    expect(useSettingsModalStore.getState()).toMatchObject({
      section: 'security',
      history: ['layout', 'tables', 'security'],
      historyIndex: 2,
    })

    store.goBack()
    expect(useSettingsModalStore.getState().section).toBe('tables')

    // 回退后选择新分组应截断前进分支
    store.selectSection('access')
    expect(useSettingsModalStore.getState()).toMatchObject({
      section: 'access',
      history: ['layout', 'tables', 'access'],
      historyIndex: 2,
    })

    store.goBack()
    store.goForward()
    expect(useSettingsModalStore.getState().section).toBe('access')
  })

  it('重复选择当前分组或越界前后退时保持状态不变', () => {
    const store = useSettingsModalStore.getState()
    store.openSettings('appearance')
    store.selectSection('appearance')
    store.goBack()
    store.goForward()

    expect(useSettingsModalStore.getState()).toMatchObject({
      section: 'appearance',
      history: ['appearance'],
      historyIndex: 0,
    })
  })

  it('关闭后重新打开保留上次分组并重置历史栈，退出登录时完全重置', () => {
    const store = useSettingsModalStore.getState()
    store.openSettings('profile')
    store.selectSection('security')
    store.closeSettings()
    expect(useSettingsModalStore.getState().open).toBe(false)

    store.openSettings()
    expect(useSettingsModalStore.getState()).toMatchObject({
      open: true,
      section: 'security',
      history: ['security'],
      historyIndex: 0,
    })

    store.reset()
    expect(useSettingsModalStore.getState()).toMatchObject({
      open: false,
      section: 'appearance',
      history: ['appearance'],
      historyIndex: 0,
    })
  })
})
