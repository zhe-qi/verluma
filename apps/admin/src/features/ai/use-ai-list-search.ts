import type { AiListSearchProps } from '@/config/ai-search'
import { normalizeTabKey } from '@/lib/route-tabs'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useLocation } from '@tanstack/react-router'
import { useEffect, useEffectEvent, useLayoutEffect } from 'react'

import { AiNavigationSchema } from '@verluma/contract'

import { AdminAiPathnameSchema, type AiNavigationPath } from './navigation'
import { AI_KEYWORD_SEARCH_PATHNAMES, AI_STATUS_SEARCH_PATHNAMES } from './navigation.gen'

export function useAiListSearch(
  pathname: AiNavigationPath | undefined,
  apply: (keyword: string | undefined, status: 'active' | 'disabled' | undefined) => void,
  filters: Readonly<Record<string, string | undefined>>,
  query?: AiListSearchProps['query'],
) {
  const currentPath = useLocation({ select: (location) => normalizeTabKey(location.pathname) })
  const search = useLocation({ select: (location) => location.search })
  const activationId = useLocation({ select: (location) => location.state.aiActivationId })
  const listState = !query
    ? undefined
    : query.isError
      ? 'error'
      : query.isSuccess && !query.isFetching && !query.isPlaceholderData
        ? 'ready'
        : 'loading'
  const applySearch = useEffectEvent(apply)
  useEffect(() => {
    if (currentPath !== pathname) {
      return
    }
    const parsed = AiNavigationSchema.shape.search.safeParse(search)
    const keyword = parsed.data?.keyword
    const status = parsed.data?.status
    if (keyword !== undefined || status !== undefined) {
      applySearch(keyword, status)
    }
  }, [currentPath, pathname, search])

  useLayoutEffect(() => {
    if (pathname !== currentPath) {
      return
    }
    const entries = Object.entries(filters).filter((entry): entry is [string, string] =>
      Boolean(entry[1]),
    )
    useAiAssistantStore.getState().updatePageSnapshot(pathname, {
      activeFilters: Object.fromEntries(entries),
      activationId,
      listState,
    })
  }, [pathname, currentPath, filters, activationId, listState])
}

/** 路由可能携带详情、排序和其他筛选。仅绑定当前页面已授权的搜索字段。 */
export function AiListSearch({ pathname, filters, changeFilters, query }: AiListSearchProps) {
  const path = AdminAiPathnameSchema.safeParse(pathname).data
  const keyword = path && AI_KEYWORD_SEARCH_PATHNAMES.has(path)
  const status = path && AI_STATUS_SEARCH_PATHNAMES.has(path)
  useAiListSearch(
    path,
    (nextKeyword, nextStatus) => {
      if (
        (keyword && filters.keyword !== nextKeyword) ||
        (status && filters.status !== nextStatus)
      ) {
        changeFilters({
          ...(keyword && { keyword: nextKeyword }),
          ...(status && { status: nextStatus }),
        })
      }
    },
    {
      keyword: keyword ? filters.keyword : undefined,
      status: status ? filters.status : undefined,
    },
    query,
  )
  return null
}
