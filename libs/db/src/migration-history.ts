import { readMigrationFiles, type MigrationMeta } from 'drizzle-orm/migrator'

type Migration = Pick<MigrationMeta, 'name' | 'hash'>

/** 与官方迁移器共用目录解析、文件排序和 SQL 摘要算法。 */
export function readRequiredMigrations(migrationsFolder: string): Migration[] {
  const migrations = readMigrationFiles({ migrationsFolder })
  if (migrations.length === 0) {
    throw new Error('发布包缺少数据库迁移，请检查迁移目录和镜像内容。')
  }
  return migrations.map(({ name, hash }) => ({ name, hash }))
}

/** 只要求本版依赖的迁移。滚动发布时，旧实例可能看到后续版本已经应用的记录。 */
export function assertMigrationHistory(
  required: readonly Migration[],
  applied: readonly { name: string | null; hash: string }[],
  phase: 'before-migrate' | 'ready',
): void {
  const history = new Map<string, string>()
  for (const { name, hash } of applied) {
    if (!name || history.has(name)) {
      throw new Error('迁移记录缺少名称或名称重复，请核对数据库迁移历史。')
    }
    history.set(name, hash)
  }
  const pending: string[] = []
  for (const { name, hash } of required) {
    if (!history.has(name)) {
      pending.push(name)
    } else if (history.get(name) !== hash) {
      throw new Error(
        `已执行迁移的校验和不一致：${name}。请核对发布包与目标库，恢复原迁移文件并用增量迁移修正。禁止直接改写迁移记录。`,
      )
    }
  }
  if (phase === 'ready' && pending.length > 0) {
    throw new Error(
      `数据库缺少本版迁移：${pending.join('、')}。请先独立执行 node apps/api/dist/migrate.js。`,
    )
  }
}
