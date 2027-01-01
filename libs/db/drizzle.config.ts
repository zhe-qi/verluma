import process from 'node:process'

import { defineConfig } from 'drizzle-kit'

// module:context-engine
import { contextPushOptions } from './src/context-engine/policy.ts'

// endmodule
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
  // module:context-engine
  // Kit 无法还原采纳区间的排斥约束，该表只走版本化迁移。
  ...contextPushOptions(true, isPush),
  // endmodule
  dbCredentials: { url },
})
