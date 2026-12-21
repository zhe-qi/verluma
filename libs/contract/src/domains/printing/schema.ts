import { z } from 'zod'

import { UuidSchema } from '#core/primitives'

export const DICT_ITEMS_PDF_LIMIT = 500
export const DictItemsPdfInputSchema = z.strictObject({
  dictTypeId: UuidSchema.meta({ description: '字典类型 ID，打印全部未删除的字典项，含停用项' }),
})
