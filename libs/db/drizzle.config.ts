import process from 'node:process'

import { defineConfig } from 'drizzle-kit'

const isPush = process.argv.includes('push')
const url = isPush
  ? process.env.DATABASE_PUSH_URL
  : (process.env.DATABASE_MIGRATE_URL ??
    process.env.DATABASE_URL ??
    'postgres://postgres:postgres@localhost:5432/verluma')
if (!url) {
  throw new Error('请在根目录 .env 中设置 DATABASE_PUSH_URL，指向个人可重建的 PostgreSQL 开发库。')
}

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema/index.ts',
  out: './migrations',
  // 迁移账本由按文件执行器维护，开发时比较表结构应跳过它。
  ...(isPush && { tablesFilter: ['!__drizzle_migrations'] }),
  dbCredentials: { url },
})
