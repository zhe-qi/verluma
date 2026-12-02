import { adminParamsContract } from './admin.ts'
import { clientParamsContract } from './client.ts'
import { publicParamsContract } from './public.ts'

// params 域的三端契约（按端取用；未实现的端不会出现在此对象中）
export const paramsContracts = {
  admin: adminParamsContract,
  client: clientParamsContract,
  public: publicParamsContract,
}
