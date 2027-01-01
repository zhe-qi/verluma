import { buildApiUrl } from '@/lib/api-base'
import { DefaultChatTransport, isTextUIPart, type UIMessage } from 'ai/ui'
import { z } from 'zod'

import {
  AiChatRequestSchema,
  AiConversationStatusSchema,
  AiPageReadResponseSchema,
  UuidSchema,
} from '@verluma/contract'

import { AdminAiRouteContextSchema } from './navigation'

export const sessionSchema = z.object({
  conversationId: UuidSchema,
  title: z.string(),
  status: AiConversationStatusSchema,
})

export type AiSession = z.infer<typeof sessionSchema>
export type AiUiMessage = UIMessage<unknown, { session: AiSession; [name: string]: unknown }>

const errorSchema = z.object({
  code: z.string(),
  message: z.string(),
  traceId: z.string().optional(),
})

export class AiChatError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
    readonly traceId: string | undefined,
  ) {
    super(message)
  }
}

// SDK 通过 TypeError 和原始消息区分断网。只标记收到响应头之前的失败。
export class AiChatConnectionError extends TypeError {}

export function createAiChatTransport(onSessionHeader: (id: string) => void) {
  return new DefaultChatTransport<AiUiMessage>({
    api: buildApiUrl('/api/ai/chat'),
    credentials: 'include',
    prepareSendMessagesRequest: ({ messages, body }) => {
      if (body?.trigger === 'approve-tool' || body?.trigger === 'reject-tool') {
        return { body: AiChatRequestSchema.parse(body) }
      }
      const latest = messages.at(-1)
      return {
        body: AiChatRequestSchema.parse({
          trigger: 'submit-message',
          conversationId: body?.conversationId,
          modelId: body?.modelId,
          reasoningEffort: body?.reasoningEffort,
          routeContext: AdminAiRouteContextSchema.safeParse(body?.routeContext).data,
          selectionView: body?.selectionView,
          disableView: body?.disableView,
          formView: body?.formView,
          dictView: body?.dictView,
          browserPageRead: body?.browserPageRead,
          pageProtocol: body?.pageProtocol,
          pageView: body?.pageView,
          clarification: body?.clarification,
          taskPreferences: body?.taskPreferences,
          message:
            latest?.role === 'user'
              ? {
                  id: latest.id,
                  text: latest.parts
                    .filter(isTextUIPart)
                    .map(({ text }) => text)
                    .join(''),
                }
              : undefined,
        }),
      }
    },
    fetch: async (url, init) => {
      const response = await fetch(url, init).catch((cause: unknown) => {
        if (init?.signal?.aborted || !(cause instanceof TypeError)) {
          throw cause
        }
        throw new AiChatConnectionError(cause.message, { cause })
      })
      if (!response.ok) {
        const envelope = errorSchema.safeParse(await response.json().catch(() => null))
        throw new AiChatError(
          response.status,
          envelope.data?.code,
          envelope.data?.message ?? '',
          envelope.data?.traceId,
        )
      }
      const header = UuidSchema.safeParse(response.headers.get('X-Ai-Conversation-Id'))
      if (header.success) {
        onSessionHeader(header.data)
      }
      return response
    },
  })
}

export async function sendAiPageReadResponse(input: z.input<typeof AiPageReadResponseSchema>) {
  const response = AiPageReadResponseSchema.safeParse(input)
  const body = response.success ? response.data : { ...input, result: { status: 'unavailable' } }
  // 原流等待回传有自己的时限，网络错误后仍可向模型提供不可用结果。
  return fetch(buildApiUrl('/api/ai/chat'), {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4_000),
  }).then(
    (reply) => reply.ok,
    () => false,
  )
}

export function resolveAiModel<T extends { id: string; isDefault: boolean }>(
  models: readonly T[],
  preferred: string | null,
  previous?: string,
): T | undefined {
  const candidate = preferred ?? previous
  return (
    models.find(({ id }) => id === candidate) ??
    models.find(({ isDefault }) => isDefault) ??
    models[0]
  )
}
