import { describe, expect, it } from 'vitest'

import { generateStrongPassword } from './password-generator'

describe('generateStrongPassword', () => {
  it('默认生成长度为 14 的密码', () => {
    expect(generateStrongPassword()).toHaveLength(14)
  })

  it('遵循指定长度', () => {
    expect(generateStrongPassword(20)).toHaveLength(20)
    expect(generateStrongPassword(4)).toHaveLength(4)
  })

  it('包含大写、小写、数字与安全符号', () => {
    for (let i = 0; i < 20; i += 1) {
      const password = generateStrongPassword(16)
      expect(password).toMatch(/[A-Z]/)
      expect(password).toMatch(/[a-z]/)
      expect(password).toMatch(/[0-9]/)
      expect(password).toMatch(/[!@#$%^&*]/)
    }
  })

  it('不包含易混淆字符', () => {
    for (let i = 0; i < 50; i += 1) {
      expect(generateStrongPassword(24)).not.toMatch(/[0O1lI]/)
    }
  })

  it('每次生成结果具备随机性', () => {
    const samples = new Set<string>()
    for (let i = 0; i < 30; i += 1) {
      samples.add(generateStrongPassword(14))
    }
    expect(samples.size).toBeGreaterThan(1)
  })

  it('拒绝过短长度', () => {
    expect(() => generateStrongPassword(3)).toThrow(RangeError)
  })
})
