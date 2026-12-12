import { readListSearch } from '@/lib/list-search'
import { useRouter } from '@tanstack/react-router'
import { useState } from 'react'

import type { RecordStatus } from '@verluma/contract'

import { useListPagination } from './use-pagination'

export function useKeywordPagination(initialPageSize = 20, initialKeyword = '') {
  const listPagination = useListPagination(initialPageSize)
  const [keyword, setKeyword] = useState(initialKeyword)

  function changeKeyword(value: string) {
    setKeyword(value)
    listPagination.resetPage()
  }

  return { listPagination, keyword, changeKeyword }
}

export function useInitialListSearch(defaultStatus?: RecordStatus) {
  const router = useRouter()
  const [initial] = useState(() => readListSearch(router.state.location.search, defaultStatus))
  return initial
}

export function useRouteKeywordPagination(defaultStatus?: RecordStatus) {
  const initial = useInitialListSearch(defaultStatus)
  const pagination = useKeywordPagination(20, initial.keyword)
  return { ...pagination, initialStatus: initial.status }
}
