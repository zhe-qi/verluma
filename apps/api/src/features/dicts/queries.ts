import { DictCodeInputSchema } from '@verluma/contract'

import { findDictTypeByCodeRepo } from './repo.ts'

export const exactDictQuery = {
  name: 'findDictTypeByCode',
  description:
    '核对编码占用只需本工具。按完整编码精确查询，区分大小写，停用也占用，null 表示未占用。预填工具已含查询时直接用预填工具。',
  shape: DictCodeInputSchema.shape,
  required: 'dict:read',
  modelFields: ['id', 'code', 'name', 'status'],
  execute: ({ code }: { code: string }) => findDictTypeByCodeRepo(code),
} as const
