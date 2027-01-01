import { readFile } from 'node:fs/promises'
import process from 'node:process'

import postgres from 'postgres'

import { contextBindingSql } from './policy.ts'

async function bind() {
  const file = process.argv[2]
  if (!file || process.argv.length !== 3) {
    throw new Error('用法：pnpm --filter @verluma/db db:context:bind <角色映射.json>')
  }
  const statement = contextBindingSql(JSON.parse(await readFile(file, 'utf8')))
  const url = process.env.DATABASE_MIGRATE_URL
  if (!url) {
    throw new Error('请用 DATABASE_MIGRATE_URL 指定上下文对象所有者的连接。')
  }
  const sql = postgres(url, { max: 1 })
  try {
    await sql.begin(async (tx) => {
      await tx`SET LOCAL lock_timeout = '5s'`
      await tx`SET LOCAL statement_timeout = '30s'`
      await tx`SET LOCAL search_path = pg_catalog, public, pg_temp`
      await tx`SELECT pg_advisory_xact_lock(hashtext('verluma:migrations'))`
      await tx.unsafe(statement)
    })
  } finally {
    await sql.end()
  }
  process.stdout.write('上下文角色绑定成功，请保存本次 next 完整映射供下次重绑使用。\n')
}

bind().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`上下文角色绑定失败：${message}\n`)
  process.exitCode = 1
})
