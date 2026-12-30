import { readListSearch, type ListDefaults } from '@/lib/list-search'
import { useLocation, useNavigate } from '@tanstack/react-router'
import { useState } from 'react'

import { DEFAULT_PAGE, DEFAULT_PAGE_SIZE } from '@verluma/contract'

import { useListPagination } from './use-pagination'

export function useKeywordPagination(initialPageSize?: number, initialKeyword = '') {
  const listPagination = useListPagination(initialPageSize)
  const [keyword, setKeyword] = useState(initialKeyword)

  function changeKeyword(value: string) {
    setKeyword(value)
    listPagination.resetPage()
  }

  return { listPagination, keyword, changeKeyword }
}

type ListSearch = ReturnType<typeof readListSearch>

export function useRouteKeywordPagination(defaults?: ListDefaults) {
  const navigate = useNavigate()
  const location = useLocation()
  // 标签切换时旧页面暂时仍挂载，不能把目标路由的筛选用于旧页面查询。
  const [last, setLast] = useState(location)
  if (location.pathname === last.pathname && location.searchStr !== last.searchStr) {
    setLast(location)
  }
  const filters = readListSearch(last.search, defaults)
  const { page, pageSize } = filters
  const keyword = filters.keyword ?? ''

  function update(patch: Partial<ListSearch> & { detailId?: undefined }) {
    if (location.pathname !== last.pathname) {
      return
    }
    void navigate({
      to: '.',
      replace: true,
      resetScroll: false,
      search: (current) => ({ ...current, ...patch }),
    })
  }

  function setPage(next: number) {
    update({ page: next === DEFAULT_PAGE ? undefined : next })
  }

  function changeFilters(patch: Partial<ListSearch>) {
    const next = { ...filters, ...patch }
    // 保存视图的隐式条件必须一起写入，否则修改一个条件后会丢失其余条件。
    const viewFilters = defaults && {
      status: next.status,
      departmentId: next.departmentId,
      view: !next.keyword && !next.status && !next.departmentId ? ('all' as const) : undefined,
    }
    update({ ...patch, ...viewFilters, page: undefined })
  }

  function changeKeyword(value: string) {
    if (value.trim() !== keyword) {
      changeFilters({ keyword: value.trim() || undefined })
    }
  }

  function changeAuditTab(tab: 'login' | 'operations') {
    if (tab !== (filters.tab ?? 'operations')) {
      update({
        tab: tab === 'login' ? tab : undefined,
        keyword: undefined,
        eventType: undefined,
        loginStatus: undefined,
        page: undefined,
        detailId: undefined,
      })
    }
  }

  const listPagination = {
    page,
    pageSize,
    setPage,
    resetPage: () => setPage(DEFAULT_PAGE),
    handlePageSizeChange: (size: number) =>
      update({ pageSize: size === DEFAULT_PAGE_SIZE ? undefined : size, page: undefined }),
  }
  return { listPagination, keyword, changeKeyword, filters, changeFilters, changeAuditTab }
}
