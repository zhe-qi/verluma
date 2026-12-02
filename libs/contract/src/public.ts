import { dictsContracts } from './domains/dicts/index.ts'
import { paramsContracts } from './domains/params/index.ts'

export const publicContract = {
  dicts: dictsContracts.public,
  params: paramsContracts.public,
}

export type PublicContract = typeof publicContract
