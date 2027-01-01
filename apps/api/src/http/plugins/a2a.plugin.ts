import { once } from 'node:events'

import { ORPCError } from '@orpc/client'
import { createRouterClient, implement } from '@orpc/server'
import { Context, Effect, Option } from 'effect'
import { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import { z } from 'zod'

import { adminRouter as exportsAdminRouter } from '#features/exports/router'
import { createExportJob, getA2aExportJob, listA2aExportJobs } from '#features/exports/service'
import { transferFormats } from '#infra/table-capabilities'
import { appError } from '#shared/errors'
import { ORPC_ERROR_STATUS_MAP, createAccessMetaInterceptor, handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { SseHubService } from '#shared/sse-hub'
import {
  ExportDownloadOutputSchema,
  ExportJobSchema,
  ExportJobStatusSchema,
  IsoDateTimeSchema,
  UuidSchema,
  adminContract,
  adminProcedure,
  decodeCursor,
  type ExportJob,
  type ExportDownloadOutput,
} from '@verluma/contract'
import { ERROR_CATALOG } from '@verluma/contract/errors'

import { createOrpcRequestContextFromBase, type HttpContextDeps } from '../context.ts'
import { getReplyTraceId } from '../utils.ts'

const A2A_PATH = '/api/a2a'
const A2A_VERSION = '1.0'
const A2A_MEDIA_TYPE = 'application/a2a+json'
const EXPORT_SKILL = 'export-dicts-csv'
const WAIT_TIMEOUT_MS = 25_000

const SendMessageSchema = z.object({
  message: z.object({
    messageId: z.string().trim().min(1).max(128),
    role: z.literal('ROLE_USER'),
    contextId: z.string().optional(),
    taskId: z.string().optional(),
    parts: z.tuple([z.object({ data: z.strictObject({ action: z.literal(EXPORT_SKILL) }) })]),
  }),
  configuration: z
    .object({
      returnImmediately: z.boolean().optional(),
      pushNotificationConfig: z.unknown().optional(),
    })
    .optional(),
})
const TaskParamsSchema = z.object({ id: UuidSchema })

const TASK_STATES = {
  pending: 'TASK_STATE_SUBMITTED',
  running: 'TASK_STATE_WORKING',
  succeeded: 'TASK_STATE_COMPLETED',
  failed: 'TASK_STATE_FAILED',
} as const satisfies Record<ExportJob['status'], string>

const ListTasksQuerySchema = z.object({
  contextId: UuidSchema.optional(),
  status: z
    .enum([
      ...Object.values(TASK_STATES),
      'TASK_STATE_UNSPECIFIED',
      'TASK_STATE_CANCELED',
      'TASK_STATE_INPUT_REQUIRED',
      'TASK_STATE_REJECTED',
      'TASK_STATE_AUTH_REQUIRED',
    ])
    .optional(),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  pageToken: z.string().optional(),
  historyLength: z.coerce.number().int().nonnegative().optional(),
  statusTimestampAfter: IsoDateTimeSchema.optional(),
  includeArtifacts: z.enum(['true', 'false']).default('false'),
})

// 沿用导出契约的权限元数据，经与 RPC 相同的 Cedar 守卫和 Effect 请求上下文执行。
type SubmitContext = AppRouterContext & { a2aMessageId: string }
type AppRouterServices =
  AppRouterContext['effect/context'] extends Context.Context<infer Services> ? Services : never
const submitExport = implement(adminContract.exports)
  .$context<SubmitContext>()
  .use(requireAuthMiddleware)
  .create.handler(
    handlerGen(function* ({ input, context }) {
      return yield* createExportJob(input, context.a2aMessageId)
    }),
  )

const readExport = implement(adminContract.exports)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)
  .getById.handler(
    handlerGen(function* ({ input }) {
      return yield* getA2aExportJob(input.id)
    }),
  )

const listExports = implement({
  list: adminProcedure('export:read')
    .input(ListTasksQuerySchema)
    .output(
      z.object({
        items: z.array(
          z.object({ job: ExportJobSchema, download: ExportDownloadOutputSchema.optional() }),
        ),
        nextCursor: z.string().nullable(),
        total: z.int().nonnegative(),
      }),
    ),
})
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)
  .list.handler(
    handlerGen(function* ({ input }) {
      const token = input.pageToken ? decodeCursor(input.pageToken) : null
      const updatedAt = IsoDateTimeSchema.safeParse(token?.sortByVal).data
      if (input.pageToken && (token === null || updatedAt === undefined)) {
        return yield* appError('BAD_REQUEST', undefined, { message: '任务分页游标无效' })
      }
      const status = ExportJobStatusSchema.options.find(
        (state) => TASK_STATES[state] === input.status,
      )
      return yield* listA2aExportJobs(
        {
          limit: input.pageSize,
          id: input.contextId,
          status: input.status === undefined ? undefined : (status ?? null),
          updatedSince: input.statusTimestampAfter,
          cursor: token && updatedAt ? { id: token.id, updatedAt } : undefined,
        },
        input.includeArtifacts === 'true',
      )
    }),
  )

