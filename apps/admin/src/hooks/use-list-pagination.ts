import { useState } from 'react'

export interface ListPaginationControl {
  readonly page: number
  readonly pageSize: number
  readonly setPage: (nextPage: number) => void
  readonly resetPage: () => void
  readonly handlePageSizeChange: (nextPageSize: number) => void
}

/**
 * 列表页分页状态收敛：页码与每页条数同源管理，切换每页条数时自动回到第一页，
 * 避免各页面手写重复的 `page` / `pageSize` 状态与重置逻辑。
 */
export function useListPagination(initialPageSize = 20): ListPaginationControl {
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(initialPageSize)

  function resetPage() {
    setPage(1)
  }

  function handlePageSizeChange(nextPageSize: number) {
    setPageSize(nextPageSize)
    setPage(1)
  }

  return { page, pageSize, setPage, resetPage, handlePageSizeChange }
}

export function useKeywordPagination(initialPageSize = 20) {
  const listPagination = useListPagination(initialPageSize)
  const [keyword, setKeyword] = useState('')

  function changeKeyword(value: string) {
    setKeyword(value)
    listPagination.resetPage()
  }

  return { listPagination, keyword, changeKeyword }
}
