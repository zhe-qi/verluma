import { PGlite } from '@electric-sql/pglite'
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist'
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'

import { resolveWorkspacePath } from '#shared/workspace-path'

declare module 'vitest' {
  interface ProvidedContext {
    pgliteTrialSnapshot?: string
  }
}

export const TEST_APP_ROLE = 'app_user'

/** 仅包含当前工程迁移及非特权角色。播种和事务都在各自恢复的实例中执行。 */
export async function createPgliteTemplate(): Promise<Blob> {
  const pg = new PGlite({ extensions: { btree_gist, pg_trgm } })
  try {
    await migrate(drizzle({ client: pg }), {
      migrationsFolder: resolveWorkspacePath('libs/db/migrations'),
    })
    await pg.exec(`
      CREATE ROLE "${TEST_APP_ROLE}" NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOLOGIN;
      GRANT USAGE ON SCHEMA public TO "${TEST_APP_ROLE}";
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${TEST_APP_ROLE}";
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "${TEST_APP_ROLE}";
    `)
    return await pg.dumpDataDir('none')
  } finally {
    await pg.close()
  }
}
