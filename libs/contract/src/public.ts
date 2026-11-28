import { dictsContracts } from './domains/system/dicts/index.ts'
import { paramsContracts } from './domains/system/params/index.ts'

export const publicContract = {
  dicts: dictsContracts.public,
  params: paramsContracts.public,
}

export type PublicContract = typeof publicContract
