import { Effect } from 'effect'
import { z } from 'zod'

import { defineWriteTool, type AiCapabilityContribution } from '#shared/ai-capability-types'
import { createPreview, type ProposalFormatSpec } from '#shared/ai-write-proposal'
import { CreateNoticeBaseSchema, CreateNoticeInputSchema } from '@verluma/contract'

import { createNotice } from './service.ts'

/** 创建公告草稿创建卡的展示规则：字段中文标签同时充当展示白名单。 */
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
        search: ['keyword'],
      },
    ],
    writeTools: [
      defineWriteTool({
        name: 'createNoticeDraft',
        description: '创建系统公告草稿',
        permission: 'notice:write',
        readPermission: 'notice:read',
        schema: z
          .strictObject({
            ...CreateNoticeBaseSchema.omit({ publishNow: true }).shape,
            publishNow: z.literal(false).default(false),
          })
          .refine((input) => CreateNoticeInputSchema.safeParse(input).success),
        proposalSpec,
        buildProposal: (_input, rawArgs, options) =>
          Effect.succeed(
            createPreview(
              '创建系统公告草稿',
              'notice',
              null,
              rawArgs,
              options.redactFields,
              proposalSpec,
            ),
          ),
        execute: (input) => createNotice(input),
      }),
    ],
  }
}
