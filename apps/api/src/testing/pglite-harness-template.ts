import { openAsBlob } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import process from 'node:process'

import { PGlite } from '@electric-sql/pglite'
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist'
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'

import { resolveWorkspacePath } from '#shared/workspace-path'

export const TEST_APP_ROLE = 'app_user'

/** 仅包含当前工程迁移及非特权角色。播种和事务都在各自恢复的实例中执行。 */
async function createPgliteTemplate(): Promise<Blob> {
  const pg = new PGlite({ extensions: { btree_gist, pg_trgm } })
  try {
    await pg.exec(`
      CREATE ROLE "${TEST_APP_ROLE}" NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOLOGIN;
      GRANT USAGE ON SCHEMA public TO "${TEST_APP_ROLE}";
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "${TEST_APP_ROLE}";
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO "${TEST_APP_ROLE}";
    `)
    await migrate(drizzle({ client: pg }), {
      migrationsFolder: resolveWorkspacePath('libs/db/migrations'),
    })
    return await pg.dumpDataDir('none')
  } finally {
    await pg.close()
  }
}

// CI 只复用本轮迁移后的空库，每个实例仍独立恢复。快照损坏时直接报错。
export function loadPgliteTemplate(): Promise<Blob> {
  const path = process.env.VERLUMA_TEST_PGLITE_TEMPLATE
  return path ? openAsBlob(path) : createPgliteTemplate()
}

if (import.meta.main) {
  const path = process.env.VERLUMA_TEST_PGLITE_TEMPLATE
  if (!path) {
    throw new Error('缺少测试空库快照路径')
  }
  const snapshot = await createPgliteTemplate()
  await writeFile(path, snapshot.stream(), { flag: 'wx' })
}
