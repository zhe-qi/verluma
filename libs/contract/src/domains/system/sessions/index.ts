import { adminSessionsContract } from './admin.ts'

// sessions 域的三端契约（按端取用；未实现的端不会出现在此对象中）
export const sessionsContracts = {
  admin: adminSessionsContract,
}
