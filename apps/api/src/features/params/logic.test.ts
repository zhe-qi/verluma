import { describe, expect, it } from 'vitest'

import { encodeCursor } from '@verluma/contract'

import {
  isValidParamValueForType,
  parseAiConversationRetentionDays,
  parseParamCursor,
  sanitizeParamSnapshot,
  toParam,
} from './logic.ts'

const PARAM_ID = '0195b4e2-0000-7000-8000-000000000202'

describe('params 纯函数核心', () => {
  it('按 valueType 穷尽校验系统参数值格式', () => {
    expect(isValidParamValueForType('任意字符串', 'string')).toBe(true)
    expect(isValidParamValueForType('', 'string')).toBe(true)

    expect(isValidParamValueForType('42.5', 'number')).toBe(true)
    expect(isValidParamValueForType('   ', 'number')).toBe(false)
    expect(isValidParamValueForType('NaN', 'number')).toBe(false)
    expect(isValidParamValueForType('Infinity', 'number')).toBe(false)

    expect(isValidParamValueForType('true', 'boolean')).toBe(true)
    expect(isValidParamValueForType('false', 'boolean')).toBe(true)
    expect(isValidParamValueForType('1', 'boolean')).toBe(false)

    expect(isValidParamValueForType('{"enabled":true}', 'json')).toBe(true)
    expect(isValidParamValueForType('{invalid', 'json')).toBe(false)
  })

  it('AI 会话保留期使用独立的 180 天默认值，并限制正整数的范围', () => {
    expect(parseAiConversationRetentionDays(undefined)).toBe(180)
    expect(parseAiConversationRetentionDays('1e3')).toBe(180)
    expect(parseAiConversationRetentionDays(' 30 ')).toBe(30)
    expect(parseAiConversationRetentionDays('6')).toBe(7)
    expect(parseAiConversationRetentionDays('3651')).toBe(3650)
  })

  it('sanitizeParamSnapshot 对私有参数值脱敏，公开参数原样返回', () => {
    const at = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000)
    const base = {
      id: PARAM_ID,
      key: 'secret.key',
      name: '密钥',
      value: 'top-secret',
      valueType: 'string' as const,
      description: null,
      isReadonly: false,
      createdAt: at,
      updatedAt: at,
    }

    const privateParam = toParam({ ...base, isPublic: false })
    expect(sanitizeParamSnapshot(privateParam)).toEqual({
      ...privateParam,
      value: '[REDACTED_PRIVATE_PARAM]',
    })

    const publicParam = toParam({ ...base, isPublic: true })
    expect(sanitizeParamSnapshot(publicParam)).toEqual(publicParam)
  })

  it('parseParamCursor 区分无游标 / 非法游标 / key 与 createdAt 合法游标', () => {
    expect(parseParamCursor(undefined, 'createdAt')).toEqual({ kind: 'none' })
    expect(parseParamCursor('!!!not-a-cursor!!!', 'createdAt')).toEqual({ kind: 'invalid' })

    expect(parseParamCursor(encodeCursor({ sortByVal: 'site.name', id: PARAM_ID }), 'key')).toEqual(
      {
        kind: 'decoded',
        cursor: { sortBy: 'key', value: 'site.name', id: PARAM_ID },
      },
    )

    const at = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000)
    expect(
      parseParamCursor(encodeCursor({ sortByVal: at.toString(), id: PARAM_ID }), 'createdAt'),
    ).toEqual({
      kind: 'decoded',
      cursor: { sortBy: 'createdAt', value: at, id: PARAM_ID },
    })

    expect(
      parseParamCursor(encodeCursor({ sortByVal: 'not-a-time', id: PARAM_ID }), 'createdAt'),
    ).toEqual({ kind: 'invalid' })
  })
})
