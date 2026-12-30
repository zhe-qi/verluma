import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

import { z } from 'zod'

export interface CredentialContext {
  readonly id: string
  readonly tenantId: string
  readonly platform: string
  readonly enterpriseId: string
  readonly appId: string
}

export interface CredentialKeyring {
  readonly active: string
  /** 版本名对应 32 字节密钥的标准 Base64 表示。轮换期间保留旧密钥供解密。 */
  readonly keys: Readonly<Record<string, string>>
}

const credentialsSchema = z.strictObject({
  appSecret: z.string().min(1),
  token: z.string().min(1).optional(),
  dingtalkHrm: z.boolean().or(z.literal('v1')).optional(),
  aesKey: z.string().min(1).optional(),
})
export type EnterpriseCredentials = z.infer<typeof credentialsSchema>

const version = 'v1'
const nonceLength = 12
const tagLength = 16

function getKey(keyring: CredentialKeyring, keyId: string) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(keyId) || !Object.hasOwn(keyring.keys, keyId)) {
    throw new Error('企业凭证密钥版本无效')
  }
  const encoded = keyring.keys[keyId]
  if (!encoded) {
    throw new Error('企业凭证密钥缺失')
  }
  const key = Buffer.from(encoded, 'base64')
  if (key.length !== 32 || key.toString('base64') !== encoded) {
    throw new Error('企业凭证密钥格式无效')
  }
  return key
}

function associatedData(context: CredentialContext, keyId: string) {
  const { id, tenantId, platform, enterpriseId, appId } = context
  const binding = [id, tenantId, platform, enterpriseId, appId]
  if (binding.some((field) => typeof field !== 'string' || !field.trim())) {
    throw new Error('企业凭证绑定信息缺失')
  }
  // 固定字段顺序并保留字段边界，避免连接器对象的其他字段或顺序影响解密。
  return Buffer.from(JSON.stringify(['verluma:enterprise-credentials', version, keyId, ...binding]))
}

/** 不透传校验错误、原始数据或密钥信息到上层日志。 */
function protectCredentials<T>(operation: () => T): T {
  try {
    return operation()
  } catch {
    throw new Error('企业凭证处理失败')
  }
}

export function sealCredentials(
  context: CredentialContext,
  keyring: CredentialKeyring,
  credentials: EnterpriseCredentials,
): string {
  return protectCredentials(() => {
    const keyId = keyring.active
    const nonce = randomBytes(nonceLength)
    const cipher = createCipheriv('aes-256-gcm', getKey(keyring, keyId), nonce, {
      authTagLength: tagLength,
    })
    cipher.setAAD(associatedData(context, keyId))
    const ciphertext = cipher.update(JSON.stringify(credentialsSchema.parse(credentials)), 'utf8')
    const body = Buffer.concat([nonce, ciphertext, cipher.final(), cipher.getAuthTag()])
    return `${version}.${keyId}.${body.toString('base64url')}`
  })
}

export function openCredentials(
  context: CredentialContext,
  keyring: CredentialKeyring,
  sealed: string,
): EnterpriseCredentials {
  return protectCredentials(() => {
    const [format, keyId, payload, extra] = sealed.split('.')
    if (format !== version || !keyId || !payload || extra !== undefined) {
      throw new Error('企业凭证密文格式无效')
    }
    const body = Buffer.from(payload, 'base64url')
    if (body.length <= nonceLength + tagLength || body.toString('base64url') !== payload) {
      throw new Error('企业凭证密文内容无效')
    }
    const decipher = createDecipheriv(
      'aes-256-gcm',
      getKey(keyring, keyId),
      body.subarray(0, nonceLength),
      {
        authTagLength: tagLength,
      },
    )
    decipher.setAAD(associatedData(context, keyId))
    decipher.setAuthTag(body.subarray(-tagLength))
    const plaintext = Buffer.concat([
      decipher.update(body.subarray(nonceLength, -tagLength)),
      decipher.final(),
    ])
    return credentialsSchema.parse(JSON.parse(plaintext.toString('utf8')))
  })
}
