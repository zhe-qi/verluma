import { Effect } from 'effect'
import { z } from 'zod'

import {
  defineWriteTool,
  type AiCapabilityContribution,
  type AiPageForm,
} from '#shared/ai-capability-types'
import {
  type AiCreateFieldProjection,
  projectAiCreateCard,
  Unmasked,
} from '#shared/ai-field-projection'
import { createPreview, type ProposalFormatSpec } from '#shared/ai-write-proposal'
import { appError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import { CreateNoticeBaseSchema, CreateNoticeInputSchema, UuidSchema } from '@verluma/contract'

import { matchesNewDraftRepo } from './ai.repo.ts'
import { createNotice } from './service.ts'

/** 创建卡的标签及摘要格式。 */
const proposalSpec = {
  fieldLabels: {
    title: '标题',
    content: '内容摘要',
    noticeType: '公告类型',
    targetScope: '发布范围',
    targetRoleIds: '目标角色',
    targetDepartmentIds: '目标部门',
    isPinned: '置顶',
  },
  displayNameFields: ['title'],
  fieldMaxLengths: { content: 160 },
} satisfies ProposalFormatSpec

const actionLabel = '创建系统公告草稿'
const noticeShape = CreateNoticeBaseSchema.shape
const noticeDraft = z.strictObject({ title: noticeShape.title, content: noticeShape.content })

export const noticeForm = {
  permission: 'notice:write',
  description: '仅在公告新增表单预填标题和正文，不保存、不发布，交给用户检查。',
  schema: noticeDraft,
  prepare(input: unknown) {
    const parsed = noticeDraft.safeParse(input)
    return parsed.success ? Effect.succeed(parsed.data) : Effect.fail(appError('VALIDATION_ERROR'))
  },
  verify: Effect.fnUntraced(function* ({
    id,
    updatedAt,
    values,
    startedAt,
  }: Parameters<AiPageForm['verify']>[0]) {
    const submitted = noticeDraft.safeParse(values)
    if (!submitted.success || Temporal.Instant.compare(updatedAt, startedAt) < 0) {
      return false
    }
    const actor = yield* CurrentActor
    return yield* matchesNewDraftRepo(
      actor.id,
      id,
      Temporal.Instant.from(updatedAt),
      submitted.data,
    )
  }),
} satisfies AiPageForm

const cardArgs = z
  .object({
    title: noticeShape.title,
    content: noticeShape.content,
    noticeType: noticeShape.noticeType.unwrap(),
    targetScope: noticeShape.targetScope.unwrap(),
    targetRoleIds: noticeShape.targetRoleIds.unwrap(),
    targetDepartmentIds: noticeShape.targetDepartmentIds.unwrap(),
    isPinned: noticeShape.isPinned.unwrap(),
  })
  .partial()

const createFieldProjection = {
  version: 'notice-draft-v1',
  cardArgs,
  // 后续模型仅需识别这次操作。正文和受众 ID 随审批卡供人工核对。
  modelArgs: cardArgs.pick({ title: true, noticeType: true, targetScope: true, isPinned: true }),
  result: z.object({ resourceId: UuidSchema.optional() }),
  preview(args, fields) {
    const preview = createPreview(actionLabel, 'notice', null, args, fields, proposalSpec)
    if (fields.has('displayName')) {
      preview.target.displayName = actionLabel
    }
    return preview
  },
} satisfies AiCreateFieldProjection

/**
 * notices 切片对 AI 助手的贡献：页面可达性 + 创建公告草稿写工具。
 * Schema 复用契约基础 Schema 并锁定 `publishNow`，AI 只能产出草稿，发布仍需人工在管理台显式操作。
 */
export function createAiCapabilities(): AiCapabilityContribution {
  return {
    pages: [
      {
        pathname: '/system/notices',
        title: '通知公告',
        permission: 'notice:read',
        form: noticeForm,
        selectionPermission: 'notice:read',
        search: ['keyword'],
        observedFilters: ['noticeType', 'status'],
      },
    ],
    writeTools: [
      defineWriteTool({
        name: 'createNoticeDraft',
        description: actionLabel,
        permission: 'notice:write',
        readPermission: 'notice:read',
        schema: z
          .strictObject({
            ...CreateNoticeBaseSchema.omit({ publishNow: true }).shape,
            publishNow: z.literal(false).default(false),
          })
          .refine((input) => CreateNoticeInputSchema.safeParse(input).success),
        proposalSpec,
        createFieldProjection,
        buildProposal: (_input, rawArgs, options) =>
          Effect.succeed(
            projectAiCreateCard(createFieldProjection, Unmasked.from(rawArgs), options.redactFields)
              ?.proposal ?? createFieldProjection.preview({}, options.redactFields),
          ),
        execute: (input) => createNotice(input),
      }),
    ],
  }
}
