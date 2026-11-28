import { handlerGen } from '@orpc/effect'
import { implement } from '@orpc/server'

import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract, clientContract } from '@verluma/contract'

import {
  changePassword,
  getAuthMe,
  presignAvatarUpload,
  updateAvatar,
  updateProfile,
} from './service.ts'

const admAuth = implement(adminContract.auth)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)
const cliAuth = implement(clientContract.auth)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const authAdminRouter = admAuth.router({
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
  updateAvatar: admAuth.updateAvatar.handler(
    handlerGen(function* ({ input }) {
      return yield* updateAvatar(input)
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
})

export const authClientRouter = cliAuth.router({
  me: cliAuth.me.handler(
    handlerGen(function* () {
      return yield* getAuthMe()
    }),
  ),
})
