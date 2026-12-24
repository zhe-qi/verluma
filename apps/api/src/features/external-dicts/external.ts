import { Effect } from 'effect'
import { z } from 'zod'

import { exactDictQuery } from '#features/dicts/queries'
import { listDictTypes } from '#features/dicts/service'
import { checkQuota } from '#features/external/service'
import { newProposalsEnabled } from '#features/proposals/ports'
import { propose } from '#features/proposals/service'
import type { ExternalPublisher } from '#http/plugins/external.plugin'
import {
  ProposalCardSchema,
  ProposedItemSchema,
  UuidSchema,
  DictDraftSchema,
  DictTypeSchema,
  ListDictTypesInputSchema,
} from '@verluma/contract'

import { makeLink } from './service.ts'

const fields = DictTypeSchema.pick({ id: true, name: true, code: true, status: true })
const read = [exactDictQuery.required] as const
const write = [...read, 'dict:write'] as const
const query = { resource: 'dict_type', required: read, scopes: read } as const
const draftOutcome = z.object({ kind: z.enum(['generated', 'occupied']) })

function register({ publish, access, config }: ExternalPublisher) {
  const link = makeLink.bind(null, config, access)
  publish(
    {
      ...query,
      output: z.strictObject({
        record: fields.nullable(),
        page: z.url(),
        detail: z.url().optional(),
      }),
    },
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
    {
      ...query,
      output: z.strictObject({ items: z.array(fields), total: z.int().min(0), page: z.url() }),
    },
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
  if (newProposalsEnabled()) {
    publish(
      {
        resource: 'dict_item',
        required: write,
        scopes: [...read, 'dict:propose'],
        output: z.strictObject({ state: ProposalCardSchema.shape.state, link: z.url() }),
      },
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
  publish(
    {
      resource: 'dict_type',
      required: write,
      scopes: [...read, 'dict:draft'],
      output: draftOutcome.extend({ detail: z.url().optional(), link: z.url().optional() }),
      outcome: (result) => draftOutcome.parse(result).kind,
    },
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

export const registerExternal = { permissions: write, register }
