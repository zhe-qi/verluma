import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { createRowMapper } from './row-types.ts'

const TimedSchema = z.object({
  id: z.string(),
  name: z.string(),
  count: z.number(),
  createdAt: z.string(),
  updatedAt: z.string().nullable(),
})

const CREATED_AT = Temporal.Instant.from('2026-11-25T08:30:00Z')
const UPDATED_AT = Temporal.Instant.from('2026-11-25T09:45:00Z')

const toTimed = createRowMapper(TimedSchema, ['createdAt', 'updatedAt'])

function baseRow() {
  return {
    id: '0195b4e2-0000-7000-8000-000000000001',
    name: '示例',
    count: 3,
    createdAt: CREATED_AT,
    updatedAt: UPDATED_AT,
  }
}

describe('createRowMapper 纯映射工厂', () => {
  it('按契约 shape 做 1:1 映射，并把 Temporal.Instant 转为 ISO 8601 字符串', () => {
    const result = toTimed(baseRow())

    expect(result).toEqual({
      id: '0195b4e2-0000-7000-8000-000000000001',
      name: '示例',
      count: 3,
      createdAt: CREATED_AT.toString(),
      updatedAt: UPDATED_AT.toString(),
    })
    expect(result.createdAt).toBe('2026-11-25T08:30:00Z')
  })

  it('可空时间列 `null` 原样保留、非空时正常转字符串', () => {
    const withNull = toTimed({ ...baseRow(), updatedAt: null })
    expect(withNull.updatedAt).toBeNull()

    const withInstant = toTimed({ ...baseRow(), updatedAt: UPDATED_AT })
    expect(withInstant.updatedAt).toBe(UPDATED_AT.toString())
  })

  it('严格剥离契约外的数据库内部列，输出键与 schema.shape 完全一致', () => {
    const rowWithInternalColumns = {
      ...baseRow(),
      createdBy: '0195b4e2-0000-7000-8000-00000000000a',
      updatedBy: '0195b4e2-0000-7000-8000-00000000000b',
      deletedAt: CREATED_AT,
      secretHash: 'super-secret',
    }

    const result = toTimed(rowWithInternalColumns)

    expect(Object.keys(result)).toEqual(Object.keys(TimedSchema.shape))
    expect(result).not.toHaveProperty('createdBy')
    expect(result).not.toHaveProperty('updatedBy')
    expect(result).not.toHaveProperty('deletedAt')
    expect(result).not.toHaveProperty('secretHash')
  })

  it('不传 instantKeys 时仅做字段白名单投影，不改写字段值', () => {
    const projectOnly = createRowMapper(TimedSchema)
    const row = {
      id: '0195b4e2-0000-7000-8000-000000000001',
      name: '示例',
      count: 3,
      createdAt: '2026-11-25T08:30:00Z',
      updatedAt: '2026-11-25T09:45:00Z',
      createdBy: '0195b4e2-0000-7000-8000-00000000000a',
    }

    const result = projectOnly(row)

    expect(Object.keys(result)).toEqual(Object.keys(TimedSchema.shape))
    expect(result.createdAt).toBe(row.createdAt)
    expect(result.updatedAt).toBe(row.updatedAt)
    expect(result).not.toHaveProperty('createdBy')
  })

  it('纯函数：不修改输入对象，且返回全新对象', () => {
    const row = Object.freeze(baseRow())
    const result = toTimed(row)

    expect(row.createdAt).toBe(CREATED_AT)
    expect(row.updatedAt).toBe(UPDATED_AT)
    expect(result).not.toBe(row)
    expect(result).toEqual({
      ...row,
      createdAt: CREATED_AT.toString(),
      updatedAt: UPDATED_AT.toString(),
    })
  })
})
