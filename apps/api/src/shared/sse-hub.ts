import { randomUUID } from 'node:crypto'

import { Cause, Context, Effect, Layer, Option } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { RedisService } from '#infra/redis.layer'
import { UuidSchema } from '@verluma/contract'
import { NoticeTargetScopeSchema } from '@verluma/contract/enums'

export interface SseEventMessage {
  readonly event: string
  readonly data: Record<string, unknown>
}

type SseSubscriber = (message: SseEventMessage) => void

interface SseSubscribeOptions {
  readonly sessionId?: string | null
  readonly scope?: string | null
  readonly onRecheck?: () => void
  readonly onDisconnect?: () => void
}

interface SseHubStats {
  readonly totalConnections: number
  readonly onlineUsers: number
  readonly maxTotal: number
  readonly maxPerUser: number
}

const NoticeAudienceSchema = z.object({
  targetScope: NoticeTargetScopeSchema,
  targetDepartmentIds: z.array(UuidSchema).max(200),
  targetRoleIds: z.array(UuidSchema).max(200),
})
type NoticeAudience = z.infer<typeof NoticeAudienceSchema>

export interface SseHubServiceShape {
  /**
   * 订阅指定用户的实时通知通道（返回取消订阅函数；超单用户或全局连接上限时返回 `null`）。
   */
  readonly subscribe: (
    userId: string,
    listener: SseSubscriber,
    options?: SseSubscribeOptions,
  ) => (() => void) | null
  /** 向指定用户推送结构化 SSE 通知事件（如异步 CSV 导出完成），接入 Redis 时自动跨实例扇出 */
  readonly publish: (userId: string, message: SseEventMessage) => Effect.Effect<void>
  /** 向全部在线 SSE 连接广播结构化通知事件，接入 Redis 时自动跨实例扇出 */
  readonly publishAll: (message: SseEventMessage) => Effect.Effect<void>
  /** 向指定作用域的在线连接广播通知，接入 Redis 时自动跨实例扇出。 */
  readonly publishScope: (scope: string, message: SseEventMessage) => Effect.Effect<void>
  /** 各实例只在自身在线用户中查询公告的接收者。 */
  readonly publishNotice: (
    audience: NoticeAudience,
    message: SseEventMessage,
    options?: { readonly scope?: string },
  ) => Effect.Effect<void>
  /** 主动断开指定用户的全部在线 SSE 连接（用于禁用账号即时踢出），接入 Redis 时自动跨实例扇出 */
  readonly disconnectUser: (userId: string) => Effect.Effect<void>
  /** 主动断开指定会话的在线 SSE 连接（用于强制踢出单条会话），接入 Redis 时自动跨实例扇出 */
  readonly disconnectSession: (sessionId: string) => Effect.Effect<void>
  /** 主动断开指定作用域的全部在线连接，接入 Redis 时自动跨实例扇出。 */
  readonly disconnectScope: (scope: string) => Effect.Effect<void>
  /** 读取当前进程实时 SSE 在线连接与上限统计（供系统运维监控台只读展示） */
  readonly getStats: () => SseHubStats
}

interface SseConnectionEntry {
  readonly userId: string
  readonly sessionId: string | null
  readonly scope: string | null
  readonly listener: SseSubscriber
  readonly onRecheck?: () => void
  readonly onDisconnect?: () => void
}

export interface SseHubLayerOptions<R = never> {
  readonly filterNoticeRecipients?: (
    audience: NoticeAudience,
    onlineUserIds: readonly string[],
  ) => Effect.Effect<readonly string[], unknown, R>
  readonly maxPerUser?: number
  readonly maxTotal?: number
  /**
   * 是否在存在 `RedisService` 时订阅跨实例广播频道（默认 `true`）。
   * 独立 `APP_ROLE=worker` 进程不持有浏览器 SSE 长连接，可置为 `false` 仅保留发布能力。
   */
  readonly subscribeBroadcast?: boolean
}

const SSE_BROADCAST_CHANNEL = 'verluma:sse:broadcast'
const DEFAULT_MAX_CONNECTIONS_PER_USER = 5
const DEFAULT_MAX_TOTAL_CONNECTIONS = 5_000
const SAFE_SSE_EVENT_NAME = /^[a-zA-Z0-9._:-]{1,64}$/
const SseEventMessageSchema = z.object({
  event: z.string().regex(SAFE_SSE_EVENT_NAME),
  data: z.record(z.string(), z.unknown()),
})

