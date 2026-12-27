import { resolveContractedProcedure, walkProcedureContractsAsync } from '@orpc/server'
import { assert, it } from 'vitest'

import { createAppRouters } from '#router'
import { requireAuthMiddleware } from '#shared/router-context'
import { CONTRACT_SCOPE_ENTRIES } from '@verluma/contract'

const routers = createAppRouters()

it.each(CONTRACT_SCOPE_ENTRIES)(
  '$scope 受保护接口只挂载一次认证中间件，公开接口不挂载',
  async ({ scope, auth, router }) => {
    const expected = auth === 'authenticated' ? 1 : 0
    await walkProcedureContractsAsync(router, async (contract, path) => {
      const procedure = await resolveContractedProcedure(routers[scope], contract, path)
      const authMiddlewares = procedure['~orpc'].orderedMiddlewares.filter(
        ({ middleware }) => middleware === requireAuthMiddleware,
      )
      assert.lengthOf(authMiddlewares, expected, [scope, ...path].join('.'))
    })
  },
)
