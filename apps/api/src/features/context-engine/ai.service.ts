import { randomUUID } from 'node:crypto'

import { Effect, Exit, Layer } from 'effect'
import { z } from 'zod'

import {
  hindsightProvider,
  preferenceLabels,
  type MemoryProvider,
} from '#infra/context-engine/hindsight'
import { assertOutsideTransaction, DbService } from '#infra/db.layer'
import type { AppEnv } from '#infra/env'
import { defineEffectTask, defineTaskDescriptor, HatchetService } from '#infra/hatchet.layer'
import { recordWorkflowIntents } from '#infra/outbox'
import { SessionStoreService } from '#infra/session-store'
import { PersonalMemory, type PersonalMemoryPort } from '#shared/ai/memory'
import { lockApprovalBusinessActor } from '#shared/approval-bindings'
import { appError } from '#shared/errors'
import { reauthorizeLockedActor } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { CurrentTenant } from '#shared/tenant'
import { ChangeAiMemorySchema, type AiMemoryState } from '@verluma/contract'

import { memoryRepo } from './ai.repo.ts'

const sync = defineTaskDescriptor(
  'context-engine.memory',
  z.strictObject({
    document: z.uuidv4().optional(),
    outboxEventId: z.uuid().optional(),
  }),
)

const unavailable = () => appError('UNPROCESSABLE_ENTITY', { reason: '个人记忆未启用或服务不可用' })
const authorized = Effect.fnUntraced(function* (id: string) {
  yield* lockApprovalBusinessActor(id, 'ai:use')
  yield* reauthorizeLockedActor(id, 'context:read')
})

const owner = Effect.fnUntraced(function* (manage = false) {
  const { id } = yield* CurrentActor
  const request = yield* CurrentRequestContext
  if (
    !request?.sessionId ||
    request.authMode !== 'cookie' ||
    request.user?.id !== id ||
    (yield* Effect.serviceOption(CurrentTenant))._tag === 'Some'
  ) {
    return yield* appError('UNAUTHORIZED')
  }
  if (manage) {
    yield* lockApprovalBusinessActor(id, 'ai:use')
  } else {
    yield* authorized(id)
  }
  if (
    !(yield* (yield* SessionStoreService).hasActiveSession(request.sessionId, id, { lock: true }))
  ) {
    return yield* appError('UNAUTHORIZED')
  }
  return id
})

const readCurrent = Effect.fnUntraced(function* () {
  const db = yield* DbService
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const id = yield* owner()
      const [row] = yield* memoryRepo(db).profile(id)
      return row?.enabled && row.synced && row.preference && row.document
        ? {
            bank: row.bank,
            document: row.document,
            preference: row.preference,
            version: row.version,
          }
        : undefined
    }),
  )
})