const SseBroadcastPayloadSchema = z.discriminatedUnion('kind', [
  z.object({
    originId: z.string().min(1),
    kind: z.literal('publish'),
    userId: z.string().min(1),
    message: SseEventMessageSchema,
  }),
  z.object({
    originId: z.string().min(1),
    kind: z.literal('publish_all'),
    message: SseEventMessageSchema,
  }),
  z.object({
    originId: z.string().min(1),
    kind: z.literal('publish_scope'),
    scope: z.string().min(1),
    message: SseEventMessageSchema,
  }),
  z.object({
    originId: z.string().min(1),
    kind: z.literal('publish_notice'),
    audience: NoticeAudienceSchema,
    scope: z.string().min(1).optional(),
    message: z.object({
      event: z.literal('notice.published'),
      data: z.record(z.string(), z.unknown()),
    }),
  }),
  z.object({
    originId: z.string().min(1),
    kind: z.literal('disconnect_user'),
    userId: z.string().min(1),
  }),
  z.object({
    originId: z.string().min(1),
    kind: z.literal('disconnect_session'),
    sessionId: z.string().min(1),
  }),
  z.object({
    originId: z.string().min(1),
    kind: z.literal('disconnect_scope'),
    scope: z.string().min(1),
  }),
])

type SseBroadcastPayload = z.infer<typeof SseBroadcastPayloadSchema>

/**
 * 实时 SSE 通知中心：
 * - 单实例态纯内存分发，带连接数上限、单连接异常隔离、防事件名注入及按用户/会话强制断开；
 * - 注入 `RedisService` 后通过 Redis Pub/Sub 或 PostgreSQL 事件表与通知跨实例分发，支撑 `APP_ROLE=api|worker` 分离与多副本水平扩展；
 * - Redis 初始订阅失败时保留本地分发。PostgreSQL 初始订阅失败时拒绝启动。
 */
