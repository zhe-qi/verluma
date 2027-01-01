import { randomUUID } from 'node:crypto'

import { sql } from 'drizzle-orm'
import { Effect, Layer } from 'effect'

import { ContextDatabase } from '#features/context-engine/ports'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import type { HatchetService } from '#infra/hatchet.layer'
import type { RedisService } from '#infra/redis.layer'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { createPgliteTestHarness } from '#testing/pglite-harness'
import { createHatchetStub } from '#testing/stubs/hatchet.stub'
import { redisLayerStub } from '#testing/stubs/redis.stub'
import type { Permission } from '@verluma/contract'

import { contextRoleSql } from '../../../../../libs/db/src/context-engine/policy.ts'

export const roles = {
  app: 'ce_app',
  source: 'ce_source',
  reader: 'ce_reader',
  revoker: 'ce_revoker',
  intake: 'ce_intake',
  worker: 'ce_worker',
  publisher: 'ce_publisher',
}

export const identity = Effect.fnUntraced(function* (extra: readonly Permission[] = []) {
  const actions = ['context:read', 'context:write', ...extra]
  const db = yield* DbService
  const id = randomUUID()
  const sessionId = randomUUID()
  const role = randomUUID()
  yield* db.executeRows(
    sql`INSERT INTO public."user"(id,username,name) VALUES (${id},${id},'测试编辑')`,
  )
  yield* db.executeRows(
    sql`INSERT INTO roles(id,name,code,permissions) VALUES (${role},'资料管理',${role},ARRAY[${sql.join(
      actions.map((action) => sql`${action}`),
      sql`,`,
    )}])`,
  )
  yield* db.executeRows(sql`INSERT INTO user_roles(user_id,role_id) VALUES (${id},${role})`)
  yield* db.executeRows(
    sql`INSERT INTO "session"(id,user_id,token,expires_at) VALUES (${sessionId},${id},${randomUUID()},clock_timestamp()+interval '1 hour')`,
  )
  const user = yield* loadPrincipalFromDb(id, true)
  if (!user) {
    return yield* Effect.die('未加载测试主体')
  }
  return {
    id,
    role,
    sessionId,
    as: <A, E, R>(effect: Effect.Effect<A, E, R>, traceId: string = randomUUID()) =>
      effect.pipe(
        Effect.provideService(CurrentActor, user),
        Effect.provideService(CurrentRequestContext, {
          traceId,
          user,
          sessionId,
          authMode: 'cookie',
          ipAddress: null,
          userAgent: null,
        }),
      ),
  }
})

type PublishedTest<A, E> = Effect.Effect<
  A,
  E,
  DbService | AuthzService | HatchetService | RedisService
>
export function publishedHarness<A, E>(
  test:
    | PublishedTest<A, E>
    | ((pg: Awaited<ReturnType<typeof createPgliteTestHarness>>['pg']) => PublishedTest<A, E>),
) {
  const local = { ...roles, app: 'app_user' }
  return Effect.acquireUseRelease(
    Effect.promise(() => createPgliteTestHarness()),
    (harness) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          harness.pg.exec(`CREATE ROLE ce_source; CREATE ROLE ce_reader; CREATE ROLE ce_revoker;
      CREATE ROLE ce_intake; CREATE ROLE ce_worker; CREATE ROLE ce_publisher;`),
        )
        yield* Effect.promise(() => harness.pg.exec(contextRoleSql(local, null)))
        const services = Layer.mergeAll(
          harness.dbLayer,
          AuthzService.layer,
          createHatchetStub(false).layer,
          redisLayerStub(),
        )
        const program = typeof test === 'function' ? test(harness.pg) : test
        return yield* program.pipe(
          Effect.provide(
            Layer.effect(
              ContextDatabase,
              Effect.map(DbService, (db) => ({
                db,
                roles: local,
                wakeup: () => Effect.void,
              })),
            ).pipe(Layer.provideMerge(services)),
          ),
        )
      }),
    (harness) => Effect.promise(() => harness.close()),
  )
}
