import { handlerGen } from '@orpc/effect'
import { implement } from '@orpc/server'

import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import {
  createDepartment,
  listDepartmentLevel,
  listDepartments,
  removeDepartment,
  updateDepartment,
} from './service.ts'

const admDepartments = implement(adminContract.departments)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const departmentsAdminRouter = admDepartments.router({
  list: admDepartments.list.handler(
    handlerGen(function* ({ input }) {
      return yield* listDepartments(input)
    }),
  ),
  listLevel: admDepartments.listLevel.handler(
    handlerGen(function* ({ input }) {
      return yield* listDepartmentLevel(input)
    }),
  ),
  create: admDepartments.create.handler(
    handlerGen(function* ({ input }) {
      return yield* createDepartment(input)
    }),
  ),
  update: admDepartments.update.handler(
    handlerGen(function* ({ input }) {
      return yield* updateDepartment(input)
    }),
  ),
  remove: admDepartments.remove.handler(
    handlerGen(function* ({ input }) {
      return yield* removeDepartment(input.id)
    }),
  ),
})
