import { z } from 'zod'

// 表头、筛选值和结果都保留原串，不能因裁剪空格或规范化字符而合并两个不同的标识。
const cell = z
  .string()
  .min(1)
  .refine((s) => !!s.trim() && s.isWellFormed() && !s.includes('\0'), '表格内容为空或包含无效字符')
const column = cell.max(128)
const count = z.int().min(0).max(65_536)
const location = z.strictObject({
  evidenceId: z.string().regex(/^E[1-9]\d*$/),
  sheet: cell.max(200),
  row: z.int().min(2).max(65_536),
  column: z.int().min(1).max(16_384),
})

export const ContextSelectionSchema = z.strictObject({
  column,
  filter: z.strictObject({ column, equals: cell.max(512) }).optional(),
  duplicates: z.enum(['rows', 'distinct']).meta({
    description: '逐行保留或按原始列值精确去重。两种方式都保留每个命中行的位置',
  }),
})

export const ContextEnumerationSchema = ContextSelectionSchema.extend({
  denominator: count.meta({ description: '全部已核验明细行数，不含表头和重复引用的同一原始行' }),
  matched: count.meta({ description: '筛选命中行数，保留重复值' }),
  items: z
    .array(
      z.strictObject({
        value: cell.max(1_048_576),
        locations: z.array(location).min(1).max(65_536),
      }),
    )
    .max(65_536),
}).refine(({ denominator, matched, filter, duplicates, items }) => {
  if (matched > denominator || (!filter && matched !== denominator)) {
    return false
  }
  const values = new Set<string>()
  const rows = new Set<string>()
  for (const { value, locations } of items) {
    if (duplicates === 'rows' ? locations.length !== 1 : values.has(value)) {
      return false
    }
    values.add(value)
    for (const { evidenceId, sheet, row } of locations) {
      const key = JSON.stringify([evidenceId, sheet, row])
      if (rows.has(key) || rows.size >= matched) {
        return false
      }
      rows.add(key)
    }
  }
  return rows.size === matched
}, '枚举结果与筛选、重复处理、行数或引用位置不一致')
