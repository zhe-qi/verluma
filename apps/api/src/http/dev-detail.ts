import type { StandardHandlerOptions } from '@orpc/server/standard'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'

import type { AppEnv } from '#infra/env'
import type { OrpcHandlerContext } from '#shared/orpc'
import {
  DataScopeTypeSchema,
  ParamValueTypeSchema,
  RecordStatusSchema,
  SortOrderSchema,
} from '@verluma/contract/enums'
import { ALL_ERROR_STATUS_MAP } from '@verluma/contract/errors'
import type { WideEventCollector } from '@verluma/runtime'

import { devDetails, sendDevEvent } from '../infra/dev-events.ts'

const MAX_SIDE_BYTES = 32 * 1024

interface Side {
  state: 'ok' | 'empty' | 'skipped' | 'truncated'
  mediaType?: string
  bytes?: number
  data?: unknown
}

interface Capture {
  request: Side
  response?: Side
  output?: z.ZodType
  rpc: boolean
  get: boolean
}

// 只按每次请求独有的收集器关联。正文不放进收集器字段，避免被日志或 OTLP 导出。
const captures = new WeakMap<WideEventCollector, Capture>()

const allowedMedia = new Set([
  'application/json',
  'application/octet-stream',
  'multipart/form-data',
  'text/event-stream',
  'application/pdf',
  'application/zip',
  'text/csv',
  'text/plain',
  'text/html',
  'image/png',
  'image/jpeg',
  'image/webp',
])

function metadata(contentType: unknown, length: unknown): Side {
  const media =
    typeof contentType === 'string' ? contentType.split(';', 1)[0]?.trim().toLowerCase() : undefined
  const size = typeof length === 'string' || typeof length === 'number' ? Number(length) : NaN
  return {
    state: 'skipped',
    ...(media && { mediaType: allowedMedia.has(media) ? media : '其他' }),
    ...(Number.isSafeInteger(size) && size >= 0 && { bytes: size }),
  }
}

// 输入尚未通过契约校验。只挑选明确的数值、枚举和固定业务键，不递归遍历未知字段。
const hidden = '[已隐藏]'
const dictCode = z
  .string()
  .transform((code) => (code === 'record_status' || code === 'data_scope' ? code : hidden))
const publicKey = z.string().transform((key) => (key === 'sys.site_name' ? key : hidden))
const page = z.int().min(0).max(1_000_000)
const pageInput = z.object({
  page: page.optional(),
  pageSize: page.optional(),
  limit: page.optional(),
  cursor: publicKey.optional(),
  status: RecordStatusSchema.optional(),
  isPublic: z.boolean().optional(),
  valueType: ParamValueTypeSchema.optional(),
  sortOrder: SortOrderSchema.optional(),
  sortBy: z
    .enum(['createdAt', 'updatedAt', 'key', 'name', 'code', 'sortOrder', 'value', 'label'])
    .optional(),
})
const pagination = z
  .object({ page, pageSize: page, total: z.int().nonnegative(), totalPages: page })
  .optional()
const params = z.object({
  items: z.array(
    z.object({
      key: publicKey,
      valueType: ParamValueTypeSchema,
      value: z.string().transform(() => hidden),
      isPublic: z.boolean().optional(),
      isReadonly: z.boolean().optional(),
    }),
  ),
  nextCursor: publicKey.optional(),
  pagination,
})
const dict = z.object({
  code: dictCode.optional(),
  items: z.array(
    z.object({
      code: dictCode.optional(),
      value: z
        .union([RecordStatusSchema, DataScopeTypeSchema, z.string().transform(() => hidden)])
        .optional(),
      isDefault: z.boolean().optional(),
      status: RecordStatusSchema.optional(),
      sortOrder: z.int(),
    }),
  ),
  pagination,
})
const health = z.object({
  status: z.enum(['ok', 'degraded', 'draining']),
  uptimeMs: z.int().nonnegative().optional(),
  timestamp: z.iso.datetime().optional(),
})
const failure = z.object({
  code: z.string().refine((code) => Object.hasOwn(ALL_ERROR_STATUS_MAP, code)),
  status: z.int().min(400).max(599).optional(),
})
const envelope = z.object({ json: z.unknown() })
const byCode = z.object({ code: dictCode })
const procedures = new Map<string, { input: z.ZodType; output: z.ZodType; path?: boolean }>([
  [
    'public/params/startup',
    {
      input: z.object({}),
      output: z.object({
        siteName: z
          .string()
          .transform(() => hidden)
          .nullable(),
      }),
    },
  ],
  ['public/params/list', { input: pageInput.pick({ limit: true, cursor: true }), output: params }],
  ['public/dicts/getByCode', { input: byCode, output: dict, path: true }],
  ['client/dicts/getByCode', { input: byCode, output: dict, path: true }],
  ['admin/dicts/list', { input: pageInput, output: dict }],
  ['admin/dicts/listItems', { input: pageInput, output: dict }],
  ['admin/params/list', { input: pageInput, output: params }],
  ['admin/params/listCursor', { input: pageInput, output: params }],
])

