import { type FastifyInstance, type FastifyRequest } from 'fastify'

import { type WebhookHttpReply, type WebhookInbound } from '#infra/webhook-adapters'
import { type WideEventCollector } from '@verluma/runtime'

import { getReplyTraceId, sendHttpError } from '../utils.ts'

export type WebhookProviderHandler = (
  params: WebhookInbound & { readonly wideEvent?: WideEventCollector },
) => Promise<WebhookHttpReply>

export interface WebhookPluginOptions {
  readonly onWebhook?: WebhookProviderHandler
  readonly getWideEvent?: (request: FastifyRequest) => WideEventCollector | undefined
}

/**
 * 作用域 4（`/webhooks/:provider`）：严格独立原始字节流作用域，
 * 保留未经 JSON 解析篡改的 `rawBody: Buffer` 供各回调渠道先验签再落库。
 */
export async function webhookPlugin(
  app: FastifyInstance,
  options: WebhookPluginOptions,
): Promise<void> {
  app.removeAllContentTypeParsers()
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => {
    done(null, body)
  })

  app.post<{ Params: { provider: string } }>('/webhooks/:provider', async (request, reply) => {
    const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0)
    const traceId = getReplyTraceId(reply)

    if (!options.onWebhook) {
      return sendHttpError(reply, {
        status: 404,
        code: 'NOT_FOUND',
        message: `未注册的回调渠道：${request.params.provider}`,
        traceId,
      })
    }

    const wideEvent = options.getWideEvent?.(request)
    const result = await options.onWebhook({
      provider: request.params.provider,
      rawBody,
      headers: request.headers,
      traceId,
      ...(wideEvent !== undefined ? { wideEvent } : {}),
    })

    if (result.contentType) {
      reply.type(result.contentType)
    }
    return reply.code(result.status).send(result.body)
  })
}
