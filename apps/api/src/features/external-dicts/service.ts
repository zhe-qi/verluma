import { Clock, Effect } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { exactDictQuery } from '#features/dicts/queries'
import { getDictTypeById } from '#features/dicts/service'
import {
  readHandoff,
  saveHandoff,
  checkQuota,
  denied,
  recordAccess,
  type ExternalAccess,
} from '#features/external/service'
import type { ExternalConfig } from '#infra/external-config'
import {
  DictCodeInputSchema,
  DictDraftSchema,
  UuidSchema,
  type DictHandoffSchema,
} from '@verluma/contract'

const pagePath = '/system/dicts'
const targetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('page') }),
  z.strictObject({
    kind: z.literal('detail'),
    id: UuidSchema,
    code: DictCodeInputSchema.shape.code,
  }),
  z.strictObject({ kind: z.literal('draft'), draft: DictDraftSchema }),
])
function canHandoff(
  { allowed, grant }: ExternalAccess,
  kind: z.infer<typeof targetSchema>['kind'],
) {
  return (
    allowed.has(exactDictQuery.required) &&
    grant.scopes.includes(exactDictQuery.required) &&
    (kind !== 'draft' || (allowed.has('dict:write') && grant.scopes.includes('dict:draft')))
  )
}
export const makeLink = Effect.fn('external.link')(function* (
  config: ExternalConfig,
  access: ExternalAccess,
  target: z.infer<typeof targetSchema>,
) {
  const { actor, grant } = access
  if (!canHandoff(access, target.kind)) {
    return yield* denied()
  }
  if (target.kind === 'draft') {
    yield* checkQuota(actor.id, grant.clientId, 'draft')
  }
  return yield* saveHandoff(config, access, pagePath, targetSchema.parse(target))
})

export const openHandoff = Effect.fn('external.open')(function* (ref: string) {
  const ticket = yield* readHandoff(ref, pagePath, [exactDictQuery.required, 'dict:write'])
  const { access, missing } = ticket
  const target = targetSchema.safeParse(ticket.target).data
  if (!target || !canHandoff(access, target.kind)) {
    return yield* missing
  }
  const result: z.infer<typeof DictHandoffSchema> = yield* match(target)
    .with({ kind: 'page' }, (page) => Effect.succeed(page))
    .with({ kind: 'detail' }, ({ id, code }) =>
      Effect.gen(function* () {
        const dict = yield* getDictTypeById(id)
        if (dict.code !== code) {
          return yield* missing
        }
        return { kind: 'detail', dict } as const
      }),
    )
    .with({ kind: 'draft' }, (draft) =>
      Effect.map(exactDictQuery.execute(draft.draft), (existing) =>
        existing ? ({ kind: 'occupied' } as const) : draft,
      ),
    )
    .exhaustive()
  if (ticket.expires <= (yield* Clock.currentTimeMillis)) {
    return yield* missing
  }
  yield* recordAccess(access, 'dict_type', 'open', result.kind)
  return result
})
