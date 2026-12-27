import { implement, type ContractedRouter } from '@orpc/server'

import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract, clientContract } from '@verluma/contract'

import {
  changePassword,
  getAuthMe,
  listOwnSessions,
  presignAvatarUpload,
  revokeOwnOtherSessions,
  revokeOwnSession,
  updateProfile,
  verifyStepUp,
} from './service.ts'

const admAuth = implement(adminContract.auth)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)
const cliAuth = implement(clientContract.auth)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const adminRouter = {
  verifyStepUp: admAuth.verifyStepUp.handler(
    handlerGen(function* ({ input }) {
      return yield* verifyStepUp(input)
    }),
  ),
  me: admAuth.me.handler(
    handlerGen(function* () {
      return yield* getAuthMe()
    }),
  ),
  presignAvatarUpload: admAuth.presignAvatarUpload.handler(
    handlerGen(function* ({ input }) {
      return yield* presignAvatarUpload(input)
    }),
  ),
  updateProfile: admAuth.updateProfile.handler(
    handlerGen(function* ({ input }) {
      return yield* updateProfile(input)
    }),
  ),
  changePassword: admAuth.changePassword.handler(
    handlerGen(function* ({ input }) {
      return yield* changePassword(input)
    }),
  ),
  listSessions: admAuth.listSessions.handler(
    handlerGen(function* () {
      return yield* listOwnSessions()
    }),
  ),
  revokeSession: admAuth.revokeSession.handler(
    handlerGen(function* ({ input }) {
      return yield* revokeOwnSession(input.id)
    }),
  ),
  revokeOtherSessions: admAuth.revokeOtherSessions.handler(
    handlerGen(function* () {
      return yield* revokeOwnOtherSessions()
    }),
  ),
} satisfies ContractedRouter<typeof adminContract.auth, AppRouterContext>

export const clientRouter = {
  me: cliAuth.me.handler(
    handlerGen(function* () {
      return yield* getAuthMe()
    }),
  ),
} satisfies ContractedRouter<typeof clientContract.auth, AppRouterContext>
