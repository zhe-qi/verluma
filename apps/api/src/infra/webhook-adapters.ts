import { createHash, createHmac, createPublicKey, timingSafeEqual, verify } from 'node:crypto'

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
  if (Array.isArray(value) && value.length === 1) {
    return value[0]
  }
  return undefined
}

function fail(status: number, message: string): { ok: false; reply: WebhookHttpReply } {
  return {
    ok: false,
    reply: {
      status,
      contentType: 'application/json',
      body: JSON.stringify({ code: 'FAIL', message }),
    },
  }
}

export interface StandardWebhookAdapterOptions {
  readonly provider: string
  /** whpk_ 端点公钥或 whsec_ 端点专用的对称密钥。 */
  readonly verificationKey: string
  readonly previousVerificationKey?: string
  /** v2a 使用签发公钥时约定的端点 ID，禁止从请求中读取。 */
  readonly endpointId?: string
  readonly maxClockSkewSeconds?: number
  readonly acceptedReply?: WebhookHttpReply
}

function canonicalBase64(value: string) {
  const bytes = Buffer.from(value, 'base64')
  return bytes.toString('base64') === value ? bytes : undefined
}

export function webhookVerificationError(
  current: string,
  previous?: string,
  endpointId?: string,
): string | undefined {
  const asymmetric = current.startsWith('whpk_')
  const prefix = asymmetric ? 'whpk_' : 'whsec_'
  for (const key of [current, previous]) {
    if (key === undefined) {
      continue
    }
    const bytes = key.startsWith(prefix) && canonicalBase64(key.slice(prefix.length))
    if (!bytes || (asymmetric ? bytes.length !== 32 : bytes.length < 24 || bytes.length > 64)) {
      return asymmetric
        ? '公钥须为 whpk_ 加 32 字节 Ed25519 公钥的标准 Base64 编码'
        : '对称密钥须为 whsec_ 加 24 至 64 字节的标准 Base64 编码'
    }
  }
  if (previous === current) {
    return '轮换密钥不能与当前密钥相同'
  }
  if (asymmetric && (!endpointId || !/^[!-~]+$/.test(endpointId) || endpointId.includes('.'))) {
    return 'v2a 必须配置不含空白和点号的端点 ID'
  }
  if (!asymmetric && endpointId !== undefined) {
    return 'v1 不使用端点 ID，请为每个端点单独配置密钥'
  }
  return undefined
}

// 只根据本地配置构造一种验签器。请求头中的版本、端点或密钥均不能切换算法。
function createVerifier({
  verificationKey,
  previousVerificationKey,
  endpointId,
}: StandardWebhookAdapterOptions) {
  const error = webhookVerificationError(verificationKey, previousVerificationKey, endpointId)
  if (error) {
    throw new Error(error)
  }
  const keys = previousVerificationKey
    ? [verificationKey, previousVerificationKey]
    : [verificationKey]
  if (endpointId !== undefined) {
    const publicKeys = keys.map((key) =>
      createPublicKey({
        format: 'jwk',
        key: {
          kty: 'OKP',
          crv: 'Ed25519',
          x: Buffer.from(key.slice('whpk_'.length), 'base64').toString('base64url'),
        },
      }),
    )
    return (prefix: string, body: Buffer, signatures: string[]) => {
      const digest = createHash('sha256').update(`${endpointId}.${prefix}`).update(body).digest()
      return signatures.some((signature) => {
        if (!signature.startsWith('v2a,')) {
          return false
        }
        const bytes = canonicalBase64(signature.slice('v2a,'.length))
        return bytes?.length === 64 && publicKeys.some((key) => verify(null, digest, key, bytes))
      })
    }
  }
  const secrets = keys.map((key) => Buffer.from(key.slice('whsec_'.length), 'base64'))
  return (prefix: string, body: Buffer, signatures: string[]) =>
    secrets.some((key) => {
      const expected = createHmac('sha256', key).update(prefix).update(body).digest()
      return signatures.some((signature) => {
        if (!signature.startsWith('v1,')) {
          return false
        }
        const bytes = canonicalBase64(signature.slice('v1,'.length))
        return bytes?.length === expected.length && timingSafeEqual(expected, bytes)
      })
    })
}

const decoder = new TextDecoder('utf-8', { fatal: true })

/** Standard Webhooks 的事件 ID 只取已签名的 webhook-id。 */
export function createStandardWebhookAdapter(
  options: StandardWebhookAdapterOptions,
): WebhookProviderAdapter {
  if (!options.provider.trim() || options.provider.length > 64) {
    throw new Error('Webhook 渠道标识应为 1 至 64 个字符')
  }
  const verifySignatures = createVerifier(options)
  const skew = options.maxClockSkewSeconds ?? 300
  if (!Number.isSafeInteger(skew) || skew <= 0) {
    throw new Error('Standard Webhooks 时间窗必须为正整数秒')
  }
  return {
    provider: options.provider,
    verifyAndParse: ({ rawBody, headers, nowMs }) => {
      const eventId = readSingleHeader(headers, 'webhook-id')
      if (!eventId || eventId.length > 256 || !/^[!-~]+$/.test(eventId) || /[.,]/.test(eventId)) {
        return fail(401, 'Standard Webhooks 事件 ID 无效')
      }
      const timestamp = readSingleHeader(headers, 'webhook-timestamp')
      if (!timestamp || !/^\d{9,12}$/.test(timestamp)) {
        return fail(401, 'Webhook 时间戳无效')
      }
      if (Math.abs(Math.floor(nowMs / 1000) - Number(timestamp)) > skew) {
        return fail(401, 'Webhook 回调时间戳已过期')
      }
      const signatures = readSingleHeader(headers, 'webhook-signature')?.split(' ')
      if (!signatures || !verifySignatures(`${eventId}.${timestamp}.`, rawBody, signatures)) {
        return fail(401, 'Webhook 签名验证失败')
      }
      let payload: unknown
      try {
        payload = JSON.parse(decoder.decode(rawBody))
      } catch {
        return fail(400, 'Webhook JSON 报文无效')
      }
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        return fail(400, 'Webhook 报文必须是 JSON 对象')
      }
      const parsed = payload as Record<string, unknown>
      const account = Object.hasOwn(parsed, 'merchant_account')
        ? parsed['merchant_account']
        : 'default'
      if (
        typeof account !== 'string' ||
        !account.trim() ||
        account.length > 128 ||
        account.includes('\0')
      ) {
        return fail(400, 'Webhook 商户账号无效')
      }
      return { ok: true, event: { merchantAccount: account, eventId, payload: parsed } }
    },
    acceptedReply: () => options.acceptedReply ?? { status: 204, body: '' },
  }
}
