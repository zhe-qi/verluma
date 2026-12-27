import { implement, type ContractedRouter } from '@orpc/server'

import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import {
  diagnoseAccess,
  assignUserRoles,
  batchRemoveUsers,
  batchUpdateUserStatus,
  createUser,
  getUserById,
  listUsers,
  listUserSessions,
  removeUser,
  resetUserPassword,
  revokeAllUserSessions,
  revokeUserSession,
  updateUser,
} from './service.ts'

const admUsers = implement(adminContract.users)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const adminRouter = {
  diagnoseAccess: admUsers.diagnoseAccess.handler(
    handlerGen(function* ({ input }) {
      return yield* diagnoseAccess(input)
    }),
  ),
  list: admUsers.list.handler(
    handlerGen(function* ({ input }) {
      return yield* listUsers(input)
    }),
  ),
  getById: admUsers.getById.handler(
    handlerGen(function* ({ input }) {
      return yield* getUserById(input.id)
    }),
  ),
  create: admUsers.create.handler(
    handlerGen(function* ({ input }) {
      return yield* createUser(input)
    }),
  ),
  update: admUsers.update.handler(
    handlerGen(function* ({ input }) {
      return yield* updateUser(input)
    }),
  ),
  assignRoles: admUsers.assignRoles.handler(
    handlerGen(function* ({ input }) {
      return yield* assignUserRoles(input)
    }),
  ),
  remove: admUsers.remove.handler(
    handlerGen(function* ({ input }) {
      return yield* removeUser(input.id)
    }),
  ),
  resetPassword: admUsers.resetPassword.handler(
    handlerGen(function* ({ input }) {
      return yield* resetUserPassword(input)
    }),
  ),
  batchStatus: admUsers.batchStatus.handler(
    handlerGen(function* ({ input }) {
      return yield* batchUpdateUserStatus(input)
    }),
  ),
  batchRemove: admUsers.batchRemove.handler(
    handlerGen(function* ({ input }) {
      return yield* batchRemoveUsers(input)
    }),
  ),
  listSessions: admUsers.listSessions.handler(
    handlerGen(function* ({ input }) {
      return yield* listUserSessions(input.id)
    }),
  ),
  revokeSession: admUsers.revokeSession.handler(
    handlerGen(function* ({ input }) {
      return yield* revokeUserSession(input)
    }),
  ),
  revokeAllSessions: admUsers.revokeAllSessions.handler(
    handlerGen(function* ({ input }) {
      return yield* revokeAllUserSessions(input.id)
    }),
  ),
} satisfies ContractedRouter<typeof adminContract.users, AppRouterContext>