export function personalMemory(
  remote: MemoryProvider | undefined,
  policies: ReadonlySet<string>,
): PersonalMemoryPort {
  const manage = Effect.fnUntraced(function* (
    request?: Parameters<PersonalMemoryPort['change']>[0],
  ) {
    const db = yield* DbService
    return yield* db.withTransaction(
      Effect.gen(function* () {
        const id = yield* owner(true)
        const repo = memoryRepo(db)
        const permission = yield* reauthorizeLockedActor(id, 'context:read').pipe(Effect.result)
        const available = !!remote && permission._tag === 'Success'
        if (request) {
          if (!ChangeAiMemorySchema.safeParse(request).success) {
            return yield* appError('VALIDATION_ERROR')
          }
          if (request.change !== 'delete' && request.change !== 'pause' && !available) {
            return yield* unavailable()
          }
          const work = yield* repo.change(id, request)
          if (remote && work.length) {
            yield* recordWorkflowIntents(
              db,
              yield* HatchetService,
              sync,
              work.map(({ document }) => ({
                subjectId: document,
                dedupeKey: document,
                input: { document },
              })),
            )
          }
        }
        const [row] = yield* repo.profile(id)
        return {
          available,
          enabled: row?.enabled ?? true,
          version: row?.version ?? 0,
          preference: row?.preference ?? null,
          status: !row?.preference ? 'empty' : row.synced ? 'saved' : 'pending',
          cleanupPending: row?.cleanupPending ?? false,
        } satisfies AiMemoryState
      }),
    )
  })

  // 已撤销的文档仅允许删除，账号失效或必须改密也不能阻塞清理。
  const verifyAccess = Effect.fnUntraced(function* (userId: string, key: string) {
    const access = yield* authorized(userId).pipe(Effect.result)
    if (access._tag === 'Success') {
      return true
    }
    if (['PASSWORD_CHANGE_REQUIRED', 'TWO_FACTOR_REQUIRED'].includes(access.failure.code)) {
      return false
    }
    if (!['FORBIDDEN', 'UNAUTHORIZED', 'ACCOUNT_DISABLED'].includes(access.failure.code)) {
      return yield* Effect.fail(access.failure)
    }
    yield* memoryRepo(yield* DbService).invalidate(userId, key)
    return true
  })

  const synchronize: PersonalMemoryPort['synchronize'] = Effect.fnUntraced(function* (
    document?: string,
  ) {
    if (!remote) {
      return { processed: 0 }
    }
    yield* assertOutsideTransaction('个人偏好同步')
    const db = yield* DbService
    const repo = memoryRepo(db)
    const due = yield* repo.due(document)
    let processed = 0
    for (const item of due) {
      const { userId, document: key } = item
      const claim = randomUUID()
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const claimed = yield* db.withTransaction(
            Effect.gen(function* () {
              if (!item.revoked && !(yield* verifyAccess(userId, key))) {
                yield* repo.defer(key)
                return
              }
              const [row] = yield* repo.claim(userId, key, claim)
              return row
            }),
          )
          if (!claimed) {
            return
          }
          processed++
          const { bank, preference, enabled, synced } = claimed
          if (preference && (!enabled || synced)) {
            yield* repo.finish(key, claim, 'review', true)
            return
          }
          const action = preference ? 'retain' : 'remove'
          const outcome = yield* restore(
            Effect.tryPromise((signal) =>
              preference
                ? remote.retain(bank, key, preferenceLabels[preference], signal)
                : remote.remove(bank, key, signal),
            ),
          ).pipe(Effect.exit)
          yield* db.withTransaction(
            Effect.gen(function* () {
              const valid = !preference || (yield* verifyAccess(userId, key))
              const confirmed = yield* repo.finish(
                key,
                claim,
                action,
                valid && Exit.isSuccess(outcome),
              )
              if (!confirmed.length && preference) {
                yield* repo.lateWrite(key)
              }
            }),
          )
          if (Exit.isFailure(outcome)) {
            yield* Effect.logWarning('个人偏好同步未确认，已保留重试', { action })
          }
        }),
      )
    }
    return { processed }
  })

  return {
    get: manage(),
    change: manage,
    command: Effect.fnUntraced(function* (intent: string) {
      const state = yield* manage()
      const command = intent
        .trim()
        .replace(/^请/u, '')
        .replace(/[。？！!?]$/u, '')
      if (/^(?:查看我的长期偏好|我保存了什么偏好|我的长期偏好是什么)$/u.test(command)) {
        if (!state.preference) {
          return state.cleanupPending
            ? '本地偏好已删除，远端清理尚未确认。'
            : '目前没有保存的个人偏好。'
        }
        if (!state.enabled) {
          return '个人偏好已暂停使用。'
        }
        if (state.status === 'pending') {
          return '个人偏好仍在等待同步。'
        }
        if (!remote || !state.available) {
          return '记忆服务未启用，暂时无法核实已保存的偏好。'
        }
        const row = yield* readCurrent()
        if (!row) {
          return '没有可使用的个人偏好。'
        }
        const result = yield* Effect.tryPromise((signal) => remote.recall(row.bank, signal)).pipe(
          Effect.result,
        )
        if (result._tag === 'Failure' || !result.success.includes(row.document)) {
          return '未能从记忆服务核实偏好，请稍后重试。'
        }
        const fresh = yield* readCurrent()
        return fresh?.version === row.version && fresh.document === row.document
          ? '你保存的个人偏好是“' + preferenceLabels[fresh.preference] + '”。'
          : '偏好已发生变化，请重新查看。'
      }
      const entry = Object.entries(preferenceLabels).find(
        ([, label]) => command === '记住' + label || command === '记住我的偏好：' + label,
      )
      const change =
        command === '删除我的长期偏好'
          ? 'delete'
          : command === '暂停使用我的长期偏好'
            ? 'pause'
            : command === '恢复使用我的长期偏好'
              ? 'resume'
              : entry?.[0]
      if (!change) {
        return '只支持明确保存预设的展示偏好。请在助手的个人长期偏好中选择并确认。'
      }
      if (change !== 'pause' && change !== 'delete' && !state.available) {
        return '个人记忆服务未启用，未保存或恢复偏好。'
      }
      if (!state.enabled && entry) {
        return '请先恢复使用个人长期偏好。'
      }
      const result = yield* manage(
        ChangeAiMemorySchema.parse({ expectedVersion: state.version, change }),
      )
      if (change === 'delete') {
        return result.cleanupPending
          ? '本地偏好已删除，远端清理尚未确认。'
          : '目前没有保存的个人偏好。'
      }
      if (change === 'pause') {
        return '已停止使用个人偏好，保留已登记的内容。'
      }
      if (change === 'resume') {
        return '已恢复使用个人偏好。'
      }
      return '已登记个人偏好，正在等待远端同步确认。'
    }),
    synchronize,
    recall: (policy, preferences) =>
      Effect.gen(function* () {
        if (!remote || !policies.has(policy) || !preferences.length) {
          return
        }
        yield* assertOutsideTransaction('召回个人偏好')
        const current = yield* readCurrent()
        if (!current || !preferences.includes(current.preference)) {
          return
        }
        const keys = yield* Effect.tryPromise((signal) => remote.recall(current.bank, signal)).pipe(
          Effect.catch(() =>
            Effect.logWarning('个人偏好召回未确认，本轮跳过').pipe(
              Effect.as([] as readonly string[]),
            ),
          ),
        )
        if (!keys.includes(current.document)) {
          return
        }
        return {
          document: current.document,
          version: current.version,
          preference: current.preference,
        }
      }).pipe(
        Effect.timeout('1500 millis'),
        Effect.catch(() => Effect.succeed(undefined)),
      ),
    validate: (candidate, policy) =>
      Effect.gen(function* () {
        if (!remote || !policies.has(policy)) {
          return
        }
        const row = yield* readCurrent()
        if (
          row?.document === candidate.document &&
          row.version === candidate.version &&
          row.preference === candidate.preference
        ) {
          return preferenceLabels[row.preference]
        }
      }).pipe(
        Effect.timeout('1500 millis'),
        Effect.catch(() => Effect.succeed(undefined)),
      ),
  }
}

