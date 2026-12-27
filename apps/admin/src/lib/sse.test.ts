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
  vi.useRealTimers()
  vi.unstubAllGlobals()
  endSignOut()
  useAuthStore.getState().auth.reset()
})

function setup() {
  setUser('first')
  const sources: Stream[] = []
  class Stream extends EventTarget {
    static CLOSED = 2
    readyState = 0
    close = vi.fn<() => void>()

    constructor() {
      super()
      sources.push(this)
    }
  }
  vi.stubGlobal('EventSource', Stream)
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
  const unsubscribe = subscribeStreamRecovery(client, 'first')
  const source = sources[0]!
  const emit = (event: 'open' | 'error') => source.dispatchEvent(new Event(event))
  return { source, sources, client, keys, unsubscribe, emit }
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

test('永久关闭后先核对会话，重建时只补刷一次并解除旧连接监听', async () => {
  vi.useFakeTimers()
  const { source, sources, client, unsubscribe, emit } = setup()
  const read = vi.fn<typeof fetch>(async () =>
    Response.json({ json: { user: { id: 'first', name: '旧名称' } } }),
  )
  vi.stubGlobal('fetch', read)
  using invalidate = vi.spyOn(client, 'invalidateQueries')
  using info = vi.spyOn(toast, 'info')
  source.readyState = EventSource.CLOSED
  emit('error')
  emit('error')
  await vi.advanceTimersByTimeAsync(1_000)
  expect(read).toHaveBeenCalledTimes(1)
  expect(sources).toHaveLength(2)
  expect(useAuthStore.getState().auth.user?.name).toBe('first')
  expect(client.getQueryData(orpc.auth.me.queryKey())).toBeUndefined()
  const current = sources[1]!
  current.dispatchEvent(new Event('open'))
  expect(invalidate).toHaveBeenCalledTimes(4)
  const notice = new MessageEvent('notice.published', { data: '{}' })
  source.dispatchEvent(notice)
  current.dispatchEvent(notice)
  expect(info).toHaveBeenCalledTimes(1)
  unsubscribe()
  current.dispatchEvent(notice)
  expect(info).toHaveBeenCalledTimes(1)
  expect(current.close).toHaveBeenCalledTimes(1)
  client.clear()
})

test.each([401, 503])('会话检查返回 %i 时拒绝重建，只有临时错误会有限重试', async (status) => {
  vi.useFakeTimers()
  const { source, sources, client, unsubscribe, emit } = setup()
  const read = vi.fn<typeof fetch>(async () => new Response(null, { status }))
  vi.stubGlobal('fetch', read)
  source.readyState = EventSource.CLOSED
  emit('error')
  await vi.advanceTimersByTimeAsync(30_000)
  expect(read).toHaveBeenCalledTimes(status === 401 ? 1 : 2)
  expect(sources).toHaveLength(1)
  unsubscribe()
  client.clear()
})

test('卸载时取消会话检查，迟到的成功响应也不能重建连接', async () => {
  vi.useFakeTimers()
  const { source, sources, client, unsubscribe, emit } = setup()
  const delayed = Promise.withResolvers<Response>()
  const read = vi.fn<typeof fetch>(() => delayed.promise)
  vi.stubGlobal('fetch', read)
  source.readyState = EventSource.CLOSED
  emit('error')
  await vi.advanceTimersByTimeAsync(1_000)
  const signal = read.mock.calls[0]?.[1]?.signal
  expect(signal?.aborted).toBe(false)
  unsubscribe()
  expect(signal?.aborted).toBe(true)
  delayed.resolve(Response.json({ json: { user: { id: 'first' } } }))
  await vi.advanceTimersByTimeAsync(10_000)
  expect(sources).toHaveLength(1)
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
