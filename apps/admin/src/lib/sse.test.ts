import { beginSignOut, endSignOut, useAuthStore } from '@/stores/auth-store'
import { QueryClient, type QueryKey } from '@tanstack/react-query'
import { toast } from 'sonner'
import { afterEach, expect, test, vi } from 'vitest'

import { orpc } from './orpc'
import { subscribeStreamRecovery } from './sse'

function setUser(id: string) {
  useAuthStore.setState(({ auth }) => ({
    auth: {
      ...auth,
      user: {
        id,
        username: id,
        name: id,
        avatarUrl: null,
        departmentName: null,
        dataScope: 'ALL',
        roles: [],
        permissions: [],
        isSuperAdmin: false,
        mustChangePassword: false,
        twoFactorEnabled: false,
      },
    },
  }))
}

afterEach(() => {
  endSignOut()
  useAuthStore.getState().auth.reset()
})

function setup() {
  setUser('first')
  const source = Object.assign(new EventTarget(), { close: vi.fn<() => void>() })
  const client = new QueryClient()
  const keys: QueryKey[] = [
    orpc.notices.list.queryKey({ input: {} }),
    orpc.notifications.listNotices.key(),
    orpc.notifications.unreadSummary.queryKey(),
    orpc.notifications.list.key(),
  ]
  for (const key of keys) {
    client.setQueryData(key, 0)
  }
  const unsubscribe = subscribeStreamRecovery(source, client, 'first')
  const emit = (event: 'open' | 'error') => source.dispatchEvent(new Event(event))
  return { source, client, keys, unsubscribe, emit }
}

test('首次连接不刷新，重连后只补刷一次公告与个人消息，不补弹提示', () => {
  const { client, keys, emit, unsubscribe } = setup()
  using info = vi.spyOn(toast, 'info')
  using invalidate = vi.spyOn(client, 'invalidateQueries')
  emit('open')
  emit('error')
  emit('error')
  expect(invalidate).not.toHaveBeenCalled()
  emit('open')
  for (const key of keys) {
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)
  }
  emit('open')
  expect(invalidate).toHaveBeenCalledTimes(4)
  expect(info).not.toHaveBeenCalled()
  unsubscribe()
  emit('error')
  emit('open')
  expect(invalidate).toHaveBeenCalledTimes(4)
  client.clear()
})

test('重连恢复后重新计数，连续三次失败关闭连接', () => {
  const { source, client, emit, unsubscribe } = setup()
  emit('error')
  emit('open')
  emit('error')
  emit('error')
  expect(source.close).not.toHaveBeenCalled()
  emit('error')
  expect(source.close).toHaveBeenCalledTimes(1)
  unsubscribe()
  client.clear()
})

test.each([
  ['主动退出', beginSignOut],
  ['清空身份', () => useAuthStore.getState().auth.reset()],
  ['切换用户', () => setUser('second')],
] as const)('%s后旧连接重连不会刷新缓存', (_scenario, changeSession) => {
  const { source, client, keys, emit, unsubscribe } = setup()
  emit('open')
  emit('error')
  changeSession()
  emit('open')
  expect(source.close).toHaveBeenCalledTimes(1)
  for (const key of keys) {
    expect(client.getQueryState(key)?.isInvalidated).toBe(false)
  }
  unsubscribe()
  client.clear()
})
