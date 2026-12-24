import { expectTypeOf, it } from 'vitest'

import type { AssertValidAuditResource, AuditResource } from './audit-event.ts'

it('全部声明的资源都对应实际表或已声明的逻辑资源', () => {
  expectTypeOf<AssertValidAuditResource<AuditResource>>().toEqualTypeOf<AuditResource>()
  // @ts-expect-error 字典项表名拼错时，即使没有业务调用也必须报错。
  expectTypeOf<AssertValidAuditResource<'dict_itme'>>().not.toExtend<AuditResource>()
})
