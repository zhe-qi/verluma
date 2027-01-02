import * as noApprovals from '@/app/modules/approvals.absent'
import * as approvals from '@/app/modules/approvals.gen'
import * as noJobs from '@/app/modules/exports.absent'
import * as jobs from '@/app/modules/exports.gen'
import { beginSignOut, endSignOut, useAuthStore } from '@/stores/auth-store'
import { SharedUtils } from '@orpc/tanstack-query'
import { QueryClient, QueryObserver, type QueryKey } from '@tanstack/react-query'
import { toast } from 'sonner'
import { afterEach, expect, test, vi } from 'vitest'

import { orpc } from '../../lib/orpc'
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
    // 裁剪后的契约不含可选路由，仍用 oRPC 的查询键构造器验证缓存匹配。
    ...(approvals.approvalsInstalled
      ? ['list', 'counts', 'detail', 'listNotifications'].map((operation) =>
          new SharedUtils(['approvals', operation], {}).key({ input: {} }),
        )
      : []),
    ...(jobs.exportListKeys().length
      ? ['exports', 'imports'].map((domain) => new SharedUtils([domain, 'list'], {}).key())
      : []),
  ]
  for (const key of keys) {
    client.setQueryData(key, 0)
  }
  const unsubscribe = subscribeStreamRecovery(client, 'first')
  const source = sources[0]!
  const emit = (event: 'open' | 'error') => source.dispatchEvent(new Event(event))
  return { source, sources, client, keys, unsubscribe, emit }
}

test('只断开 SSE 时重连补刷消息、任务和新指派的审批列表、详情与计数，不补弹提示', async () => {
  const { client, keys, emit, unsubscribe } = setup()
  using info = vi.spyOn(toast, 'info')
  using invalidate = vi.spyOn(client, 'invalidateQueries')
  const read = vi.fn<() => Promise<string[]>>().mockResolvedValue(['新指派'])
  const pending = new QueryObserver(client, {
    queryKey: new SharedUtils(['approvals', 'list'], {}).key({ input: { view: 'pending' } }),
    initialData: [] as string[],
    staleTime: Infinity,
    queryFn: read,
  })
  const unwatch = pending.subscribe(() => {})
  emit('open')
  emit('error')
  emit('error')
  expect(invalidate).not.toHaveBeenCalled()
  emit('open')
  for (const key of keys) {
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)
  }
  emit('open')
  expect(invalidate).toHaveBeenCalledTimes(keys.length)
  expect(read).toHaveBeenCalledTimes(approvals.approvalsInstalled ? 1 : 0)
  await expect
    .poll(() => pending.getCurrentResult().data)
    .toEqual(approvals.approvalsInstalled ? ['新指派'] : [])
  expect(info).not.toHaveBeenCalled()
  unwatch()
  unsubscribe()
  emit('error')
  emit('open')
  expect(invalidate).toHaveBeenCalledTimes(keys.length)
  client.clear()
})

test('裁掉审批和任务模块时重连仍只补刷公告与个人消息', () => {
  using subscribeApprovals = vi
    .spyOn(approvals, 'subscribeApprovalEvents')
    .mockImplementation(noApprovals.subscribeApprovalEvents)
  using refreshApprovals = vi
    .spyOn(approvals, 'refreshApprovalEvents')
    .mockImplementation(noApprovals.refreshApprovalEvents)
  using subscribeJobs = vi
    .spyOn(jobs, 'subscribeJobEvents')
    .mockImplementation(noJobs.subscribeJobEvents)
  using refreshJobs = vi.spyOn(jobs, 'refreshJobEvents').mockImplementation(noJobs.refreshJobEvents)
  const { client, emit, unsubscribe } = setup()
  using invalidate = vi.spyOn(client, 'invalidateQueries')
  emit('error')
  emit('open')
  expect(subscribeApprovals).toHaveBeenCalledOnce()
  expect(refreshApprovals).toHaveBeenCalledOnce()
  expect(subscribeJobs).toHaveBeenCalledOnce()
  expect(refreshJobs).toHaveBeenCalledOnce()
  expect(invalidate).toHaveBeenCalledTimes(4)
  expect(client.getQueryState(orpc.notifications.unreadSummary.queryKey())?.isInvalidated).toBe(
    true,
  )
  unsubscribe()
  client.clear()
})

