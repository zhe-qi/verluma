import { resolve } from 'node:path'

import { PGlite } from '@electric-sql/pglite'
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { expect, it } from 'vitest'

import * as schema from './schema/index.ts'

const realMigrationsDir = resolve(import.meta.dirname, '..', 'migrations')

it('导出任务移除旧范围列，导入任务要求提供 ETag 或对象版本', async () => {
  const constraint = 'import_jobs_source_identity_required'
  expect(getTableConfig(schema.importJobs).checks.map((check) => check.name)).toContain(constraint)

  const pg = new PGlite({ extensions: { pg_trgm } })
  try {
    const db = drizzle({ client: pg })
    await migrate(db, { migrationsFolder: realMigrationsDir })
    const ownerId = crypto.randomUUID()
    await db.insert(schema.users).values({ id: ownerId, name: '导入用户', username: 'importer' })
    const columns = await pg.query<{ column_name: string }>(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'export_jobs'
        AND column_name IN ('id', 'scope_enforced')
    `)
    expect(columns.rows).toEqual([{ column_name: 'id' }])
    const index = await pg.query(
      "SELECT to_regclass('public.import_jobs_error_resource_id_idx') AS name",
    )
    expect(index.rows).toEqual([{ name: 'import_jobs_error_resource_id_idx' }])
    const insertJob = (etag: string | null, versionId: string | null) =>
      pg.query(
        `INSERT INTO import_jobs
          (owner_id, job_type, original_filename, source_object_key, source_etag, source_version_id)
          VALUES ($1, 'users', 'test.csv', 'imports/test.csv', $2, $3)
          RETURNING id`,
        [ownerId, etag, versionId],
      )
    await expect(insertJob('etag', null)).resolves.toMatchObject({ affectedRows: 1 })
    await expect(insertJob(null, 'version')).resolves.toMatchObject({ affectedRows: 1 })
    await expect(insertJob(null, null)).rejects.toMatchObject({
      code: '23514',
      constraint,
    })
    await expect(insertJob('', '')).rejects.toMatchObject({
      code: '23514',
      constraint,
    })
  } finally {
    await pg.close()
  }
}, 10_000)