interface A2aPluginOptions extends HttpContextDeps {
  readonly baseContext: Context.Context<never>
  readonly publicUrl: string
  readonly shutdownSignal?: AbortSignal
}

function toTask(job: ExportJob, download?: ExportDownloadOutput) {
  return {
    id: job.id,
    contextId: job.id,
    status: { state: TASK_STATES[job.status], timestamp: job.updatedAt },
    ...(download && {
      artifacts: [
        {
          artifactId: download.resourceId,
          name: download.filename,
          parts: [
            { url: download.downloadUrl, filename: download.filename, mediaType: 'text/csv' },
          ],
          metadata: { expiresAt: download.expiresAt },
        },
      ],
    }),
  }
}

function sendError(
  reply: FastifyReply,
  code: number,
  status: string,
  message: string,
  reason?: string,
) {
  if (code === 401) {
    reply.header('www-authenticate', 'Bearer')
  }
  const details =
    reason === undefined
      ? []
      : [
          {
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            domain: 'a2a-protocol.org',
            reason,
          },
        ]
  return reply.code(code).send({ error: { code, status, message, details } })
}

function taskMissing(reply: FastifyReply) {
  return sendError(reply, 404, 'NOT_FOUND', '任务不存在或不可访问', 'TASK_NOT_FOUND')
}

const HTTP_ERROR_STATUS = new Map([
  [400, 'INVALID_ARGUMENT'],
  [401, 'UNAUTHENTICATED'],
  [403, 'PERMISSION_DENIED'],
  [404, 'NOT_FOUND'],
  [409, 'ABORTED'],
  [413, 'RESOURCE_EXHAUSTED'],
  [415, 'INVALID_ARGUMENT'],
  [422, 'INVALID_ARGUMENT'],
  [429, 'RESOURCE_EXHAUSTED'],
  [500, 'INTERNAL'],
  [503, 'UNAVAILABLE'],
])

