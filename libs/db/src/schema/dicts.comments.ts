import { DictItemSchema, DictTypeSchema } from '@verluma/contract'
import { describeTable, extractSchemaComments } from '@verluma/db-comments'

import { baseColumnComments, softDeleteColumnComments } from '../columns.ts'
import { dictItems, dictTypes } from './dicts.ts'

export const dictsComments = [
  describeTable(dictTypes, {
    table: '系统字典类型表',
    columns: {
      ...baseColumnComments,
      ...softDeleteColumnComments,
      ...extractSchemaComments(DictTypeSchema),
    },
  }),

  describeTable(dictItems, {
    table: '系统字典项明细表',
    columns: {
      ...baseColumnComments,
      ...softDeleteColumnComments,
      ...extractSchemaComments(DictItemSchema, { omit: ['dictCode'] }),
    },
  }),
] as const
