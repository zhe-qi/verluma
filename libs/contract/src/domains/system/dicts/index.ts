import { adminDictsContract } from './admin.ts'
import { clientDictsContract } from './client.ts'
import { publicDictsContract } from './public.ts'

// dicts 域的三端契约（按端取用；未实现的端不会出现在此对象中）
export const dictsContracts = {
  admin: adminDictsContract,
  client: clientDictsContract,
  public: publicDictsContract,
}
