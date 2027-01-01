import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

import { expect, it } from 'vitest'

const db = resolve(import.meta.dirname, '../../libs/db')

it('只用数据库源码重建完整基线，失败不留下半成品，重复执行不覆盖历史', async ({
  onTestFinished,
}) => {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-baseline-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  await symlink(join(db, 'node_modules'), join(dir, 'node_modules'), 'junction')
  await cp(join(db, 'src'), join(dir, 'src'), { recursive: true })
  await cp(join(db, 'drizzle.config.ts'), join(dir, 'drizzle.config.ts'))
  const generate = () =>
    execFileSync(process.execPath, ['src/generate-baseline.ts'], { cwd: dir, stdio: 'pipe' })
  const auth = join(dir, 'src/schema/auth.ts')
  const source = await readFile(auth, 'utf8')
  await writeFile(auth, source.replace('migration:custom', 'missing'))
  expect(generate).toThrow(/未找到依赖 pg_trgm/)
  expect(await readdir(dir)).not.toContain('migrations')
  expect((await readdir(dir)).some((file) => file.startsWith('.baseline-'))).toBe(false)

  await writeFile(auth, source)
  const migrations = join(dir, 'migrations')
  await mkdir(migrations)
  generate()
  expect(await readFile(auth, 'utf8')).toBe(source)
  const folders = (await readdir(migrations)).sort()
  expect(folders.map((file) => file.slice(15))).toEqual(['init', 'custom', 'comment'])
  const readSql = () =>
    Promise.all(folders.map((file) => readFile(join(migrations, file, 'migration.sql'), 'utf8')))
  const sql = await readSql()
  expect(sql[0]).toMatch(
    /CREATE FUNCTION public.context_nonblank.*CREATE TYPE context_span.*CREATE TABLE "context_chunks"/s,
  )
  expect(sql[0]).not.toContain('user_live_search_idx')
  expect(sql[1]).toMatch(
    /CREATE EXTENSION IF NOT EXISTS pg_trgm;.*CREATE INDEX "user_live_search_idx"/s,
  )
  expect(sql[1]).toContain('FORCE ROW LEVEL SECURITY')
  expect(sql[1]).toContain('CREATE TRIGGER context_revisions_guard')
  expect(sql[1]).toContain('REVOKE ALL ON FUNCTION')
  expect(sql[2]).toContain('COMMENT ON COLUMN "public"."context_revisions"')
  expect(generate).toThrow(/拒绝覆盖已有历史/)
  expect(await readSql()).toEqual(sql)
})
