import { z } from 'zod'

import {
  aiKeywordSchema,
  aiOptionalRecordIdSchema,
  aiPaginationShape,
  aiRecordIdSchema,
  aiRecordStatusSchema,
  defineReadTool,
  type AiCapabilityContribution,
} from '#shared/ai-capability-types'
import { defineAiRelation } from '#shared/ai-relation'
import { ListDepartmentLevelInputSchema } from '@verluma/contract'

import { listDepartmentMembers, listDepartmentsWithDisabledMembers } from './ai.service.ts'
import { listDepartments, listDepartmentLevel } from './service.ts'

export function createAiCapabilities(): AiCapabilityContribution {
  return {
    pages: [
      {
        pathname: '/system/departments',
        title: '组织部门',
        permission: 'department:read',
        search: ['keyword'],
      },
    ],
    readTools: [
      ...defineAiRelation({
        from: 'department:read',
        to: 'user:read',
        forward: {
          name: 'queryDepartmentMembers',
          description:
            '按部门 ID 分页查看当前可见的直属成员，可选账号状态。结果不含下级部门或无归属成员。',
          shape: {
            ...aiPaginationShape,
            departmentId: aiRecordIdSchema.describe('直属部门 ID'),
            status: aiRecordStatusSchema,
          },
          offsetFields: ['id', 'username', 'departmentId', 'status'],
          execute: listDepartmentMembers,
        },
        reverse: {
          name: 'queryDepartmentsWithDisabledMembers',
          description:
            '分页列出有可见停用直属成员的部门，每个部门只计一次。仅按直属停用成员是否存在过滤。',
          shape: aiPaginationShape,
          offsetFields: ['id', 'name', 'code', 'status'],
          execute: listDepartmentsWithDisabledMembers,
        },
      }),
      defineReadTool({
        name: 'queryDepartmentLevel',
        description:
          '查询一级（顶级、根）部门，或查询指定父部门的直属子部门。只列一级部门时省略 parentId，查询一次后直接使用结果。hasChildren 已说明是否存在直属子部门，用户明确要求查看下级时才继续查询。',
        shape: {
          parentId: aiOptionalRecordIdSchema.describe('父部门 ID，省略时查询顶级部门'),
          limit: z
            .int()
            .min(1)
            .max(50)
            .default(20)
            .describe('最多返回条数，列出所有一级部门时设为 50'),
        },
        required: 'department:read',
        modelFields: ['id', 'name', 'code', 'status', 'hasChildren'],
        projectCardArgs: (args) => {
          const parsed = ListDepartmentLevelInputSchema.safeParse(args)
          return parsed.success
            ? { level: parsed.data.parentId === undefined ? 'root' : 'children' }
            : null
        },
        execute: (input) => listDepartmentLevel(input),
      }),
      defineReadTool({
        name: 'queryDepartments',
        description: '按名称、编码或状态查询部门',
        shape: {
          keyword: aiKeywordSchema,
          status: aiRecordStatusSchema,
          limit: z.int().min(1).max(50).default(20).describe('最多返回条数'),
        },
        required: 'department:read',
        modelFields: ['id', 'name', 'code', 'parentId', 'status'],
        execute: (input) => listDepartments(input),
      }),
    ],
  }
}
