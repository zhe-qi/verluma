import type { AnyRelations, EmptyRelations } from 'drizzle-orm'
import type { PgAsyncDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core'

export type SeedDb<TRelations extends AnyRelations = EmptyRelations> = PgAsyncDatabase<
  PgQueryResultHKT,
  TRelations
>

export interface DemoJobSeedInput {
  nowMs: number
  actors: readonly { id: string; departmentId: string }[]
  hasDepartments: boolean
  demoUuid: (groupHex: string, index: number) => string
  dayMs: number
}
