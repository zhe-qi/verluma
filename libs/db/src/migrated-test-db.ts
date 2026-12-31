import { resolve } from 'node:path'

import { PGlite } from '@electric-sql/pglite'
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist'
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { afterEach, beforeEach } from 'vitest'

// 单场景约束测试独立建库。迁移耗时归入准备阶段，不占用业务断言的超时预算。
export function useMigratedTestDb() {
  let pg: PGlite
  beforeEach(async () => {
    pg = new PGlite({ extensions: { btree_gist, pg_trgm } })
    await migrate(drizzle({ client: pg }), {
      migrationsFolder: resolve(import.meta.dirname, '..', 'migrations'),
    })
  }, 60_000)
  afterEach(async () => {
    await pg.close()
  })
  return () => pg
}
