import { Context, Effect, Option } from 'effect'

import { AuditService, withAuditActor } from '#infra/audit.layer'
import type { ModelProvider } from '#infra/context-engine/models'
import type { ContextParser } from '#infra/context-engine/parse'
import type { RetrievalPolicy } from '#infra/context-engine/retrieval'
import { assertOutsideTransaction, DbService, type DbServiceShape } from '#infra/db.layer'
import { IdempotencyService } from '#infra/idempotency.layer'
import { SessionStoreService } from '#infra/session-store'
import type { AssemblyPolicy } from '#shared/context-engine/assembly'
import { assertDataScopeAccess } from '#shared/data-scope/access'
import { appError } from '#shared/errors'
import { reauthorizeLockedActor } from '#shared/principal-loader'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import { CurrentTenant } from '#shared/tenant'
import type { ContextAssessmentInput, ContextAssessment, ContextEvidence } from '@verluma/contract'

import type { Segment } from './logic.ts'
import { contextAccessRepo } from './repo.ts'

interface Runtime {
  readonly parser?: ContextParser
  readonly retrieval?: RetrievalPolicy
  readonly segment?: Segment
  readonly db: DbServiceShape
  readonly roles: {
    app: string
    source: string
    reader?: string
    intake?: string
    revoker?: string
    worker?: string
    publisher?: string
  }
  readonly wakeup: (ids: readonly string[]) => Effect.Effect<void>
}

export const ContextDatabase = Context.Reference<Runtime | undefined>(
  '@verluma/api/context-engine/database',
  { defaultValue: () => undefined },
)
const transaction = Context.Reference<Runtime | undefined>(
  '@verluma/api/context-engine/transaction',
  { defaultValue: () => undefined },
)

const unavailable = () => appError('UNPROCESSABLE_ENTITY', { reason: '上下文引擎当前不可用' })

// 每个角色仅在同一连接的本次事务内生效。禁止从外部事务进入，禁止借用普通应用池。
export const withContextTransaction = Effect.fnUntraced(function* <A, E, R>(
  run: (runtime: Runtime) => Effect.Effect<A, E, R>,
  isolationLevel?: 'repeatable read',
) {
  yield* assertOutsideTransaction('上下文引擎')
  const runtime = yield* ContextDatabase
  if (!runtime || Option.isSome(yield* Effect.serviceOption(CurrentTenant))) {
    return yield* unavailable()
  }
  return yield* runtime.db.withTransaction(
    run(runtime).pipe(
      Effect.provideService(transaction, runtime),
      Effect.provideService(DbService, runtime.db),
    ),
    { localRole: runtime.roles.app, isolationLevel },
  )
})

export const switchRole = Effect.fnUntraced(function* (role: keyof Runtime['roles']) {
  const tx = yield* transaction
  const name = tx?.roles[role]
  if (!tx || !name) {
    return yield* unavailable()
  }
  yield* contextAccessRepo(tx.db).role(name)
})

// 仅在有资料凭据的正式提交中使用。业务段仍以普通应用角色执行，所有捕获连接的
// 写入服务均重绑到同库同事务。禁止从现有事务进入，不能跨池套用 CurrentTx。
export function withReviewedTransaction<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return withContextTransaction(() =>
    effect.pipe(
      Effect.provide(
        [SessionStoreService.layer, AuditService.layerLive, IdempotencyService.layer],
        { local: true },
      ),
    ),
  )
}

export const withPublicationLock = Effect.fnUntraced(function* <E, R>(
  check: (workspaceId: string) => Effect.Effect<boolean, E, R>,
) {
  const runtime = yield* transaction
  if (!runtime || Option.getOrUndefined(yield* Effect.serviceOption(DbService)) !== runtime.db) {
    return yield* unavailable()
  }
  // 检查失败由保存点回退角色。成功时恢复应用角色，把空间锁保留到业务事务结束。
  return yield* runtime.db.withTransaction(
    Effect.gen(function* () {
      yield* switchRole('source')
      const [space] = yield* contextAccessRepo(runtime.db).lockPublication()
      const valid = space ? yield* check(space.id) : false
      yield* switchRole('app')
      return valid
    }).pipe(
      Effect.provide(SessionStoreService.layer, { local: true }),
      Effect.provideService(DbService, runtime.db),
    ),
  )
})

const checkActor = Effect.fnUntraced(function* (
  id: string,
  action: 'context:read' | 'context:write' | 'context:share',
  session?: string,
) {
  yield* switchRole('app')
  yield* contextAccessRepo(yield* DbService).lockActor(id)
  if (
    session &&
    !(yield* (yield* SessionStoreService).hasActiveSession(session, id, { lock: true }))
  ) {
    return yield* appError('UNAUTHORIZED')
  }
  return yield* reauthorizeLockedActor(id, action)
})

export const refreshActor = Effect.fnUntraced(function* (
  action: 'context:read' | 'context:write' | 'context:share',
) {
  const actor = yield* CurrentActor
  const request = yield* CurrentRequestContext
  if (!request?.sessionId || request.user?.id !== actor.id || request.authMode === 'public') {
    return yield* appError('UNAUTHORIZED')
  }
  return yield* checkActor(actor.id, action, request.sessionId)
})

export const lockDocument = Effect.fnUntraced(function* (documentId: string, workspaceId?: string) {
  yield* switchRole('source')
  const [row] = yield* contextAccessRepo(yield* DbService).lockDocument(documentId, workspaceId)
  if (!row) {
    return yield* appError('DATA_SCOPE_DENIED', { resource: '文档' })
  }
  return row
})

