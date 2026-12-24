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

// 只接受明确要求落库的指令。建议、疑问、预填和否定都不能交给模型自行解释为创建。
function acceptDraftIntent(text: string) {
  const intent = text.trim()
  if (/^\/tool\s+createNoticeDraft(?:\s*\{[\s\S]*\})?$/.test(intent)) {
    return true
  }
  const request = intent
    .replaceAll(/[\r\n]+/g, '，')
    .replaceAll(/\s/g, '')
    .replaceAll(/(?:不要|不用|不必|无需|不|别|勿)(?:立即|直接|现在)?发布/g, '')
  // 字段后仍可能有改口。先排除明确限制，再隔离标题、正文中的状态描述。
  if (
    /[?？吗么别勿]|不要|不用|不必|不能|不许|不需要|先不|不(?:创建|保存|提交|新建|落库)|无需|无须|取消|禁止|暂缓|预览|先看|给我看|预填|只填|先填|仅填|演示|示例|举例|模拟|聊天|对话里|只回答/.test(
      request,
    )
  ) {
    return false
  }
  const instruction = request.replaceAll(
    /(?:标题|正文|内容)(?:是|为|[：:])[^，,。；;！!]*|《[^》]*》|“[^”]*”|「[^」]*」/g,
    '',
  )
  if (/不|暂时/.test(instruction)) {
    return false
  }
  const command = request.replace(
    /^(?:请|麻烦)?(?:帮我|替我|为我)?(?:先?(?:读取|查看|查询)[^。？！,，]{1,32}后[,，]?)?(?:直接|立即)?/,
    '',
  )
  return (
    /^(?:创建|新建|新增|保存|持久化)(?:并(?:保存|持久化))?(?:一[份条个])?(?:系统|通知)?公告(?:的)?(?:[,，]?并?保存为)?草稿(?:[。！!，,：:《「“]|$)/.test(
      command,
    ) ||
    /^(?:把|将)(?:这[份条个])?(?:系统|通知)?公告保存为草稿(?:[。！!，,：:《「“]|$)/.test(command)
  )
}

// 快照可能已按当时的规则删除字段，回放时不得重新补默认值。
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
        acceptIntent: acceptDraftIntent,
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
