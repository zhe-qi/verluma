import { implement, type ContractedRouter } from '@orpc/server'

import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import {
  approveRecovery,
  connectApplication,
  enterpriseStatus,
  inspectEnterprise,
  enterpriseHistory,
  rotateApplication,
  runSync,
} from './service.ts'

const admin = implement(adminContract.enterpriseIdentity)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const adminRouter = {
  status: admin.status.handler(
    handlerGen(function* () {
      return yield* enterpriseStatus()
    }),
  ),
  approveRecovery: admin.approveRecovery.handler(
    handlerGen(function* ({ input }) {
      return yield* approveRecovery(input)
    }),
  ),
  connect: admin.connect.handler(
    handlerGen(function* ({ input }) {
      return yield* connectApplication(input)
    }),
  ),
  rotate: admin.rotate.handler(
    handlerGen(function* ({ input }) {
      return yield* rotateApplication(input.id)
    }),
  ),
  inspect: admin.inspect.handler(
    handlerGen(function* ({ input }) {
      return yield* inspectEnterprise(input.id, input.roots, input.roleIds)
    }),
  ),
  history: admin.history.handler(
    handlerGen(function* ({ input }) {
      return yield* enterpriseHistory(input.id, input.before)
    }),
  ),
  resume: admin.resume.handler(
    handlerGen(function* ({ input }) {
      return yield* runSync(input.id, { mode: 'resume', version: input.version })
    }),
  ),
  preview: admin.preview.handler(
    handlerGen(function* ({ input }) {
      return yield* runSync(input.id, { mode: 'preview', mapping: input.mapping })
    }),
  ),
  confirm: admin.confirm.handler(
    handlerGen(function* ({ input }) {
      return yield* runSync(input.id, {
        mode: 'apply',
        mapping: input.mapping,
        proof: input.proof,
      })
    }),
  ),
  reconcile: admin.reconcile.handler(
    handlerGen(function* ({ input }) {
      return yield* runSync(input.id, {
        mode: 'reconcile',
        trigger: 'manual',
        subjectId: input.subjectId,
        externalDepartmentId: input.externalDepartmentId,
      })
    }),
  ),
} satisfies ContractedRouter<typeof adminContract.enterpriseIdentity, AppRouterContext>
