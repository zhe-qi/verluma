import { Effect } from 'effect'
import { z } from 'zod'

import { checkQuota } from '#features/external/service'
import { newProposalsEnabled } from '#features/proposals/ports'
import { propose } from '#features/proposals/service'
import type { ExternalPublisher } from '#http/plugins/external.plugin'
import { ProposalCardSchema, ProposedNoticeSchema, UuidSchema } from '@verluma/contract'

import { draftInput, draftScopes, makeLink, permissions } from './service.ts'

function register({ publish, access, config }: ExternalPublisher) {
  publish(
    {
      resource: 'notice',
      required: permissions,
      scopes: draftScopes,
      output: z.strictObject({ link: z.url() }),
    },
    'prepareNoticeDraft',
    '按员工要求生成五分钟有效的公告草稿编辑链接，仅预填已有草稿的标题或正文，需本人核对保存，不发布。',
    draftInput,
    Effect.fnUntraced(function* (draft) {
      return { link: yield* makeLink(config, access, draft) }
    }),
  )
  if (newProposalsEnabled()) {
    publish(
      {
        resource: 'notice',
        required: permissions,
        scopes: ['notice:read', 'notice:propose'],
        output: z.strictObject({
          id: UuidSchema,
          state: ProposalCardSchema.shape.state,
          link: z.url(),
        }),
      },
      'proposeNoticeUpdate',
      '按员工明确要求提议修改已有公告草稿的标题或正文。重试必须复用原请求键。仅本人可在管理台确认保存，不会发布或跳过审批。',
      ProposedNoticeSchema.omit({ kind: true }).extend({ key: UuidSchema }),
      Effect.fnUntraced(function* ({ key, ...change }) {
        yield* checkQuota(access.actor.id, access.grant.clientId, 'draft')
        const result = yield* propose(
          { kind: 'notice', ...change },
          {
            source: 'external',
            key,
            client: access.grant.clientId,
            callId: access.callId,
            delegation: access.grant,
          },
        )
        return {
          id: result.id,
          state: result.state,
          link: config.admin + '/system/notices#proposal=' + result.id,
        }
      }),
    )
  }
}

export const registerExternal = { permissions, register }
