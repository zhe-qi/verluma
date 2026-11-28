import { adminDepartmentsContract } from './admin.ts'

// departments 域的三端契约（按端取用；未实现的端不会出现在此对象中）
export const departmentsContracts = {
  admin: adminDepartmentsContract,
}
