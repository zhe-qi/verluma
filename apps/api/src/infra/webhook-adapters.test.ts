import { createHmac, generateKeyPairSync } from 'node:crypto'

import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'

import { buildWebhookLayer, createDefaultWebhookAdapters } from '../composition/layers.ts'
import { createStandardWebhookAdapter } from './webhook-adapters.ts'

// Standard Webhooks 官方 JavaScript 测试中的固定向量，期望签名不由被测代码生成。
// https://github.com/standard-webhooks/standard-webhooks/blob/main/libraries/javascript/src/webhook.test.ts#L291-L302
const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw' // gitleaks:allow
const next = 'whsec_' + Buffer.alloc(32, 9).toString('base64')
const nowMs = 1614265330_000
const rawBody = Buffer.from('{"test": 2432232314}')
const signature = 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE='
const headers = {
  'webhook-id': 'msg_p5jXN8AQM9LWM0D4loKWxJek',
  'webhook-timestamp': '1614265330',
  'webhook-signature': signature,
}
const adapter = createStandardWebhookAdapter({ provider: 'standard', verificationKey: secret })

describe('Standard Webhooks', () => {
  it('匹配官方向量，允许窗口边界与多签名，原始字节、事件 ID 和时间戳均不可替换', () => {
    for (const delta of [-300, 0, 300]) {
      expect(
        adapter.verifyAndParse({
          rawBody,
          nowMs: nowMs + delta * 1000,
          headers: {
            ...headers,
            'webhook-signature': 'v2,abc v1,invalid ' + signature + ' v1,abc',
          },
        }),
      ).toEqual({
        ok: true,
        event: {
          eventId: headers['webhook-id'],
          merchantAccount: 'default',
          payload: { test: 2432232314 },
        },
      })
    }
    for (const delta of [-301, 301]) {
      expect(
        adapter.verifyAndParse({ rawBody, headers, nowMs: nowMs + delta * 1000 }),
      ).toMatchObject({ ok: false, reply: { status: 401 } })
    }
    for (const changes of [
      { 'webhook-id': undefined },
      { 'webhook-id': 'other' },
      { 'webhook-id': [headers['webhook-id'], 'other'] },
      { 'webhook-timestamp': '1614265331' },
      { 'webhook-timestamp': '1614265330.0' },
      { 'webhook-timestamp': undefined },
      { 'webhook-signature': undefined },
      { 'webhook-signature': signature.replace('v1,', 'v2,') },
      { 'webhook-signature': signature + '!' },
      { 'webhook-signature': signature.slice(0, -1) },
    ]) {
      expect(
        adapter.verifyAndParse({ rawBody, nowMs, headers: { ...headers, ...changes } }),
      ).toMatchObject({ ok: false, reply: { status: 401 } })
    }
    expect(
      adapter.verifyAndParse({ rawBody: Buffer.from('{"test":2432232314}'), headers, nowMs }),
    ).toMatchObject({ ok: false, reply: { status: 401 } })
  })

  it('密钥需为带前缀的规范 Base64，解码后 24 至 64 字节，旧密钥也须合法', () => {
    for (const invalid of [
      '',
      secret.slice(6),
      secret + '!',
      next.slice(0, -1),
      'whsec_',
      'whsec_' + Buffer.alloc(23).toString('base64'),
      'whsec_' + Buffer.alloc(65).toString('base64'),
    ]) {
      expect(() =>
        createStandardWebhookAdapter({ provider: 'test', verificationKey: invalid }),
      ).toThrow(/密钥/)
      expect(() =>
        createStandardWebhookAdapter({
          provider: 'test',
          verificationKey: secret,
          previousVerificationKey: invalid,
        }),
      ).toThrow(/密钥/)
    }
    for (const maxClockSkewSeconds of [0, -1, Number.NaN, Infinity]) {
      expect(() =>
        createStandardWebhookAdapter({
          provider: 'test',
          verificationKey: secret,
          maxClockSkewSeconds,
        }),
      ).toThrow(/时间窗/)
    }
    expect(() =>
      createStandardWebhookAdapter({ provider: 'x'.repeat(65), verificationKey: secret }),
    ).toThrow(/渠道标识/)
  })

  it('v1 轮换期间接受两个密钥，撤掉旧密钥后只接受当前密钥', () => {
    const current = { WEBHOOK_PROVIDER_NAME: 'standard', WEBHOOK_VERIFICATION_KEY: next }
    const nextSignature =
      'v1,' +
      createHmac('sha256', Buffer.alloc(32, 9))
        .update(headers['webhook-id'] + '.1614265330.')
        .update(rawBody)
        .digest('base64')
    for (const rotating of [true, false]) {
      const [standard] = createDefaultWebhookAdapters({
        ...current,
        ...(rotating && { WEBHOOK_PREVIOUS_VERIFICATION_KEY: secret }),
      })
      expect(standard!.verifyAndParse({ rawBody, nowMs, headers }).ok).toBe(rotating)
      expect(
        standard!.verifyAndParse({
          rawBody,
          nowMs,
          headers: { ...headers, 'webhook-signature': nextSignature },
        }).ok,
      ).toBe(true)
    }
    expect(() => buildWebhookLayer(current)).toThrow(/webhookProcessor/)
    expect(() => buildWebhookLayer(current, () => Effect.void)).not.toThrow()
  })

  // https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md#asymmetric-signatures
  it('v2a 官方向量绑定本地端点和原始字节，轮换期间也拒绝算法降级与请求头指定的端点', () => {
    const endpointId = 'ep_2fVZdC8Kx9TR4ZoCqHWt3NnLgRb'
    const publicKey = 'whpk_uWKK13PfwqyOgrqT0OrWKcS2uVD7e89+oUKnkoPjx7w='
    const rotated = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' })
    const newKey = 'whpk_' + Buffer.from(rotated.x!, 'base64url').toString('base64')
    const signed =
      'v2a,kG9XaxZjAEpKB8KeQQb5G1Xp73YH5Rf5gxoWe7cg1kYMiyspdtZXe9w+dAwKeOurAwxfqmlOG/QR4m9s37DzAg=='
    const request = {
      rawBody: Buffer.from(
        '{"type":"contact.created","timestamp":"2022-11-03T20:26:10.344522Z","data":{"id":"1f81eb52-5198-4599-803e-771906343485"}}',
      ),
      nowMs: 1674087231_000,
      headers: {
        'webhook-id': 'msg_2KWPBgLlAfxdpx2AI54pPJ85f4W',
        'webhook-timestamp': '1674087231',
        'webhook-signature': 'v1,invalid ' + signed,
        'webhook-endpoint-id': endpointId,
      },
    }
    const config = {
      WEBHOOK_PROVIDER_NAME: 'standard',
      WEBHOOK_VERIFICATION_KEY: publicKey,
      WEBHOOK_ENDPOINT_ID: endpointId,
    }
    const [standard] = createDefaultWebhookAdapters(config)
    expect(standard!.verifyAndParse(request)).toMatchObject({
      ok: true,
      event: { eventId: request.headers['webhook-id'] },
    })
    expect(
      standard!.verifyAndParse({
        ...request,
        rawBody: Buffer.concat([request.rawBody, Buffer.from(' ')]),
      }).ok,
    ).toBe(false)
    expect(standard!.verifyAndParse({ rawBody, headers, nowMs }).ok).toBe(false)
    for (const changed of [
      { 'webhook-id': 'other' },
      { 'webhook-timestamp': '1674087230' },
      { 'webhook-signature': signed.replace('v2a,', 'v1a,') },
      { 'webhook-signature': signed.slice(0, -1) },
    ]) {
      expect(
        standard!.verifyAndParse({ ...request, headers: { ...request.headers, ...changed } }).ok,
      ).toBe(false)
    }
    const [other] = createDefaultWebhookAdapters({ ...config, WEBHOOK_ENDPOINT_ID: 'ep_other' })
    expect(other!.verifyAndParse(request).ok).toBe(false)
    for (const rotating of [true, false]) {
      const [changed] = createDefaultWebhookAdapters({
        ...config,
        WEBHOOK_VERIFICATION_KEY: newKey,
        ...(rotating && { WEBHOOK_PREVIOUS_VERIFICATION_KEY: publicKey }),
      })
      expect(changed!.verifyAndParse(request).ok).toBe(rotating)
    }
    for (const invalid of [
      { WEBHOOK_ENDPOINT_ID: 'ep.other' },
      { WEBHOOK_VERIFICATION_KEY: 'whpk_' + Buffer.alloc(31).toString('base64') },
      { WEBHOOK_PREVIOUS_VERIFICATION_KEY: secret },
      { WEBHOOK_VERIFICATION_KEY: 'whsk_' + Buffer.alloc(32).toString('base64') },
    ]) {
      expect(() => createDefaultWebhookAdapters({ ...config, ...invalid })).toThrow(
        /公钥|密钥|端点 ID/,
      )
    }
  })
})
