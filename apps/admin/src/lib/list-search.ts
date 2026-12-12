import { ListNavigationSearchSchema, type RecordStatus } from '@verluma/contract'

// 网址传入任一筛选项时，以该次导航的条件替换默认视图中的状态。
export function readListSearch(search: unknown, defaultStatus?: RecordStatus) {
  const { keyword, status } = ListNavigationSearchSchema.safeParse(search).data ?? {}
  return {
    keyword: keyword || undefined,
    status: keyword === undefined && status === undefined ? defaultStatus : status,
  }
}
