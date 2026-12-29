import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'

import { SaxesParser } from 'saxes'
import { z } from 'zod'

import type { EnterpriseCredentials } from './enterprise-credentials.ts'
import type { DirectoryApplication } from './enterprise-directory.ts'

export interface CallbackRequest {
  readonly method: string
  readonly headers: IncomingHttpHeaders
  readonly query: Record<string, unknown>
  readonly body: Buffer
}
interface Verified {
  readonly eventId?: string
  readonly response: string | Record<string, string>
}

const utf8 = new TextDecoder('utf-8', { fatal: true })
const identifier = z.string().min(1).max(256).regex(/^\S+$/)
const encrypted = z.strictObject({ encrypt: z.string().min(1) })
const ding = z.object({
  EventType: identifier,
  CorpId: identifier.optional(),
  eventId: identifier.optional(),
})
export const dingDirectoryEvents = new Set([
  'user_add_org',
  'user_modify_org',
  'user_leave_org',
  'user_active_org',
  'org_dept_create',
  'org_dept_modify',
  'org_dept_remove',
  'label_user_change',
  'emp_label_scope_change',
  'label_conf_modify',
])
const changes = new Set([
  'create_user',
  'update_user',
  'delete_user',
  'create_party',
  'update_party',
  'delete_party',
  'update_tag',
])
const feishu = z.object({
  schema: z.literal('2.0'),
  header: z.object({
    event_id: identifier,
    app_id: identifier,
    tenant_key: identifier,
    token: identifier.optional(),
    event_type: z.enum([
      'contact.user.created_v3',
      'contact.user.updated_v3',
      'contact.user.deleted_v3',
      'contact.department.created_v3',
      'contact.department.updated_v3',
      'contact.department.deleted_v3',
    ]),
  }),
  event: z.object({}),
})
const challenge = z.object({
  type: z.literal('url_verification'),
  token: identifier,
  challenge: identifier,
})

function ensure(condition: unknown): asserts condition {
  if (!condition) {
    throw new Error('企业事件格式或来源无效')
  }
}

function equal(actual: unknown, expected: string) {
  if (typeof actual !== 'string') {
    return false
  }
  const a = Buffer.from(actual)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

function decode(value: string) {
  const bytes = Buffer.from(value, 'base64')
  ensure(bytes.length && bytes.toString('base64') === value)
  return bytes
}

function timestamp(value: unknown, now: number) {
  ensure(typeof value === 'string' && /^\d{10}(?:\d{3})?$/.test(value))
  ensure(Math.abs(now - Number(value) * (value.length === 10 ? 1000 : 1)) <= 300_000)
  return value
}

function digest(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

// https://open.dingtalk.com/document/development/develop-stream-mode-push-server
// https://developer.work.weixin.qq.com/document/path/90968
function signature(token: string, time: string, nonce: string, cipher: string) {
  return createHash('sha1').update([token, time, nonce, cipher].sort().join('')).digest('hex')
}

function unpack(
  request: CallbackRequest,
  now: number,
  encryptedBody: string,
  receiver: string,
  token: string,
  aesKey: string,
) {
  const time = timestamp(request.query['timestamp'], now)
  const nonce = identifier.parse(request.query['nonce'])
  ensure(equal(request.query['msg_signature'], signature(token, time, nonce, encryptedBody)))
  ensure(aesKey.length === 43)
  const key = decode(`${aesKey}=`)
  const cipher = decode(encryptedBody)
  ensure(key.length === 32 && cipher.length % 32 === 0)
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16)).setAutoPadding(false)
  const padded = Buffer.concat([decipher.update(cipher), decipher.final()])
  // 两个平台约定按 32 字节填充，不能直接使用 Node 的 16 字节自动填充。
  const pad = padded.at(-1)!
  ensure(pad > 0 && pad <= 32 && padded.subarray(-pad).equals(Buffer.alloc(pad, pad)))
  const bytes = padded.subarray(0, padded.length - pad)
  const end = 20 + bytes.readUInt32BE(16)
  ensure(end > 20 && end < bytes.length && bytes.subarray(end).equals(Buffer.from(receiver)))
  return { key, payload: bytes.subarray(20, end) }
}

function dingSuccess(key: Buffer, owner: string, token: string, now: number) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(7)
  const value = Buffer.concat([randomBytes(16), length, Buffer.from('success'), Buffer.from(owner)])
  const pad = 32 - (value.length % 32)
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16)).setAutoPadding(false)
  const encrypt = Buffer.concat([
    cipher.update(value),
    cipher.update(Buffer.alloc(pad, pad)),
    cipher.final(),
  ]).toString('base64')
  const nonce = randomBytes(16).toString('hex')
  const timeStamp = String(now)
  return { nonce, timeStamp, encrypt, msg_signature: signature(token, timeStamp, nonce, encrypt) }
}