test('重连恢复后重新计数，连续三次失败后退避再核对会话', async () => {
  vi.useFakeTimers()
  const { source, sources, client, emit, unsubscribe } = setup()
  const read = vi.fn<typeof fetch>(async () => Response.json({ json: { user: { id: 'first' } } }))
  vi.stubGlobal('fetch', read)
  emit('error')
  emit('open')
  emit('error')
  emit('error')
  expect(source.close).not.toHaveBeenCalled()
  emit('error')
  expect(source.close).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(read).toHaveBeenCalledTimes(1)
  expect(sources).toHaveLength(2)
  unsubscribe()
  client.clear()
})

test('持续离线时暂停重试，上线立即只探测一次，恢复补刷且卸载不再连接', async () => {
  vi.useFakeTimers()
  const network = new EventTarget()
  vi.stubGlobal('window', network)
  const { sources, client, emit, keys, unsubscribe } = setup()
  const read = vi.fn<typeof fetch>(async () => Response.json({ json: { user: { id: 'first' } } }))
  vi.stubGlobal('fetch', read)
  using info = vi.spyOn(toast, 'info')
  emit('open')
  network.dispatchEvent(new Event('offline'))
  emit('error')
  emit('error')
  emit('error')
  await vi.advanceTimersByTimeAsync(120_000)
  expect(read).not.toHaveBeenCalled()
  network.dispatchEvent(new Event('online'))
  network.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(0)
  expect(read).toHaveBeenCalledTimes(1)
  expect(sources).toHaveLength(2)
  sources[1]!.dispatchEvent(new Event('open'))
  expect(keys.every((key) => client.getQueryState(key)?.isInvalidated)).toBe(true)
  expect(info).not.toHaveBeenCalled()
  unsubscribe()
  network.dispatchEvent(new Event('offline'))
  network.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(120_000)
  expect(read).toHaveBeenCalledTimes(1)
  client.clear()
})

