import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import process from 'node:process'

// module:context-engine
import { contextLockdownSql } from './context-engine/policy.ts'
// endmodule
const root = resolve(import.meta.dirname, '..')
const target = join(root, 'migrations')
const breakpoint = '\n--> statement-breakpoint\n'

async function build(stage: string) {
  // 两轮 Kit 必须分别加载 Schema，只在隔离副本中暂时移除依赖 pg_trgm 的索引。
  await cp(join(root, 'src'), join(stage, 'src'), { recursive: true })
  await cp(join(root, 'drizzle.config.ts'), join(stage, 'drizzle.config.ts'))
  const migrations = join(stage, 'migrations')
  async function run(...args: string[]) {
    const child = spawn(process.execPath, args, { cwd: stage, stdio: 'inherit' })
    const [code] = await once(child, 'close')
    if (code !== 0) {
      throw new Error(`生成空库基线失败，执行步骤 ${args.join(' ')}`)
    }
  }
  async function generate(name: string) {
    await run(
      join(root, 'node_modules/drizzle-kit/bin.js'),
      'generate',
      '--name',
      name,
      '--output',
      'json',
    )
    const dir = (await readdir(migrations)).find((entry) => entry.endsWith('_' + name))
    if (!dir) {
      throw new Error(`未生成 ${name} 迁移`)
    }
    return join(migrations, dir, 'migration.sql')
  }

  const authPath = join(stage, 'src/schema/auth.ts')
  const auth = await readFile(authPath, 'utf8')
  const initial = auth.replace(
    /^ *\/\/ migration:custom\r?\n[\s\S]*?^ *\/\/ endmigration\r?\n/m,
    '',
  )
  if (initial === auth) {
    throw new Error('未找到依赖 pg_trgm 的搜索索引声明')
  }
  await writeFile(authPath, initial)
  const init = await generate('init')
  await writeFile(authPath, auth)
  const custom = await generate('custom')
  const index = await readFile(custom, 'utf8')
  if (
    !index.startsWith('CREATE INDEX "user_live_search_idx"') ||
    index.includes('--> statement-breakpoint')
  ) {
    throw new Error('自定义迁移只应生成用户搜索索引，请检查 Schema 分界')
  }
  const initStatements = [await readFile(init, 'utf8')]
  const statements = [
    'CREATE EXTENSION IF NOT EXISTS pg_trgm;',
    '-- 搜索索引依赖上一步安装的扩展，此时初始迁移中的用户表仍为空表。\n' +
      '-- squawk-ignore require-concurrent-index-creation\n' +
      index,
    (await readFile(join(stage, 'src/sql/initial-guards.gen.sql'), 'utf8')).trimEnd(),
  ]
  // module:context-engine
  const contextSql = async (file: string) =>
    (await readFile(join(stage, 'src/context-engine/sql', file), 'utf8')).trimEnd()
  initStatements.unshift(await contextSql('prerequisites.sql'))
  statements.push(
    await contextSql('constraints.sql'),
    await contextSql('functions.sql'),
    contextLockdownSql,
  )
  // endmodule
  await writeFile(init, initStatements.join(breakpoint))
  await writeFile(custom, statements.join(breakpoint) + '\n')
  await run('src/generate-comments.ts')
  const folders = (await readdir(migrations)).sort()
  if (folders.map((name) => name.slice(15)).join(',') !== 'init,custom,comment') {
    throw new Error('基线迁移缺失或顺序错误')
  }
  await run('src/check-migrations.ts')
  // 再次重放包含注释的完整基线，确保没有遗漏。
  await run('src/generate-comments.ts')
  if ((await readdir(migrations)).length !== 3) {
    throw new Error('基线注释未完全生成')
  }
  await rename(migrations, target)
}

const existing = await readdir(target).catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') {
    return []
  }
  throw error
})
if (existing.length) {
  throw new Error('迁移目录非空，拒绝覆盖已有历史。已有工程请使用 db:generate 追加增量迁移。')
}
const stage = await mkdtemp(join(root, '.baseline-'))
try {
  await build(stage)
  process.stdout.write('已生成空库基线 init、custom、comment。\n')
} finally {
  await rm(stage, { recursive: true, force: true })
}
