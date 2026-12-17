import { orpc } from '@/lib/orpc'
import { QueryClient } from '@tanstack/react-query'
import { expect, test } from 'vitest'

import { buildOffsetPage, type ApprovalDefinition } from '@verluma/contract'

import { cacheApprovalActivation } from './queries'

test('启用流程后详情读取新定义，先前流程的非活跃详情移除，列表各页失效', () => {
  const client = new QueryClient()
  const { getDefinition, listDefinitions } = orpc.approvals
  const definition: ApprovalDefinition = {
    id: crypto.randomUUID(),
    key: 'review',
    businessType: 'notice.publish',
    name: '公告审批',
    revision: 3,
    publishedVersion: 1,
    isActive: true,
    createdAt: '2026-12-17T00:00:00Z',
    updatedAt: '2026-12-17T00:00:00Z',
    graph: {
      version: 3,
      steps: [{ id: 'start', title: '', position: { x: 0, y: 0 }, config: { kind: 'start' } }],
      transitions: [],
    },
  }
  const input = { id: definition.id }
  const detail = getDefinition.queryOptions({ input }).queryKey
  expect(getDefinition.queryKey({ input })).toEqual(detail)
  const previous = { ...definition, id: crypto.randomUUID() }
  const oldKey = getDefinition.queryKey({ input: { id: previous.id } })
  client.setQueryData(oldKey, previous)
  client.setQueryData(detail, { ...definition, revision: 2, isActive: false })
  const pages = [1, 2].map((page) => {
    const input = { page, pageSize: 20 }
    const key = listDefinitions.queryKey({ input })
    client.setQueryData(key, buildOffsetPage({ ...input, items: [], total: 0 }))
    return key
  })
  cacheApprovalActivation(client, definition)
  expect(client.getQueryData(detail)).toEqual(definition)
  expect(client.getQueryData(oldKey)).toBeUndefined()
  for (const key of pages) {
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)
  }
})
