import type { AdminUser, ListUsersInput } from '@verluma/contract'

export interface SelectionPage extends Pick<
  ListUsersInput,
  'keyword' | 'status' | 'departmentId' | 'page' | 'pageSize'
> {
  readonly blocked: boolean
  readonly total: number
  readonly items: readonly Pick<AdminUser, 'id' | 'status' | 'departmentId' | 'isSuperAdmin'>[]
  readonly failed: boolean
  readonly loading: boolean
  applyFilters(id: string): void
  select(ids: string[]): void
}
