import { type ContractRouterClient } from '@orpc/contract'
import { expectTypeOf, it } from 'vitest'

import { type adminContract, type InvalidateAuthzCacheOutput } from './domains.gen.ts'

it('运维契约保留清理授权缓存的输入和回执类型', () => {
  type Client = ContractRouterClient<typeof adminContract>
  expectTypeOf<Client['ops']['invalidateAuthzCache']>()
    .parameter(0)
    .toEqualTypeOf<void | undefined>()
  expectTypeOf<
    Client['ops']['invalidateAuthzCache']
  >().returns.resolves.toEqualTypeOf<InvalidateAuthzCacheOutput>()
})