// 只读取第一层的协议字段，不拼装成员资料，也不允许 DTD、实体声明或嵌套字段覆盖来源。
const fields = new Set([
  'ToUserName',
  'FromUserName',
  'Encrypt',
  'AgentID',
  'MsgType',
  'Event',
  'ChangeType',
])
function readXml(body: Buffer) {
  const parser = new SaxesParser({ xmlns: false })
  const values = new Map<string, string>()
  let depth = 0
  let field: string | undefined
  parser.on('doctype', () => ensure(false))
  parser.on('opentag', ({ name }) => {
    depth += 1
    ensure(depth <= 16 && (depth !== 1 || name === 'xml') && !field)
    if (fields.has(name)) {
      ensure(depth === 2 && !values.has(name))
      field = name
      values.set(name, '')
    }
  })
  const append = (value: string) => {
    if (field) {
      values.set(field, values.get(field) + value)
    }
  }
  parser.on('text', append)
  parser.on('cdata', append)
  parser.on('closetag', () => {
    field = undefined
    depth -= 1
  })
  parser.write(utf8.decode(body)).close()
  return values
}

function wecom(
  app: DirectoryApplication,
  request: CallbackRequest,
  now: number,
  token: string,
  aesKey: string,
  agentId?: string,
): Verified {
  const corp = app.enterpriseId
  if (request.method === 'GET') {
    const echo = z.string().min(1).max(4096).parse(request.query['echostr'])
    const response = utf8.decode(unpack(request, now, echo, corp, token, aesKey).payload)
    // GET 与 POST 使用同一套签名，只能返回平台的随机验证串，禁止回显通讯录明文。
    ensure(/^[A-Za-z0-9_+/=-]{1,256}$/.test(response))
    return { response }
  }
  ensure(request.method === 'POST')
  const envelope = readXml(request.body)
  ensure(envelope.get('ToUserName') === corp && (!agentId || envelope.get('AgentID') === agentId))
  const cipher = envelope.get('Encrypt')
  ensure(cipher)
  const { payload } = unpack(request, now, cipher, corp, token, aesKey)
  const body = readXml(payload)
  ensure(
    body.get('ToUserName') === corp &&
      body.get('FromUserName') === 'sys' &&
      body.get('MsgType') === 'event' &&
      body.get('Event') === 'change_contact' &&
      changes.has(body.get('ChangeType') ?? ''),
  )
  // 通讯录回调没有稳定 MsgId。按已认证的明文去重，重新加密投递也只核对一次。
  return { eventId: digest(payload), response: 'success' }
}

export function feishuEventId(body: unknown, app: DirectoryApplication, token?: string) {
  const { header } = feishu.parse(body)
  ensure(
    app.platform === 'feishu' &&
      header.app_id === app.appId &&
      header.tenant_key === app.enterpriseId,
  )
  ensure(!token || equal(header.token, token))
  return header.event_id
}

// https://open.feishu.cn/document/event-subscription-guide/callback-subscription/receive-and-handle-callbacks
function feishuCallback(
  app: DirectoryApplication,
  request: CallbackRequest,
  now: number,
  token: string,
  aesKey: string,
  encrypt: string,
): Verified {
  const headers = request.headers
  const signed = headers['x-lark-signature'] !== undefined
  if (signed) {
    const time = timestamp(headers['x-lark-request-timestamp'], now)
    const nonce = identifier.parse(headers['x-lark-request-nonce'])
    // 保留原始字节，包括 JSON 属性顺序、空格及换行。
    const expected = createHash('sha256')
      .update(time + nonce + aesKey)
      .update(request.body)
      .digest('hex')
    ensure(equal(headers['x-lark-signature'], expected))
  }
  const cipher = decode(encrypt)
  const key = createHash('sha256').update(aesKey).digest()
  const decipher = createDecipheriv('aes-256-cbc', key, cipher.subarray(0, 16))
  const plain: unknown = JSON.parse(
    utf8.decode(Buffer.concat([decipher.update(cipher.subarray(16)), decipher.final()])),
  )
  const check = challenge.safeParse(plain)
  if (check.success) {
    ensure(equal(check.data.token, token))
    return { response: { challenge: check.data.challenge } }
  }
  // URL 验证不一定发送签名头，只有携带签名的 2.0 事件才允许执行核对。
  ensure(signed)
  return { eventId: feishuEventId(plain, app, token), response: {} }
}

export function verifyEnterpriseEvent(
  config: { mode: 'dingtalk' | 'feishu' | 'wecom_sync'; agentId?: string },
  app: DirectoryApplication,
  credentials: EnterpriseCredentials,
  request: CallbackRequest,
  now: number,
): Verified | null {
  try {
    const { token, aesKey } = credentials
    ensure(token && aesKey && app.appId && app.enterpriseId)
    if (config.mode === 'wecom_sync') {
      ensure(app.platform === 'wecom')
      return wecom(app, request, now, token, aesKey, config.agentId)
    }
    ensure(config.mode === app.platform && request.method === 'POST')
    const { encrypt } = encrypted.parse(JSON.parse(utf8.decode(request.body)))
    if (config.mode === 'feishu') {
      return feishuCallback(app, request, now, token, aesKey, encrypt)
    }
    const { key, payload } = unpack(request, now, encrypt, app.appId, token, aesKey)
    const event = ding.parse(JSON.parse(utf8.decode(payload)))
    if (event.EventType === 'check_url') {
      ensure(event.CorpId === undefined || event.CorpId === app.enterpriseId)
      return { response: dingSuccess(key, app.appId, token, now) }
    }
    ensure(event.CorpId === app.enterpriseId && dingDirectoryEvents.has(event.EventType))
    return {
      eventId: event.eventId ?? digest(payload),
      response: dingSuccess(key, app.appId, token, now),
    }
  } catch {
    // 签名、接收方、密文、填充及报文异常统一处理，不向客户端和日志泄露细节。
    return null
  }
}
