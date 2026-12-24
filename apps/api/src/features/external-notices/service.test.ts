import { randomUUID } from 'node:crypto'

import { assert, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { Effect, Layer } from 'effect'
import { afterEach, vi } from 'vitest'

import { delegationCheckLayer } from '#features/external/service'
import { propose, reviewProposal } from '#features/proposals/service'
import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { ExternalAuthority } from '#infra/external-authority'
import type { ExternalConfig } from '#infra/external-config'
import { registerExternalClients } from '#infra/external-register'
import { SessionStoreService } from '#infra/session-store'
import { currentInstant } from '#shared/current-instant'
import { ModuleRegistry } from '#shared/module-manifest'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { whileWriterHoldsLock } from '#testing/postgres-lock'
import { hatchetLayerStub, redisLayerStub } from '#testing/stubs/index'
import {
  auditLogs,
  notices,
  oauthClients,
  oauthConsents,
  proposals,
  users,
} from '@verluma/db/schema'

import { moduleRegistry } from '../../composition/modules.gen.ts'

const url = process.env['VERLUMA_PROPOSAL_TEST_DATABASE_URL']
afterEach(() => vi.unstubAllEnvs())

// 仅在隔离提案库运行。用两条连接等待实际行锁，分别覆盖两种提交顺序。
it.live.skipIf(!url)('撤销先提交则拒绝确认，确认先提交则撤销等待并保留唯一的草稿审计', () => {
  vi.stubEnv('AGENT_WRITES', 'enabled')
  const clientId = randomUUID()
  const dbLayer = DbService.layerPostgres(url!, { max: 2 })
  const issuer = 'https://' + clientId + '.example.test/api/auth'
  const resource = new URL('/api/admin/mcp', issuer).href
  const scopes = ['notice:read', 'notice:propose'] as const
  const config: ExternalConfig = {
    issuer,
    resource,
    secret: randomUUID(),
    admin: 'https://admin.example.test',
    clients: [
      {
        clientId,
        name: '并发确认测试',
        redirectUris: ['http://127.0.0.1:4200/return'],
        scopes: [...scopes],
      },
    ],
  }
  return Effect.gen(function* () {
    const db = yield* DbService
    const subject = randomUUID()
    const session = randomUUID()
    yield* db.use((d) =>
      d
        .insert(users)
        .values({ id: subject, username: subject, name: '模拟操作员', isSuperAdmin: true }),
    )
    const user = (yield* loadPrincipalFromDb(subject, true))!
    yield* (yield* SessionStoreService).seedSession({
      id: session,
      token: randomUUID(),
      userId: subject,
      expiresAt: (yield* currentInstant).add({ hours: 1 }),
    })
    yield* registerExternalClients(db, config)
    const [client] = yield* db.use((d) =>
      d
        .select({ id: oauthClients.id })
        .from(oauthClients)
        .where(eq(oauthClients.clientId, clientId)),
    )
    yield* Effect.gen(function* () {
      for (const first of ['revoke', 'confirm']) {
        const id = randomUUID()
        const consent = randomUUID()
        const callId = randomUUID()
        yield* db.use((d) =>
          d.insert(notices).values({ id, title: '原稿', content: '正文', publisherId: subject }),
        )
        yield* db.use((d) =>
          d.insert(oauthConsents).values({
            id: consent,
            userId: subject,
            clientId,
            resources: [resource],
            scopes: [...scopes],
          }),
        )
        const receipt = yield* propose(
          { kind: 'notice', id, title: '新稿' },
          {
            source: 'external',
            key: randomUUID(),
            callId,
            client: clientId,
            delegation: {
              subject,
              clientId,
              clientUuid: client!.id,
              session,
              consent,
              resource,
              issuer,
              scopes,
            },
          },
        )
        const card = yield* reviewProposal(receipt.id)
        const confirm = reviewProposal(receipt.id, {
          id: receipt.id,
          version: card.version,
          digest: card.digest,
          decision: { action: 'confirm' },
        })
        const revoke = db.use((d) => d.delete(oauthConsents).where(eq(oauthConsents.id, consent)))
        if (first === 'revoke') {
          const denied = yield* whileWriterHoldsLock(revoke, Effect.flip(confirm))
          assert.strictEqual(denied.code, 'NOT_FOUND')
        } else {
          yield* whileWriterHoldsLock(confirm, revoke)
        }
        const [proposal] = yield* db.use((d) =>
          d.select().from(proposals).where(eq(proposals.id, receipt.id)),
        )
        const [draft] = yield* db.use((d) => d.select().from(notices).where(eq(notices.id, id)))
        const logs = yield* db.use((d) =>
          d
            .select({ id: auditLogs.id, action: auditLogs.action })
            .from(auditLogs)
            .where(eq(auditLogs.resourceId, id)),
        )
        assert.strictEqual(proposal?.callId, callId)
        assert.strictEqual(proposal?.state, first === 'confirm' ? 'confirmed' : 'pending')
        assert.strictEqual(draft?.status, 'draft')
        assert.strictEqual(draft?.title, first === 'confirm' ? '新稿' : '原稿')
        assert.deepEqual(
          logs.map((log) => log.action),
          first === 'confirm' ? ['notice:update'] : [],
        )
        assert.deepEqual(
          proposal?.auditIds ?? [],
          logs.map((log) => log.id),
        )
      }
    }).pipe(
      Effect.provideService(CurrentActor, user),
      Effect.provideService(CurrentRequestContext, {
        user,
        sessionId: session,
        authMode: 'cookie',
        traceId: randomUUID(),
        ipAddress: null,
        userAgent: null,
      }),
    )
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        dbLayer,
        AuthzService.layer,
        AuditService.layerLive.pipe(Layer.provide(dbLayer)),
        SessionStoreService.layer.pipe(Layer.provide(dbLayer)),
        Layer.succeed(ModuleRegistry, moduleRegistry),
        Layer.succeed(ExternalAuthority, config),
        delegationCheckLayer,
        hatchetLayerStub(),
        redisLayerStub(),
      ),
    ),
  )
})
