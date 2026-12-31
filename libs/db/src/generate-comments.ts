import { writeFile } from 'node:fs/promises'
import process from 'node:process'

import { PGlite } from '@electric-sql/pglite'
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist'
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { generate } from 'drizzle-kit/cli'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'

import {
  collectComments,
  diffComments,
  introspectPgComments,
  renderCommentStatement,
} from '@verluma/db-comments'

import { commentDescriptors } from './comments.ts'

// 只对照已提交和待提交的迁移，避免个人库执行过 push 或 apply 后漏掉注释。
async function pendingComments() {
  const desired = collectComments(commentDescriptors)
  const pg = new PGlite({ extensions: { btree_gist, pg_trgm } })
  try {
    await migrate(drizzle({ client: pg }), { migrationsFolder: 'migrations' })
    const actual = await introspectPgComments(pg, desired.schemas)
    return diffComments(desired, actual)
  } finally {
    await pg.close()
  }
}

const changes = await pendingComments()
if (changes.length === 0) {
  process.stdout.write('数据库注释已是最新，无需生成迁移。\n')
} else {
  const statements = changes.map(renderCommentStatement)
  if (statements.some((sql) => sql.includes('--> statement-breakpoint'))) {
    throw new Error('数据库注释不能含有 Drizzle 迁移分隔符。')
  }
  const result = await generate({ config: 'drizzle.config.ts', custom: true, name: 'comment' })
  if (result.status !== 'ok' || !('migration_path' in result)) {
    throw new Error(`生成注释迁移失败：${JSON.stringify(result)}`)
  }
  await writeFile(
    result.migration_path,
    `-- 此文件由 db:comments:generate 自动生成，请勿手动修改。\n${statements.join('\n--> statement-breakpoint\n')}\n`,
  )
  process.stdout.write(`已生成 ${changes.length} 条数据库注释：${result.migration_path}\n`)
}
