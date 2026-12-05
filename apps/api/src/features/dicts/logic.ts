import { createRowMapper } from '#shared/row-types'
import {
  DictItemSchema,
  DictTypeSchema,
  PublicDictItemSchema,
  type DictItem,
  type DictWithItems,
  type MoveDictItemInput,
  type PublicDictItem,
} from '@verluma/contract'

/** 纯函数核心：字典类型行 → 契约 DTO */
export const toDictType = createRowMapper(DictTypeSchema, ['createdAt', 'updatedAt'])

/** 字典项本体字段白名单投影：`dictCode` 由壳层从父字典带入，故从 Schema 中 `Omit` 掉。 */
const mapDictItemBase = createRowMapper(DictItemSchema.omit({ dictCode: true }), [
  'createdAt',
  'updatedAt',
])

/** 纯函数核心：字典项行 + 所属字典编码 → 契约 DTO（`dictCode` 由壳层从父字典带入） */
export function toDictItem(
  row: Parameters<typeof mapDictItemBase>[0],
  dictCode: DictItem['dictCode'],
): DictItem {
  return { ...mapDictItemBase(row), dictCode }
}

/** 审计仅记录字典项的固定字段，扩展 JSON 由业务端自行解释。 */
export const toDictItemAuditSnapshot = createRowMapper(
  DictItemSchema.pick({
    id: true,
    createdAt: true,
    updatedAt: true,
    dictTypeId: true,
    dictCode: true,
    value: true,
    label: true,
    description: true,
    status: true,
    sortOrder: true,
    isDefault: true,
  }),
)

/** 公开字典项白名单投影：只保留匿名消费所需字段，其余内部列不泄漏。 */
const toPublicDictItem = createRowMapper(PublicDictItemSchema)

/** 公开字典读模型：只暴露匿名消费所需字段。 */
export function toPublicDict(source: {
  readonly dict: Pick<DictWithItems, 'code' | 'name'>
  readonly items: readonly PublicDictItem[]
}): DictWithItems {
  return {
    code: source.dict.code,
    name: source.dict.name,
    items: source.items.map(toPublicDictItem),
  }
}

export function planDictItemMove(
  items: readonly Pick<DictItem, 'id' | 'sortOrder'>[],
  { id, targetId, placement }: MoveDictItemInput,
) {
  const fromIndex = items.findIndex((item) => item.id === id)
  const source = items[fromIndex]
  const targetIndex = items.findIndex((item) => item.id === targetId)
  if (!source || targetIndex === -1) {
    return null
  }

  const targetIndexAfterRemoval = fromIndex < targetIndex ? targetIndex - 1 : targetIndex
  const toIndex = placement === 'after' ? targetIndexAfterRemoval + 1 : targetIndexAfterRemoval
  const orderedIds = items.map((item) => item.id)
  orderedIds.splice(fromIndex, 1)
  orderedIds.splice(toIndex, 0, source.id)
  return { fromIndex, toIndex, oldSortOrder: source.sortOrder, orderedIds }
}
