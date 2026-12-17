import { QueryClient, QueryObserver, type QueryKey } from '@tanstack/react-query'
import { expect, test } from 'vitest'

import { invalidateNoticeQueries } from './notice-query'
import { orpc } from './orpc'

test('公告变化只失效管理列表、公告收件箱和未读汇总，保留个人通知', () => {
  const client = new QueryClient()
  const keys: QueryKey[] = [
    orpc.notices.list.queryKey({ input: {} }),
    orpc.notifications.listNotices.queryKey({ input: {} }),
    orpc.notifications.unreadSummary.queryKey(),
  ]
  const personal: QueryKey = orpc.notifications.list.key()
  for (const key of [...keys, personal]) {
    client.setQueryData(key, 0)
  }
  invalidateNoticeQueries(client)
  for (const key of keys) {
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)
  }
  expect(client.getQueryState(personal)?.isInvalidated).toBe(false)
  client.clear()
})

test('两次独立写入并发刷新，先发请求最后返回也不能覆盖新结果', async () => {
  const client = new QueryClient()
  const queryKey: QueryKey = orpc.notices.list.queryKey({ input: {} })
  const first = Promise.withResolvers<number>()
  const latest = Promise.withResolvers<void>()
  let reads = 0
  const observer = new QueryObserver(client, {
    queryKey,
    initialData: 0,
    staleTime: Infinity,
    queryFn: () => (++reads === 1 ? first.promise : Promise.resolve(2)),
  })
  const unsubscribe = observer.subscribe(({ data }) => {
    if (data === 2) {
      latest.resolve()
    }
  })
  try {
    invalidateNoticeQueries(client)
    invalidateNoticeQueries(client)
    expect(reads).toBe(2)
    await latest.promise
    first.resolve(1)
    await first.promise
    expect(client.getQueryData(queryKey)).toBe(2)
  } finally {
    first.resolve(1)
    unsubscribe()
    client.clear()
  }
})