function configured(env: AppEnv) {
  if (!env.CONTEXT_DATABASE_URL || !env.CONTEXT_DATABASE_ROLES) {
    return
  }
  return hindsightProvider({
    mode: env.CONTEXT_HINDSIGHT_MODE ?? 'disabled',
    url: env.CONTEXT_HINDSIGHT_URL,
    key: env.CONTEXT_HINDSIGHT_KEY,
    approved: env.CONTEXT_HINDSIGHT_APPROVED === true,
  })
}
export function personalMemoryLayer(env: AppEnv) {
  const remote = configured(env)
  const policies = new Set(
    env.CONTEXT_HINDSIGHT_MODEL_POLICIES?.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
  return Layer.effect(
    PersonalMemory,
    Effect.gen(function* () {
      if (env.CONTEXT_HINDSIGHT_MODE === 'remote' && !remote) {
        yield* Effect.logWarning('个人记忆不可用，请核对上下文、服务地址、密钥和外发批准')
      }
      return personalMemory(remote, policies)
    }),
  )
}

export function memoryTasks() {
  return [
    defineEffectTask({
      ...sync,
      description: '同步本人确认的展示偏好，优先核对撤销和待清理版本',
      enabled: (env) => !!configured(env),
      outbox: true,
      onCrons: ['* * * * *'],
      executionTimeout: '240s',
      isIdle: (result) => result.processed === 0,
      run: ({ document }) =>
        Effect.flatMap(
          PersonalMemory,
          (port) => port?.synchronize(document) ?? Effect.succeed({ processed: 0 }),
        ),
    }),
  ]
}
