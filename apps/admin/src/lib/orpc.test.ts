import { QueryClient } from '@tanstack/react-query'
import { expect, test } from 'vitest'

import { buildOffsetPage, SITE_NAME_PARAM_KEY } from '@verluma/contract'

import { dictQueryOptions, invalidateDictItems } from './dict-query'
import { orpc, orpcPublic } from './orpc'
import { invalidateSystemParams, startupConfigQuery } from './startup-config'

test('相同路径和输入的管理、公开参数列表可共存，管理侧失效不影响公开列表', () => {
  const client = new QueryClient()
  const admin = orpc.params.list.queryKey({ input: {} })
  const publicList = orpcPublic.params.list.queryKey({ input: {} })
  const page = buildOffsetPage({ items: [], page: 1, pageSize: 20, total: 0 })
  client.setQueryData(admin, page)
  client.setQueryData(publicList, { items: [] })
  client.setQueryData(startupConfigQuery.queryKey, { siteName: '示例站点' })
  expect(client.getQueryData(admin)).toEqual(page)
  expect(client.getQueryData(publicList)).toEqual({ items: [] })

  invalidateSystemParams(client, SITE_NAME_PARAM_KEY)
  expect(client.getQueryState(admin)?.isInvalidated).toBe(true)
  expect(client.getQueryState(startupConfigQuery.queryKey)?.isInvalidated).toBe(true)
  expect(client.getQueryState(publicList)?.isInvalidated).toBe(false)
  client.clear()
  expect(client.getQueryCache().getAll()).toHaveLength(0)
})

test('公开字典按编码和批量失效都能命中实际查询', () => {
  const client = new QueryClient()
  function seed(code: string) {
    const { queryKey } = dictQueryOptions(code)
    client.setQueryData(queryKey, { code, name: code, items: [] })
    return queryKey
  }
  const first = seed('first')
  const second = seed('second')
  invalidateDictItems(client, undefined, 'first')
  expect(client.getQueryState(first)?.isInvalidated).toBe(true)
  expect(client.getQueryState(second)?.isInvalidated).toBe(false)
  invalidateDictItems(client)
  expect(client.getQueryState(second)?.isInvalidated).toBe(true)
})
