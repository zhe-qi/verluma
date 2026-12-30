import { normalizeTabKey } from '@/app/routing/route-tabs'
import type { AiListSearchProps } from '@/config/ai-search'
import { readListSearch } from '@/lib/list-search'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useLocation } from '@tanstack/react-router'
import { useEffect, useEffectEvent, useLayoutEffect } from 'react'
import { z } from 'zod'

import { OffsetPaginationMetaSchema } from '@verluma/contract'

import { AdminAiPathnameSchema, type AiNavigationPath } from './navigation'
import { AI_KEYWORD_SEARCH_PATHNAMES, AI_STATUS_SEARCH_PATHNAMES } from './navigation.gen'

const paginated = z.object({ pagination: OffsetPaginationMetaSchema.optional() })

function listStateFor(query: AiListSearchProps['query'], page: number, pageSize: number) {
  if (!query) {
    return
  }
  if (query.isFetching || query.isPlaceholderData) {
    return 'loading'
  }
  if (query.isError) {
    return 'error'
  }
  if (!query.isSuccess) {
    return 'loading'
  }
  // 树和游标列表不使用 offset 分页。返回其他页的数据不能当成本次列表就绪。
  const result = paginated.safeParse(query.data)
  const pagination = result.data?.pagination
  return !result.success ||
    (pagination && (pagination.page !== page || pagination.pageSize !== pageSize))
    ? 'error'
    : 'ready'
}

export function useAiListSearch(
  pathname: AiNavigationPath | undefined,
  apply: (keyword: string | undefined, status: 'active' | 'disabled' | undefined) => void,
  filters: Readonly<Record<string, string | undefined>>,
  query?: AiListSearchProps['query'],
  blocked?: boolean,
) {
  const currentPath = useLocation({ select: (location) => normalizeTabKey(location.pathname) })
  const search = useLocation({ select: (location) => location.search })
  const activationId = useLocation({ select: (location) => location.state.aiActivationId })
  const { keyword, status, view, page, pageSize } = readListSearch(search)
  const listState = listStateFor(query, page, pageSize)
  const aligned =
    pathname &&
    (!AI_KEYWORD_SEARCH_PATHNAMES.has(pathname) || (filters.keyword || undefined) === keyword) &&
    (!AI_STATUS_SEARCH_PATHNAMES.has(pathname) || filters.status === status)
  const applySearch = useEffectEvent(apply)
  useEffect(() => {
    if (currentPath !== pathname) {
      return
    }
    if (activationId || view === 'all' || keyword !== undefined || status !== undefined) {
      applySearch(keyword, status)
    }
  }, [currentPath, pathname, keyword, status, view, activationId])

  useLayoutEffect(() => {
    if (pathname !== currentPath) {
      return
    }
    const entries = Object.entries(filters).filter((entry): entry is [string, string] =>
      Boolean(entry[1]),
    )
    useAiAssistantStore.getState().updatePageSnapshot(pathname, {
      activeFilters: Object.fromEntries(entries),
      // 首次提交时控件可能仍对应上个路由，等实际筛选同步后再领取激活标记。
      activationId: aligned ? activationId : undefined,
      listState,
      blocked,
    })
  }, [pathname, currentPath, filters, activationId, aligned, listState, blocked])
}

/** 路由可能携带详情、排序和其他筛选。仅绑定当前页面已授权的搜索字段。 */
export function AiListSearch({
  pathname,
  filters,
  changeFilters,
  query,
  blocked,
}: AiListSearchProps) {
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
    blocked,
  )
  return null
}
