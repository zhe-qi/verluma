import { adminAuthContract } from './admin.ts'
import { clientAuthContract } from './client.ts'

// auth 域的三端契约（按端取用；未实现的端不会出现在此对象中）
export const authContracts = {
  admin: adminAuthContract,
  client: clientAuthContract,
}