function fill(side: Side, data: unknown) {
  if (Buffer.byteLength(JSON.stringify(data)) > MAX_SIDE_BYTES) {
    side.state = 'truncated'
    return
  }
  side.state = 'ok'
  side.data = data
}

// Fastify 的原始流只交给 oRPC 读取一次。在访问控制放行后观察已解包的业务输入。
export function devInputInterceptors(
  env: Pick<AppEnv, 'NODE_ENV'>,
): NonNullable<StandardHandlerOptions<OrpcHandlerContext>['clientInterceptors']> {
  if (env.NODE_ENV !== 'development') {
    return []
  }
  return [
    (options) => {
      const { context, path, input } = options
      const capture = context.wideEvent && captures.get(context.wideEvent)
      const policy = capture && procedures.get(path.join('/'))
      if (capture && policy && devDetails()) {
        capture.output = policy.output
        const side = capture.request
        if ((side.bytes ?? 0) > MAX_SIDE_BYTES) {
          side.state = 'truncated'
        } else if (input === undefined) {
          side.state = 'empty'
        } else if (capture.get || side.mediaType === 'application/json') {
          const parsed = policy.input.safeParse(input)
          if (parsed.success) {
            const source = !capture.rpc && policy.path ? 'path' : capture.get ? 'query' : 'body'
            fill(side, { transport: capture.rpc ? 'oRPC' : 'OpenAPI', [source]: parsed.data })
          }
        }
      }
      return options.next()
    },
  ]
}

function captureResponse(capture: Capture, reply: FastifyReply, payload: unknown) {
  const side = metadata(reply.getHeader('content-type'), reply.getHeader('content-length'))
  capture.response = side
  if (
    payload === undefined ||
    payload === null ||
    payload === '' ||
    reply.statusCode === 204 ||
    reply.statusCode === 304
  ) {
    side.state = 'empty'
    return
  }
  if (
    !capture.output ||
    side.mediaType !== 'application/json' ||
    typeof payload !== 'string' ||
    reply.getHeader('content-disposition')
  ) {
    return
  }
  if (payload.length > MAX_SIDE_BYTES || Buffer.byteLength(payload) > MAX_SIDE_BYTES) {
    side.state = 'truncated'
    return
  }
  const schema = reply.statusCode >= 400 && capture.output !== health ? failure : capture.output
  const data: unknown = JSON.parse(payload)
  const parsed = schema.safeParse(capture.rpc ? envelope.safeParse(data).data?.json : data)
  if (parsed.success) {
    fill(side, capture.rpc ? { json: parsed.data } : parsed.data)
  }
}

export function registerDevDetail(
  app: FastifyInstance,
  get: (request: FastifyRequest) => WideEventCollector | undefined,
) {
  app.addHook('onRequest', (request, _reply, done) => {
    const collector = devDetails() && get(request)
    if (collector) {
      const route = request.routeOptions.url
      const probe = route === '/healthz' || route === '/readyz'
      const incoming = metadata(request.headers['content-type'], request.headers['content-length'])
      if (probe) {
        incoming.state = 'empty'
      }
      captures.set(collector, {
        request: incoming,
        rpc: route === '/api/rpc/*',
        get: request.method === 'GET',
        ...(probe && { output: health }),
      })
    }
    done()
  })
  app.addHook('onSend', (request, reply, payload, done) => {
    const collector = devDetails() && get(request)
    const capture = collector && captures.get(collector)
    if (capture) {
      try {
        captureResponse(capture, reply, payload)
      } catch {
        // 诊断失败时保留原响应，不输出解析异常（可能含有正文片段）。
        capture.response = { state: 'skipped' }
      }
    }
    done(null, payload)
  })
}

export function emitDevDetail(
  request: FastifyRequest,
  reply: FastifyReply,
  requestId: string,
  collector: WideEventCollector,
) {
  const capture = captures.get(collector)
  if (!capture) {
    return
  }
  captures.delete(collector)
  if (!devDetails()) {
    return
  }
  const outgoing = metadata(
    reply.raw.getHeader('content-type'),
    reply.raw.getHeader('content-length'),
  )
  sendDevEvent('detail', {
    requestId,
    request: capture.request,
    response:
      request.method === 'HEAD'
        ? { ...outgoing, state: 'empty' }
        : { ...outgoing, ...capture.response },
  })
}
