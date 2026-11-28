import { describe, expect, it } from 'vitest'

import { PublicDictItemSchema } from '@verluma/contract'

import { toDictItem, toPublicDict } from './logic.ts'

const DICT_TYPE_ID = '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b51'
const ITEM_ID = '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b52'
const ACTOR_ID = '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b53'
const CREATED_AT = Temporal.Instant.from('2026-11-25T14:30:00Z')
const UPDATED_AT = Temporal.Instant.from('2026-11-26T09:00:00Z')

/** 覆盖全部内部列的字典项行：公开投影必须把这些字段全部丢弃 */
const dictItemRow = {
  id: ITEM_ID,
  createdAt: CREATED_AT,
  updatedAt: UPDATED_AT,
  dictTypeId: DICT_TYPE_ID,
  value: 'active',
  label: '启用',
  description: '内部备注，不应进入公开读模型',
  status: 'active' as const,
  sortOrder: 10,
  isDefault: true,
  extra: { tone: 'success' },
  createdBy: ACTOR_ID,
  updatedBy: ACTOR_ID,
  deletedAt: null,
}

const HIDDEN_DICT_ITEM_FIELDS = [
  'id',
  'createdAt',
  'updatedAt',
  'dictTypeId',
  'dictCode',
  'description',
  'status',
  'createdBy',
  'updatedBy',
  'deletedAt',
] as const

describe('dicts logic 公开投影', () => {
  it('公开字典只暴露编码、名称与匿名消费所需字典项字段', () => {
    const projected = toPublicDict({
      dict: { code: 'ORDER_STATUS', name: '订单状态' },
      items: [dictItemRow],
    })

    expect(projected).toEqual({
      code: 'ORDER_STATUS',
      name: '订单状态',
      items: [
        {
          value: 'active',
          label: '启用',
          sortOrder: 10,
          isDefault: true,
          extra: { tone: 'success' },
        },
      ],
    })
    expect(PublicDictItemSchema.safeParse(projected.items[0]).success).toBe(true)
  })

  it('公开投影不泄漏任何内部字段，与隐藏字段清单零交集', () => {
    const [publicItem] = toPublicDict({
      dict: { code: 'ORDER_STATUS', name: '订单状态' },
      items: [dictItemRow],
    }).items

    expect(publicItem).toBeDefined()
    expect(Object.keys(publicItem!).sort()).toEqual([
      'extra',
      'isDefault',
      'label',
      'sortOrder',
      'value',
    ])
    for (const hidden of HIDDEN_DICT_ITEM_FIELDS) {
      expect(publicItem).not.toHaveProperty(hidden)
    }
  })

  it('管理端字典项投影补齐 dictCode 并把时间列转 ISO 字符串，同时隐藏内部审计列', () => {
    const item = toDictItem(dictItemRow, 'ORDER_STATUS')

    expect(item.dictCode).toBe('ORDER_STATUS')
    expect(item.id).toBe(ITEM_ID)
    expect(item.createdAt).toBe('2026-11-25T14:30:00Z')
    expect(item.updatedAt).toBe('2026-11-26T09:00:00Z')
    for (const hidden of ['createdBy', 'updatedBy', 'deletedAt'] as const) {
      expect(item).not.toHaveProperty(hidden)
    }
  })
})
