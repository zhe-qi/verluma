import { useState } from 'react'

import { DEFAULT_PAGE, DEFAULT_PAGE_SIZE } from '@verluma/contract/pagination'

interface ListPaginationControl {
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
export function useListPagination(initialPageSize = DEFAULT_PAGE_SIZE): ListPaginationControl {
  const [page, setPage] = useState(DEFAULT_PAGE)
  const [pageSize, setPageSize] = useState(initialPageSize)

  function resetPage() {
    setPage(DEFAULT_PAGE)
  }

  function handlePageSizeChange(nextPageSize: number) {
    setPageSize(nextPageSize)
    resetPage()
  }

  return { page, pageSize, setPage, resetPage, handlePageSizeChange }
}
