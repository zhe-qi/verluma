import { randomBytes } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { openCredentials, sealCredentials } from './enterprise-credentials.ts'

const context = {
  id: 'connection-A',
  tenantId: 'tenant-A',
  platform: 'dingtalk',
  enterpriseId: 'enterprise-A',
  appId: 'app-A',
}
const keyring = { active: 'old', keys: { old: randomBytes(32).toString('base64') } }
const credentials = { appSecret: '测试应用密钥', token: '测试令牌', aesKey: '测试回调密钥' }
const failure = /^企业凭证处理失败$/

describe('企业应用凭证', () => {
  it('随机加密并解密凭证，支持仅配置应用密钥', () => {
    for (const value of [credentials, { appSecret: credentials.appSecret }]) {
      const sealed = sealCredentials(context, keyring, value)
      expect(sealed).not.toBe(sealCredentials(context, keyring, value))
      for (const field of Object.values(value)) {
        expect(sealed).not.toContain(field)
      }
      expect(openCredentials(context, keyring, sealed)).toEqual(value)
    }
  })

  it('轮换期间旧密钥仍可读，重加密后可移除旧密钥', () => {
    const rotated = {
      active: 'new',
      keys: { ...keyring.keys, new: randomBytes(32).toString('base64') },
    }
    const retired = { active: 'new', keys: { new: rotated.keys.new } }
    const old = sealCredentials(context, keyring, credentials)
    const current = sealCredentials(context, rotated, openCredentials(context, rotated, old))
    expect(openCredentials(context, retired, current)).toEqual(credentials)
    expect(() => openCredentials(context, retired, old)).toThrow(failure)
    expect(() => openCredentials(context, keyring, current)).toThrow(failure)
  })

  it.each(['id', 'tenantId', 'platform', 'enterpriseId', 'appId'] as const)(
    '拒绝在 %s 不同的连接器上解密',
    (field) => {
      const sealed = sealCredentials(context, keyring, credentials)
      expect(() => openCredentials({ ...context, [field]: 'other' }, keyring, sealed)).toThrow(
        failure,
      )
      expect(() => sealCredentials({ ...context, [field]: '' }, keyring, credentials)).toThrow(
        failure,
      )
    },
  )

  it('拒绝被篡改的随机数、密文、认证标签、版本和密钥别名', () => {
    const sealed = sealCredentials(context, keyring, credentials)
    const aliases = { active: 'old', keys: { ...keyring.keys, alias: keyring.keys.old } }
    const payload = Buffer.from(sealed.slice('v1.old.'.length), 'base64url')
    for (const index of [0, 12, payload.length - 1]) {
      const tampered = Buffer.from(payload)
      tampered.writeUInt8(tampered.readUInt8(index) ^ 1, index)
      expect(() =>
        openCredentials(context, keyring, `v1.old.${tampered.toString('base64url')}`),
      ).toThrow(failure)
    }
    for (const tampered of [
      sealed.replace('v1.', 'v2.'),
      sealed.replace('.old.', '.alias.'),
      sealed.slice(0, -1),
      `${sealed}=`,
      `${sealed}.extra`,
      'v1.old.AA',
      '',
    ]) {
      expect(() => openCredentials(context, aliases, tampered)).toThrow(failure)
    }
  })

  it('拒绝无效或错误的密钥和不合规凭证，错误不含原始值', () => {
    const sealed = sealCredentials(context, keyring, credentials)
    for (const old of [
      credentials.appSecret,
      randomBytes(16).toString('base64'),
      `${keyring.keys.old} `,
    ]) {
      expect(() => sealCredentials(context, { active: 'old', keys: { old } }, credentials)).toThrow(
        failure,
      )
    }
    const wrong = { active: 'old', keys: { old: randomBytes(32).toString('base64') } }
    expect(() => openCredentials(context, wrong, sealed)).toThrow(failure)
    expect(() => sealCredentials(context, keyring, { ...credentials, appSecret: '' })).toThrow(
      failure,
    )
    const invalid = { ...credentials, [credentials.token]: '不应保存的字段' }
    expect(() => sealCredentials(context, keyring, invalid)).toThrow(failure)
  })
})
