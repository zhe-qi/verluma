import { implement, type ContractedRouter } from '@orpc/server'

import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import {
  assignRoleMembers,
  createRole,
  getRoleById,
  listRoleMembers,
  listRoles,
  removeRole,
  removeRoleMembers,
  updateRole,
} from './service.ts'

const admRoles = implement(adminContract.roles)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const adminRouter = {
  list: admRoles.list.handler(
    handlerGen(function* ({ input }) {
      return yield* listRoles(input)
    }),
  ),
  getById: admRoles.getById.handler(
    handlerGen(function* ({ input }) {
      return yield* getRoleById(input.id)
    }),
  ),
  create: admRoles.create.handler(
    handlerGen(function* ({ input }) {
      return yield* createRole(input)
    }),
  ),
  update: admRoles.update.handler(
    handlerGen(function* ({ input }) {
      return yield* updateRole(input)
    }),
  ),
  remove: admRoles.remove.handler(
    handlerGen(function* ({ input }) {
      return yield* removeRole(input.id)
    }),
  ),
  listMembers: admRoles.listMembers.handler(
    handlerGen(function* ({ input }) {
      return yield* listRoleMembers(input)
    }),
  ),
  assignMembers: admRoles.assignMembers.handler(
    handlerGen(function* ({ input }) {
      return yield* assignRoleMembers(input)
    }),
  ),
  removeMembers: admRoles.removeMembers.handler(
    handlerGen(function* ({ input }) {
      return yield* removeRoleMembers(input)
    }),
  ),
} satisfies ContractedRouter<typeof adminContract.roles, AppRouterContext>
