import { createHmac, timingSafeEqual } from 'node:crypto'

export interface WebhookHttpReply {
  readonly status: number
  readonly contentType?: string
  readonly body: string
}

/** Webhook 入站请求的跨层共享切片：Fastify 插件与 `WebhookService` 收单入口共用，避免各写一份重复字段 */
export interface WebhookInbound {
  readonly provider: string
  readonly rawBody: Buffer
  readonly headers: Readonly<Record<string, string | string[] | undefined>>
  readonly traceId: string
}

export interface VerifiedWebhookEvent {
  readonly merchantAccount: string
  readonly eventId: string
  readonly payload: Record<string, unknown>
}

export interface WebhookProviderAdapter {
  readonly provider: string
  /**
   * 验签并解析原始字节体：
   * - 验签失败必须返回 `{ ok: false, reply }`（典型 401/403），由上游直接拒掉且绝不落库防刷表；
   * - 验签通过返回 `{ ok: true, event }`，随后幂等落库并回包 `acceptedReply()`。
   */
  readonly verifyAndParse: (params: {
    readonly rawBody: Buffer
    readonly headers: Readonly<Record<string, string | string[] | undefined>>
    readonly nowMs: number
  }) =>
    | { readonly ok: true; readonly event: VerifiedWebhookEvent }
    | { readonly ok: false; readonly reply: WebhookHttpReply }
  /** 落库或幂等命中后的渠道合规成功应答 */
  readonly acceptedReply: () => WebhookHttpReply
}

function readSingleHeader(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  name: string,
): string | undefined {
  const value = headers[name.toLowerCase()]
  if (typeof value === 'string') {
    return value
  }
  if (Array.isArray(value)) {
    return value[0]
  }
  return undefined
}

function constantTimeVerifyHex(expectedHex: string, actualHex: string): boolean {
  const a = Buffer.from(expectedHex, 'utf8')
  const b = Buffer.from(actualHex, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function readStringField(payload: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = payload[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim()
    }
  }
  return ''
}

export interface HmacWebhookAdapterOptions {
  /** 渠道标识，必须与 `/webhooks/:provider` 路径段一致 */
  readonly provider: string
  readonly signingSecret: string
  /** 十六进制签名头名称，默认 `x-webhook-signature` */
  readonly signatureHeader?: string
  /** 可选时间戳头名称；配置后参与签名串并做防重放时间窗校验 */
  readonly timestampHeader?: string
  /** 允许的回调时间戳最大偏差（秒），仅在配置 `timestampHeader` 时生效，默认 300s */
  readonly maxClockSkewSeconds?: number
  readonly defaultMerchantAccount?: string
  /** 渠道合规成功应答，默认 `204` 空体 */
  readonly acceptedReply?: WebhookHttpReply
  /** 自定义事件 ID 提取，默认依次读取 `id` / `event_id` / `notify_id` */
  readonly extractEventId?: (payload: Record<string, unknown>) => string
  /** 自定义商户账号提取，默认依次读取 `merchant_account` / `mchid` / `seller_id` / `app_id` */
  readonly extractMerchantAccount?: (payload: Record<string, unknown>) => string
}

/**
 * 通用 HMAC-SHA256 Webhook 渠道适配器（模板内置示例，渠道无关）：
 * - 从可配置签名头读取十六进制签名，对原始字节体做常量时间比对；
 * - 可选时间戳头参与签名串并做防重放时间窗校验；
 * - 验签失败返回 `401` JSON，严禁入防刷表；验签通过后按配置回包（默认 `204` 空体）。
 *
 * 真实支付渠道（微信 v3 / 支付宝等）多为 RSA 验签，切勿直接套用本示例；
 * 接入时应使用官方 SDK 或平台证书实现各自的 `WebhookProviderAdapter`。
 */
export function createHmacWebhookAdapter(
  options: HmacWebhookAdapterOptions,
): WebhookProviderAdapter {
  const signatureHeader = (options.signatureHeader ?? 'x-webhook-signature').toLowerCase()
  const timestampHeader = options.timestampHeader?.toLowerCase()
  const maxSkewSeconds = options.maxClockSkewSeconds ?? 300
  const acceptedReply = options.acceptedReply ?? { status: 204, body: '' }

  const fail = (status: number, message: string): { ok: false; reply: WebhookHttpReply } => ({
    ok: false,
    reply: {
      status,
      contentType: 'application/json',
      body: JSON.stringify({ code: 'FAIL', message }),
    },
  })

  return {
    provider: options.provider,
    verifyAndParse: ({ rawBody, headers, nowMs }) => {
      const signature = readSingleHeader(headers, signatureHeader)
      if (!signature) {
        return fail(401, '缺少 Webhook 签名头')
      }

      let signedBuffer = rawBody
      if (timestampHeader) {
        const timestamp = readSingleHeader(headers, timestampHeader)
        if (!timestamp) {
          return fail(401, '缺少 Webhook 时间戳头')
        }
        if (!/^\d{9,12}$/.test(timestamp)) {
          return fail(401, 'Webhook 时间戳格式无效')
        }
        const tsSec = Number(timestamp)
        const nowSec = Math.floor(nowMs / 1_000)
        if (maxSkewSeconds > 0 && Math.abs(nowSec - tsSec) > maxSkewSeconds) {
          return fail(401, 'Webhook 回调时间戳已过期')
        }
        signedBuffer = Buffer.concat([Buffer.from(`${timestamp}\n`, 'utf8'), rawBody])
      }

      const expected = createHmac('sha256', options.signingSecret)
        .update(signedBuffer)
        .digest('hex')
      if (!constantTimeVerifyHex(expected, signature)) {
        return fail(401, 'Webhook 签名验证失败')
      }

      try {
        const parsed = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>
        const eventId = options.extractEventId
          ? options.extractEventId(parsed)
          : readStringField(parsed, ['id', 'event_id', 'notify_id'])
        if (eventId.length === 0) {
          return fail(400, '缺少 Webhook 事件 id')
        }
        const merchantAccount = options.extractMerchantAccount
          ? options.extractMerchantAccount(parsed)
          : readStringField(parsed, ['merchant_account', 'mchid', 'seller_id', 'app_id']) ||
            options.defaultMerchantAccount ||
            'default'
        return { ok: true, event: { merchantAccount, eventId, payload: parsed } }
      } catch {
        return fail(400, 'Webhook JSON 报文无效')
      }
    },
    acceptedReply: () => acceptedReply,
  }
}
