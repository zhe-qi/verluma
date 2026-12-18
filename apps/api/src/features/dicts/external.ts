import { Effect } from 'effect'
import { z } from 'zod'

import { checkQuota, makeLink } from '#features/external/service'
import { newProposalsEnabled } from '#features/proposals/ports'
import { propose } from '#features/proposals/service'
import type { ExternalPublisher } from '#http/plugins/external.plugin'
import {
  ProposedItemSchema,
  UuidSchema,
  DictDraftSchema,
  DictTypeSchema,
  ListDictTypesInputSchema,
} from '@verluma/contract'

import { exactDictQuery } from './queries.ts'
import { listDictTypes } from './service.ts'

const fields = DictTypeSchema.pick({ id: true, name: true, code: true, status: true })
export function registerExternal({ publish, access, config }: ExternalPublisher) {
  const link = makeLink.bind(null, config, access)
  publish(
    exactDictQuery.name,
    exactDictQuery.description,
    z.strictObject(exactDictQuery.shape),
    Effect.fnUntraced(function* (input) {
      const record = fields.nullable().parse(yield* exactDictQuery.execute(input))
      return {
        record,
        page: yield* link({ kind: 'page' }),
        ...(record
          ? { detail: yield* link({ kind: 'detail', id: record.id, code: record.code }) }
          : {}),
      }
    }),
  )
  publish(
    'queryDictTypes',
    '按关键词搜索字典类型，核对完整编码请用 findDictTypeByCode',
    z.strictObject({
      page: z.int().min(1).max(100).default(1),
      pageSize: z.int().min(1).max(20).default(10),
      keyword: z.string().trim().max(100).optional(),
      status: DictTypeSchema.shape.status.optional(),
    }),
    Effect.fnUntraced(function* (input) {
      const page = yield* listDictTypes(ListDictTypesInputSchema.parse(input))
      return {
        items: page.items.map((row) => fields.parse(row)),
        total: page.pagination.total,
        page: yield* link({ kind: 'page' }),
      }
    }),
  )
  if (access.canPropose && newProposalsEnabled()) {
    publish(
      'proposeDictItem',
      '仅按明确要求提出新增字典项，稳定请求编号重试时必须复用。由本人登录管理台确认，不能在宿主决定。',
      ProposedItemSchema.omit({ kind: true }).extend({ key: UuidSchema }),
      Effect.fnUntraced(function* ({ key, ...input }) {
        yield* checkQuota(access.actor.id, access.grant.clientId, 'draft')
        const result = yield* propose(
          { kind: 'item', ...input },
          {
            source: 'external',
            key,
            client: access.grant.clientId,
            callId: access.callId,
            delegation: access.grant,
          },
        )
        return { state: result.state, link: config.admin + '/system/dicts#proposal=' + result.id }
      }),
    )
  }
  if (access.canDraft) {
    publish(
      'prepareDictDraft',
      '仅用户明确要求时生成五分钟有效的字典草稿链接。未打开、未保存。',
      DictDraftSchema,
      Effect.fnUntraced(function* (draft) {
        const existing = yield* exactDictQuery.execute(draft)
        if (existing) {
          return {
            kind: 'occupied',
            detail: yield* link({ kind: 'detail', id: existing.id, code: existing.code }),
          }
        }
        return { kind: 'generated', link: yield* link({ kind: 'draft', draft }) }
      }),
    )
  }
}
