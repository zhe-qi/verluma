import process from 'node:process'

import { defineConfig } from 'drizzle-kit'

// 本项目迁移只走 `drizzle-kit generate`，因此 push 专用选项（`strict` / `verbose`）一律不声明。
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema/index.ts',
  out: './migrations',
  dbCredentials: {
    url:
      process.env.DATABASE_MIGRATE_URL ??
      process.env.DATABASE_URL ??
      'postgres://postgres:postgres@localhost:5432/verluma',
  },
})