test('会话探测期间再次断网会中止旧探测，上线可重新核对，迟到响应不会重复建连', async () => {
  vi.useFakeTimers()
  const network = new EventTarget()
  vi.stubGlobal('window', network)
  const { sources, unsubscribe, client } = setup()
  const delayed = Promise.withResolvers<Response>()
  const response = () => Response.json({ json: { user: { id: 'first' } } })
  const read = vi.fn<typeof fetch>(async () => response()).mockReturnValueOnce(delayed.promise)
  vi.stubGlobal('fetch', read)
  network.dispatchEvent(new Event('offline'))
  network.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(0)
  network.dispatchEvent(new Event('offline'))
  expect(read.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  network.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(0)
  expect(sources).toHaveLength(2)
  delayed.resolve(response())
  await vi.advanceTimersByTimeAsync(0)
  expect(sources).toHaveLength(2)
  unsubscribe()
  client.clear()
})

test('永久关闭后先核对会话，重建时只补刷一次并解除旧连接监听', async () => {
  vi.useFakeTimers()
  const { source, sources, client, keys, unsubscribe, emit } = setup()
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
  expect(invalidate).toHaveBeenCalledTimes(keys.length)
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

test.each([401, 503])('会话检查返回 %i 时拒绝重建，只有临时错误会退避重试', async (status) => {
  vi.useFakeTimers()
  const network = new EventTarget()
  vi.stubGlobal('window', network)
  const { source, sources, client, unsubscribe, emit } = setup()
  const read = vi.fn<typeof fetch>(async () => new Response(null, { status }))
  vi.stubGlobal('fetch', read)
  source.readyState = EventSource.CLOSED
  emit('error')
  await vi.advanceTimersByTimeAsync(30_000)
  expect(read).toHaveBeenCalledTimes(status === 401 ? 1 : 2)
  network.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(0)
  expect(read).toHaveBeenCalledTimes(status === 401 ? 1 : 3)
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

test('连续审批事件只向每个活跃查询发起一次读取', async () => {
  vi.useFakeTimers()
  const { source, client, keys, unsubscribe } = setup()
  const read = vi.fn<() => Promise<number>>().mockResolvedValue(1)
  const unwatch = keys
    .slice(4, approvals.approvalsInstalled ? 8 : 4)
    .map((queryKey) =>
      new QueryObserver(client, { queryKey, queryFn: read, staleTime: Infinity }).subscribe(
        () => {},
      ),
    )
  for (let i = 0; i < 10; i++) {
    source.dispatchEvent(new Event('approval.changed'))
  }
  expect(read).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(75)
  expect(read).toHaveBeenCalledTimes(approvals.approvalsInstalled ? 4 : 0)
  for (const stop of unwatch) {
    stop()
  }
  unsubscribe()
  client.clear()
})

test('公告和站内信逐条提示，共享未读汇总只刷新一次，任务完成保留用户列表刷新', () => {
  vi.useFakeTimers()
  const { source, client, keys, unsubscribe } = setup()
  using info = vi.spyOn(toast, 'info')
  using invalidate = vi.spyOn(client, 'invalidateQueries')
  const send = (type: string, payload: object) =>
    source.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(payload) }))
  send('notice.published', {})
  send('notification.created', { category: 'system', title: '消息' })
  send('notification.created', { category: 'system', title: '消息二' })
  expect(info).toHaveBeenCalledTimes(3)
  const users = orpc.users.list.key()
  client.setQueryData(users, 0)
  send('import.completed', { jobId: '1', jobType: 'users' })
  send('import.completed', { jobId: '2' })
  send('export.completed', { jobId: '3' })
  send('export.completed', { jobId: '4' })
  expect(invalidate).not.toHaveBeenCalled()
  vi.advanceTimersByTime(75)
  const expected = [
    ...keys.slice(0, 4),
    ...(jobs.exportListKeys().length ? [...keys.slice(-2), users] : []),
  ]
  expect(invalidate).toHaveBeenCalledTimes(expected.length)
  for (const key of expected) {
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)
  }
  unsubscribe()
  client.clear()
})

test.each([
  ['切换用户', () => setUser('second')],
  ['主动退出', beginSignOut],
  ['卸载', (stop: () => void) => stop()],
] as const)('%s后丢弃待刷新批次', (_action, changeSession) => {
  vi.useFakeTimers()
  const { source, client, unsubscribe } = setup()
  using invalidate = vi.spyOn(client, 'invalidateQueries')
  source.dispatchEvent(new MessageEvent('notice.published', { data: '{}' }))
  changeSession(unsubscribe)
  vi.advanceTimersByTime(500)
  expect(invalidate).not.toHaveBeenCalled()
  unsubscribe()
  client.clear()
})

test('满批立即刷新，撤销会话立即断开并丢弃下一批', () => {
  vi.useFakeTimers()
  const { source, client, unsubscribe } = setup()
  using invalidate = vi.spyOn(client, 'invalidateQueries')
  for (let i = 0; i < 21; i++) {
    source.dispatchEvent(new MessageEvent('notification.created', { data: '{}' }))
  }
  expect(invalidate).toHaveBeenCalledTimes(2)
  source.dispatchEvent(new Event('revoked'))
  expect(source.close).toHaveBeenCalledOnce()
  expect(client.getQueryCache().getAll()).toHaveLength(0)
  vi.advanceTimersByTime(500)
  expect(invalidate).toHaveBeenCalledTimes(2)
  unsubscribe()
})