export async function a2aPlugin(app: FastifyInstance, options: A2aPluginOptions): Promise<void> {
  const hub = Option.getOrUndefined(Context.getOption(options.baseContext, SseHubService))
  const closing = new AbortController()
  app.addHook('preClose', async () => closing.abort())
  const shutdown = options.shutdownSignal
    ? AbortSignal.any([closing.signal, options.shutdownSignal])
    : closing.signal
  app.addContentTypeParser(
    A2A_MEDIA_TYPE,
    { parseAs: 'string' },
    app.getDefaultJsonParser('error', 'error'),
  )

  app.get('/.well-known/agent-card.json', async (_request, reply) => {
    reply.header('cache-control', 'no-store')
    const enabled = (await Effect.runPromiseWith(options.baseContext)(transferFormats)).includes(
      'csv',
    )
    return {
      name: 'Verluma 数据导出',
      description: enabled
        ? '提交字典 CSV 导出任务，查询状态并获取下载地址。'
        : '仅支持查询已有导出任务和获取下载地址。',
      version: '1.0.0',
      supportedInterfaces: [
        {
          url: new URL(A2A_PATH, options.publicUrl).href,
          protocolBinding: 'HTTP+JSON',
          protocolVersion: A2A_VERSION,
        },
      ],
      capabilities: { streaming: false, pushNotifications: false },
      securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
      securityRequirements: [{ schemes: { bearer: { list: [] } } }],
      defaultInputModes: ['application/json'],
      defaultOutputModes: enabled ? ['text/csv'] : [],
      skills: enabled
        ? [
            {
              id: EXPORT_SKILL,
              name: '导出字典 CSV',
              description: '用结构化消息提交字典 CSV 导出，完成后返回短有效期下载地址。',
              tags: ['字典', '导出', 'CSV'],
              examples: [JSON.stringify({ action: EXPORT_SKILL })],
            },
          ]
        : [],
    }
  })

  await app.register(
    async (api) => {
      api.addHook('onRequest', async (request, reply) => {
        reply.type(A2A_MEDIA_TYPE).header('cache-control', 'no-store')
        const version = request.headers['a2a-version']
        if (version !== undefined && version !== A2A_VERSION) {
          return sendError(
            reply,
            400,
            'INVALID_ARGUMENT',
            '当前仅支持 A2A 1.0',
            'VERSION_NOT_SUPPORTED',
          )
        }
      })

      api.setErrorHandler(async (error, request, reply) => {
        if (error instanceof ORPCError && error.code === 'DATA_SCOPE_DENIED') {
          return taskMissing(reply)
        }
        if (error instanceof ORPCError && error.code === 'NOT_FOUND') {
          return taskMissing(reply)
        }
        const status =
          error instanceof ORPCError
            ? (ORPC_ERROR_STATUS_MAP[error.code] ?? 500)
            : (z.object({ statusCode: z.int().min(400).max(599) }).safeParse(error).data
                ?.statusCode ?? 500)
        if (status >= 500) {
          request.log.error({ err: error }, 'A2A 请求处理失败')
        }
        const message =
          status >= 500
            ? ERROR_CATALOG.INTERNAL_SERVER_ERROR.message
            : error instanceof ORPCError
              ? error.message
              : '请求格式无效或超出限制'
        return sendError(reply, status, HTTP_ERROR_STATUS.get(status) ?? 'UNKNOWN', message)
      })

      const interceptors = [createAccessMetaInterceptor<AppRouterServices>()]
      const submitInterceptors = [createAccessMetaInterceptor<AppRouterServices, SubmitContext>()]
      const callOptions = (request: FastifyRequest, reply: FastifyReply) => ({
        context: createOrpcRequestContextFromBase(
          options.baseContext,
          request,
          'bearer',
          getReplyTraceId(reply),
          options,
        ) as AppRouterContext,
        interceptors,
      })
      const readTask = async (
        id: string,
        options: ReturnType<typeof callOptions>,
        signal: AbortSignal,
      ) => {
        const job = await createRouterClient(readExport, options)({ id }, { signal })
        const download =
          job.status === 'succeeded'
            ? await createRouterClient(exportsAdminRouter.presignDownload, options)(
                { id },
                { signal },
              )
            : undefined
        return toTask(job, download)
      }

      api.get('/tasks', async (request, reply) => {
        const parsed = ListTasksQuerySchema.safeParse(request.query)
        if (!parsed.success) {
          return sendError(reply, 400, 'INVALID_ARGUMENT', '任务列表查询参数无效')
        }
        const page = await createRouterClient(listExports, callOptions(request, reply))(
          parsed.data,
          {
            signal: request.signal,
          },
        )
        return {
          tasks: page.items.map(({ job, download }) => {
            const task = toTask(job, download)
            return parsed.data.includeArtifacts === 'true' ? { artifacts: [], ...task } : task
          }),
          nextPageToken: page.nextCursor ?? '',
          pageSize: parsed.data.pageSize,
          totalSize: page.total,
        }
      })

      api.post('/message:send', async (request, reply) => {
        const parsed = SendMessageSchema.safeParse(request.body)
        if (!parsed.success) {
          return sendError(
            reply,
            400,
            'INVALID_ARGUMENT',
            '需要 ROLE_USER 消息和 export-dicts-csv 数据部分',
          )
        }
        const { message, configuration } = parsed.data
        const options = callOptions(request, reply)
        const target = message.taskId ?? message.contextId
        if (target !== undefined) {
          if (!UuidSchema.safeParse(target).success) {
            return taskMissing(reply)
          }
          await createRouterClient(readExport, options)({ id: target }, { signal: request.signal })
          return sendError(
            reply,
            400,
            'FAILED_PRECONDITION',
            '该任务接受一次提交',
            'UNSUPPORTED_OPERATION',
          )
        }
        if (configuration?.pushNotificationConfig !== undefined) {
          return sendError(
            reply,
            400,
            'FAILED_PRECONDITION',
            '该任务通过轮询获取状态',
            'PUSH_NOTIFICATION_NOT_SUPPORTED',
          )
        }
        const submit = createRouterClient(submitExport, {
          interceptors: submitInterceptors,
          context: { ...options.context, a2aMessageId: message.messageId },
        })
        // POST 读端在正文解析后就可能关闭，等待期间以响应连接和停机信号为准。
        const disconnected = new AbortController()
        reply.raw.once('close', () => {
          if (!reply.raw.writableFinished) {
            disconnected.abort()
          }
        })
        if (reply.raw.destroyed) {
          disconnected.abort()
        }
        const signal = AbortSignal.any([disconnected.signal, shutdown])
        const job = await submit({ jobType: 'dicts', format: 'csv' }, { signal })
        if (configuration?.returnImmediately) {
          return { task: toTask(job) }
        }

        // 幂等重放返回提交时的快照。先订阅再查当前状态，避免错过刚提交就完成的任务。
        const ready = new AbortController()
        const wake = () => ready.abort()
        const unsubscribe = hub?.subscribe(
          job.ownerId,
          ({ event, data }) => {
            if (
              data['jobId'] === job.id &&
              (event === 'export.completed' || event === 'export.failed')
            ) {
              wake()
            }
          },
          { onDisconnect: wake, onRecheck: wake },
        )
        try {
          // 通知只唤醒等待者。每次回读都重新验证 Bearer、当前权限及任务归属。
          const { resolveIdentity } = options.context
          const fresh = {
            ...options,
            context: {
              ...options.context,
              resolveIdentity: resolveIdentity && (() => resolveIdentity(true)),
            },
          }
          const readTerminal = async () => {
            const task = await readTask(job.id, fresh, signal)
            const { state } = task.status
            return state === TASK_STATES.succeeded || state === TASK_STATES.failed ? { task } : null
          }
          const current = await readTerminal()
          if (current) {
            return current
          }
          if (!unsubscribe) {
            return sendError(reply, 503, 'UNAVAILABLE', '等待通道繁忙，请使用原 messageId 重试')
          }
          const timeout = AbortSignal.timeout(WAIT_TIMEOUT_MS)
          const resume = AbortSignal.any([signal, ready.signal, timeout])
          if (!resume.aborted) {
            await once(resume, 'abort')
          }
          if (!signal.aborted) {
            // 跨实例通知可能丢失，等到超时也要再查一次。
            const latest = await readTerminal()
            if (latest) {
              return latest
            }
            if (timeout.aborted) {
              return sendError(
                reply,
                504,
                'DEADLINE_EXCEEDED',
                '任务仍在处理，请使用原 messageId 重试',
              )
            }
          }
          return sendError(reply, 503, 'UNAVAILABLE', '等待中断，请使用原 messageId 重试')
        } finally {
          unsubscribe?.()
        }
      })

      api.get('/tasks/:id', async (request, reply) => {
        const parsed = TaskParamsSchema.safeParse(request.params)
        if (!parsed.success) {
          return taskMissing(reply)
        }
        return readTask(parsed.data.id, callOptions(request, reply), request.signal)
      })

      api.post('/tasks/:id(^[0-9a-fA-F-]+)::cancel', async (request, reply) => {
        const parsed = TaskParamsSchema.safeParse(request.params)
        if (!parsed.success) {
          return taskMissing(reply)
        }
        await createRouterClient(readExport, callOptions(request, reply))(parsed.data, {
          signal: request.signal,
        })
        return sendError(
          reply,
          400,
          'FAILED_PRECONDITION',
          '该导出任务不支持取消',
          'TASK_NOT_CANCELABLE',
        )
      })
    },
    { prefix: A2A_PATH },
  )
}