export class SseHubService extends Context.Service<SseHubService, SseHubServiceShape>()(
  '@verluma/api/SseHubService',
) {
  static layer<R = never>(options?: SseHubLayerOptions<R>) {
    const maxPerUser = options?.maxPerUser ?? DEFAULT_MAX_CONNECTIONS_PER_USER
    const maxTotal = options?.maxTotal ?? DEFAULT_MAX_TOTAL_CONNECTIONS
    const shouldSubscribeBroadcast = options?.subscribeBroadcast ?? true

    return Layer.effect(
      SseHubService,
      Effect.gen(function* () {
        const instanceId = randomUUID()
        const maybeRedis = yield* Effect.serviceOption(RedisService)
        const context = yield* Effect.context<R>()
        const runFork = Effect.runForkWith(context)
        const scope = yield* Effect.scope
        const channels = new Map<string, Set<SseConnectionEntry>>()
        const sessions = new Map<string, Set<SseConnectionEntry>>()
        const scopes = new Map<string, Set<SseConnectionEntry>>()
        let totalConnections = 0

        const removeEntry = (entry: SseConnectionEntry) => {
          const current = channels.get(entry.userId)
          if (!current || !current.delete(entry)) {
            return false
          }
          totalConnections = Math.max(0, totalConnections - 1)
          if (current.size === 0) {
            channels.delete(entry.userId)
          }
          if (entry.sessionId !== null) {
            const entries = sessions.get(entry.sessionId)
            entries?.delete(entry)
            if (entries?.size === 0) {
              sessions.delete(entry.sessionId)
            }
          }
          if (entry.scope !== null) {
            const entries = scopes.get(entry.scope)
            entries?.delete(entry)
            if (entries?.size === 0) {
              scopes.delete(entry.scope)
            }
          }
          return true
        }

        const deliverToEntries = (
          entries: Iterable<SseConnectionEntry>,
          message: SseEventMessage,
        ) => {
          for (const entry of Array.from(entries)) {
            try {
              entry.listener(message)
            } catch {
              runFork(Effect.logWarning('SSE 连接投递回调失败，已跳过本次投递'))
            }
          }
        }

        const deliverLocalPublish = (userId: string, message: SseEventMessage) => {
          const entries = channels.get(userId)
          if (entries && SAFE_SSE_EVENT_NAME.test(message.event)) {
            deliverToEntries(entries, message)
          }
        }

        const deliverLocalPublishAll = (message: SseEventMessage) => {
          if (!SAFE_SSE_EVENT_NAME.test(message.event)) {
            return
          }
          for (const entries of Array.from(channels.values())) {
            deliverToEntries(entries, message)
          }
        }

        const notifyDisconnect = (entry: SseConnectionEntry) => {
          try {
            entry.onDisconnect?.()
          } catch {
            runFork(Effect.logWarning('SSE 连接已摘除，断开回调失败'))
          }
        }

        const disconnectEntries = (entries: Set<SseConnectionEntry> | undefined) => {
          if (!entries) {
            return
          }
          for (const entry of Array.from(entries)) {
            if (removeEntry(entry)) {
              notifyDisconnect(entry)
            }
          }
        }

        const deliverLocalNotice = Effect.fnUntraced(
          function* (audience: NoticeAudience, message: SseEventMessage, noticeScope?: string) {
            const onlineUserIds =
              noticeScope === undefined
                ? [...channels.keys()]
                : [...new Set(Array.from(scopes.get(noticeScope) ?? [], (entry) => entry.userId))]
            if (onlineUserIds.length === 0) {
              return
            }
            if (!options?.filterNoticeRecipients) {
              yield* Effect.logWarning('SSE 公告缺少受众筛选器，已跳过本机投递')
              return
            }
            const recipients = yield* options.filterNoticeRecipients(audience, onlineUserIds)
            if (noticeScope !== undefined) {
              const recipientIds = new Set(recipients)
              const entries = Array.from(scopes.get(noticeScope) ?? []).filter((entry) =>
                recipientIds.has(entry.userId),
              )
              deliverToEntries(entries, message)
              return
            }
            for (const userId of recipients) {
              deliverLocalPublish(userId, message)
            }
          },
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.interrupt
              : Effect.logWarning(`SSE 公告筛选失败：${Cause.pretty(cause)}`),
          ),
        )

        if (Option.isSome(maybeRedis) && shouldSubscribeBroadcast) {
          yield* maybeRedis.value
            .subscribeScoped(
              SSE_BROADCAST_CHANNEL,
              (raw) => {
                let parsedJson: unknown
                try {
                  parsedJson = JSON.parse(raw)
                } catch {
                  // oxlint-disable-next-line verluma/no-empty-catch -- 丢弃当前非法广播，订阅仍需接收后续消息。
                  return
                }
                const parsed = SseBroadcastPayloadSchema.safeParse(parsedJson)
                if (!parsed.success || parsed.data.originId === instanceId) {
                  return
                }
                match(parsed.data)
                  .with({ kind: 'publish' }, ({ userId, message }) => {
                    deliverLocalPublish(userId, message)
                  })
                  .with({ kind: 'publish_all' }, ({ message }) => {
                    deliverLocalPublishAll(message)
                  })
                  .with({ kind: 'publish_scope' }, ({ scope: targetScope, message }) => {
                    const entries = scopes.get(targetScope)
                    if (entries) {
                      deliverToEntries(entries, message)
                    }
                  })
                  .with({ kind: 'publish_notice' }, ({ audience, message, scope: noticeScope }) => {
                    runFork(
                      Effect.forkIn(deliverLocalNotice(audience, message, noticeScope), scope),
                    )
                  })
                  .with({ kind: 'disconnect_user' }, ({ userId }) => {
                    disconnectEntries(channels.get(userId))
                  })
                  .with({ kind: 'disconnect_session' }, ({ sessionId }) => {
                    disconnectEntries(sessions.get(sessionId))
                  })
                  .with({ kind: 'disconnect_scope' }, ({ scope: targetScope }) => {
                    disconnectEntries(scopes.get(targetScope))
                  })
                  .exhaustive()
              },
              () => {
                // Pub/Sub 不会重放断线期间的撤权消息，所有存量连接同步进入复核状态。
                for (const entries of channels.values()) {
                  for (const entry of entries) {
                    try {
                      entry.onRecheck?.()
                    } catch {
                      removeEntry(entry)
                      runFork(Effect.logWarning('SSE 连接复核回调失败，已摘除连接'))
                      notifyDisconnect(entry)
                    }
                  }
                }
              },
            )
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause)
                  ? Effect.interrupt
                  : maybeRedis.value.postgres
                    ? Effect.die(new Error('PostgreSQL 事件订阅失败，无法启动跨进程通知'))
                    : Effect.logWarning(
                        `SseHubService 订阅 Redis 广播频道失败，降级为本地分发：${Cause.pretty(cause)}`,
                      ),
              ),
            )
        }

        const broadcast = (payload: SseBroadcastPayload) =>
          Option.isSome(maybeRedis)
            ? maybeRedis.value.publish(SSE_BROADCAST_CHANNEL, JSON.stringify(payload)).pipe(
                Effect.asVoid,
                Effect.catchCause((cause) =>
                  Cause.hasInterrupts(cause)
                    ? Effect.interrupt
                    : Effect.logWarning(`SSE 广播发布失败：${Cause.pretty(cause)}`),
                ),
              )
            : Effect.void

        const subscribe: SseHubServiceShape['subscribe'] = (userId, listener, subOptions) => {
          const existing = channels.get(userId)
          if (totalConnections >= maxTotal || (existing && existing.size >= maxPerUser)) {
            return null
          }

          const entry: SseConnectionEntry = {
            userId,
            sessionId: subOptions?.sessionId ?? null,
            scope: subOptions?.scope || null,
            listener,
            ...(subOptions?.onRecheck ? { onRecheck: subOptions.onRecheck } : {}),
            ...(subOptions?.onDisconnect !== undefined
              ? { onDisconnect: subOptions.onDisconnect }
              : {}),
          }

          const listeners = existing ?? new Set<SseConnectionEntry>()
          if (!existing) {
            channels.set(userId, listeners)
          }
          listeners.add(entry)
          if (entry.sessionId !== null) {
            const entries = sessions.get(entry.sessionId) ?? new Set<SseConnectionEntry>()
            entries.add(entry)
            sessions.set(entry.sessionId, entries)
          }
          if (entry.scope !== null) {
            const entries = scopes.get(entry.scope) ?? new Set<SseConnectionEntry>()
            entries.add(entry)
            scopes.set(entry.scope, entries)
          }
          totalConnections += 1

          return () => {
            removeEntry(entry)
          }
        }

        const publish = Effect.fnUntraced(function* (userId: string, message: SseEventMessage) {
          if (!SAFE_SSE_EVENT_NAME.test(message.event)) {
            return
          }
          deliverLocalPublish(userId, message)
          yield* broadcast({ originId: instanceId, kind: 'publish', userId, message })
        })

        const publishAll = Effect.fnUntraced(function* (message: SseEventMessage) {
          if (!SAFE_SSE_EVENT_NAME.test(message.event)) {
            return
          }
          deliverLocalPublishAll(message)
          yield* broadcast({ originId: instanceId, kind: 'publish_all', message })
        })

        const publishScope = Effect.fnUntraced(function* (
          targetScope: string,
          message: SseEventMessage,
        ) {
          if (targetScope === '' || !SAFE_SSE_EVENT_NAME.test(message.event)) {
            return
          }
          const entries = scopes.get(targetScope)
          if (entries) {
            deliverToEntries(entries, message)
          }
          yield* broadcast({
            originId: instanceId,
            kind: 'publish_scope',
            scope: targetScope,
            message,
          })
        })

        const publishNotice = Effect.fnUntraced(function* (
          audience: NoticeAudience,
          message: SseEventMessage,
          noticeOptions?: { readonly scope?: string },
        ) {
          const noticeScope = noticeOptions?.scope
          if (message.event !== 'notice.published' || noticeScope === '') {
            return
          }
          yield* broadcast({
            originId: instanceId,
            kind: 'publish_notice',
            audience,
            scope: noticeScope,
            message: { event: 'notice.published', data: message.data },
          })
          yield* Effect.provideContext(deliverLocalNotice(audience, message, noticeScope), context)
        })

        const disconnectUser = Effect.fnUntraced(function* (userId: string) {
          disconnectEntries(channels.get(userId))
          yield* broadcast({ originId: instanceId, kind: 'disconnect_user', userId })
        })

        const disconnectSession = Effect.fnUntraced(function* (sessionId: string) {
          disconnectEntries(sessions.get(sessionId))
          yield* broadcast({ originId: instanceId, kind: 'disconnect_session', sessionId })
        })

        const disconnectScope = Effect.fnUntraced(function* (targetScope: string) {
          if (targetScope === '') {
            return
          }
          disconnectEntries(scopes.get(targetScope))
          yield* broadcast({ originId: instanceId, kind: 'disconnect_scope', scope: targetScope })
        })

        const getStats: SseHubServiceShape['getStats'] = () => ({
          totalConnections,
          onlineUsers: channels.size,
          maxTotal,
          maxPerUser,
        })

        return SseHubService.of({
          subscribe,
          publish,
          publishAll,
          publishScope,
          publishNotice,
          disconnectUser,
          disconnectSession,
          disconnectScope,
          getStats,
        })
      }),
    )
  }
}