// SessionStore 和 AuditService 的实现会捕获建层时的连接。必须用本次事务所在的池装配。
export function withRequest<A, E, R>(
  action: 'context:read' | 'context:write' | 'context:share',
  run: (actor: AuthenticatedUser, runtime: Runtime) => Effect.Effect<A, E, R>,
) {
  return withContextTransaction((runtime) =>
    Effect.gen(function* () {
      const actor = yield* refreshActor(action)
      return yield* run(actor, runtime).pipe(withAuditActor(actor))
    }).pipe(Effect.provide([SessionStoreService.layer, AuditService.layerLive], { local: true })),
  )
}

export const asWorker = Effect.fnUntraced(function* <A, E, R>(
  role: 'worker' | 'publisher',
  run: (db: DbServiceShape) => Effect.Effect<A, E, R>,
) {
  const execute = (rt: Runtime) => switchRole(role).pipe(Effect.andThen(() => run(rt.db)))
  const tx = yield* transaction
  return yield* tx ? execute(tx) : withContextTransaction(execute)
})

export function withBuildAccess<A, E, R>(
  actorId: string,
  workspaceId: string,
  documentId: string,
  run: Effect.Effect<A, E, R>,
) {
  return withContextTransaction(() =>
    Effect.gen(function* () {
      const row = yield* lockDocument(documentId, workspaceId)
      const actor = yield* checkActor(actorId, 'context:write')
      yield* assertDataScopeAccess(actor, 'context:write', { ...row, resourceLabel: '文档' })
      if (!row.enabled) {
        return yield* appError('UNPROCESSABLE_ENTITY', { reason: '文档已停用' })
      }
      return yield* run
    }).pipe(Effect.provide(SessionStoreService.layer, { local: true })),
  )
}

// 接口面向受信任的服务端适配器。独立系统自行维护索引，并在快照、搜索和打开时执行本身的 ACL。
interface SourceReader {
  userId: string
  roleIds: readonly string[]
  departmentIds: readonly string[]
}

/** 独立引擎必须在这个快照下完成查询并原样交回 binding，旧缓存不能套用新的调用时点。 */
export interface ExternalWindow {
  generation: string
  binding: string
  validAt: string
  knownAt: string
}

interface EvidenceRead {
  binding: string
  asOf?: ContextAssessmentInput['asOf']
  window?: ExternalWindow
}

interface ExternalBase {
  readonly id: string
  snapshot: (
    reader: SourceReader,
    input: ContextAssessmentInput,
    signal: AbortSignal,
  ) => Promise<{
    generation: string
    recheckAt?: string
    /** 仅全量任务需要，按原生引用排序的 JSON 数组的 SHA-256。 */
    inventory?: { visible: number; digest: string }
  }>
  read: (
    reader: SourceReader,
    refs: readonly string[],
    signal: AbortSignal,
    check: EvidenceRead,
  ) => Promise<{
    binding: string
    items: readonly ContextEvidence[]
  }>
}

export type IndependentContext =
  | (ExternalBase & {
      kind: 'source'
      search: (
        reader: SourceReader,
        input: ContextAssessmentInput,
        signal: AbortSignal,
        window: ExternalWindow,
      ) => Promise<{
        binding: string
        refs: readonly string[]
      }>
    })
  | (ExternalBase & {
      kind: 'engine'
      readonly rules: string
      assess: (
        reader: SourceReader,
        input: ContextAssessmentInput,
        signal: AbortSignal,
        window: ExternalWindow,
      ) => Promise<{
        binding: string
        packet: ContextAssessment
      }>
    })

// 只替换读取链路。没有配置内置数据库时，无须安装本地索引或配置其数据库账号。
export const ContextBackend = Context.Reference<IndependentContext | undefined>(
  '@verluma/api/context-engine/backend',
  { defaultValue: () => undefined },
)
export const ContextAssembly = Context.Reference<AssemblyPolicy | undefined>(
  '@verluma/api/context-engine/assembly',
  { defaultValue: () => undefined },
)
export const ContextModels = Context.Reference<ModelProvider | undefined>(
  '@verluma/api/context-engine/models',
  { defaultValue: () => undefined },
)

export const freshReader = Effect.fn('context-engine.freshReader')(function* () {
  yield* assertOutsideTransaction('上下文引擎')
  if (Option.isSome(yield* Effect.serviceOption(CurrentTenant))) {
    return yield* unavailable()
  }
  const actor = yield* CurrentActor
  const request = yield* CurrentRequestContext
  if (!request?.sessionId || request.user?.id !== actor.id || request.authMode === 'public') {
    return yield* appError('UNAUTHORIZED')
  }
  const sessionId = request.sessionId
  const db = yield* DbService
  return yield* db.withTransaction(
    Effect.gen(function* () {
      yield* contextAccessRepo(db).lockActor(actor.id)
      if (
        !(yield* (yield* SessionStoreService).hasActiveSession(sessionId, actor.id, { lock: true }))
      ) {
        return yield* appError('UNAUTHORIZED')
      }
      const current = yield* reauthorizeLockedActor(actor.id, 'context:read')
      return {
        userId: current.id,
        roleIds: [...new Set(current.roles.map((r) => r.id))].sort(),
        departmentIds: [...(current.departmentIds ?? [])].sort(),
      } satisfies SourceReader
    }).pipe(Effect.provide(SessionStoreService.layer)),
  )
})
