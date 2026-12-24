import { stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import process from 'node:process'

import { Effect } from 'effect'

const toError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error(String(cause))

const isDirectory = (candidate: string) =>
  Effect.tryPromise({
    try: () => stat(candidate, { throwIfNoEntry: false }),
    catch: toError,
  }).pipe(Effect.map((info) => info?.isDirectory() ?? false))

export const resolveMigrationsDir = Effect.fn('resolveMigrationsDir')(function* (
  override?: string,
) {
  if (override) {
    return resolve(override)
  }
  if (process.env.MIGRATIONS_DIR) {
    return resolve(process.env.MIGRATIONS_DIR)
  }

  const baseDir = dirname(import.meta.filename)
  const candidates = [
    resolve(baseDir, '..', 'migrations'),
    resolve(baseDir, '..', '..', '..', 'libs', 'db', 'migrations'),
    resolve(process.cwd(), 'libs', 'db', 'migrations'),
    resolve(process.cwd(), 'migrations'),
  ]

  for (const candidate of candidates) {
    if (yield* isDirectory(candidate)) {
      return candidate
    }
  }

  return yield* Effect.fail(new Error(`未找到数据库迁移目录，已尝试：\n${candidates.join('\n')}`))
})
