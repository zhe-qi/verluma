import { getTableConfig } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/pglite'
import { expect, it } from 'vitest'

import { useMigratedTestDb } from './migrated-test-db.ts'
import * as schema from './schema/index.ts'

const getPg = useMigratedTestDb()

it('导出任务移除旧范围列，导入任务要求提供 ETag 或对象版本', async () => {
  const constraint = 'import_jobs_source_identity_required'
  expect(getTableConfig(schema.importJobs).checks.map((check) => check.name)).toContain(constraint)

  const pg = getPg()
  const db = drizzle({ client: pg })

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
}, 10_000)

it('新协议拒绝非法阶段、负进度和缺失完成时间的终态', async () => {
  const pg = getPg()
  await pg.exec(`
 insert into "user"(name,username) values ('测试','fixture');
 insert into import_jobs(owner_id,job_type,source_etag,source_object_key,original_filename,protocol_version)
 select id,'users','v','key','file',1 from "user";
 insert into export_jobs(owner_id,job_type,protocol_version) select id,'users',1 from "user";
 `)
  const checkJob = async (table: string) => {
    await Promise.all(
      ["stage='unknown'", 'attempts=-1', "status='succeeded',stage='done'"].map(async (patch) => {
        await expect(pg.exec(`update ${table} set ${patch}`)).rejects.toMatchObject({
          code: '23514',
        })
      }),
    )
    await pg.exec(`update ${table} set status='succeeded',stage='done',completed_at=now()`)
  }
  await checkJob('import_jobs')
  await checkJob('export_jobs')
  await expect(pg.exec('update import_jobs set checkpoint=-1')).rejects.toMatchObject({
    code: '23514',
  })
})
