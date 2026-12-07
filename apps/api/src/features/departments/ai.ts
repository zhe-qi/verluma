import { z } from 'zod'

import { defineReadTool, type AiCapabilityContribution } from '#shared/ai-capability-types'
import { ListDepartmentLevelInputSchema, RecordStatusSchema, UuidSchema } from '@verluma/contract'

import { listDepartments, listDepartmentLevel } from './service.ts'

const keyword = z.string().trim().max(100).optional().describe('搜索关键词')
const status = RecordStatusSchema.optional().describe('启用或停用状态')
const optionalId = UuidSchema.describe('记录 ID').optional()

export function createAiCapabilities(): AiCapabilityContribution {
  return {
    pages: [{ pathname: '/system/departments', title: '组织部门', permission: 'department:read' }],
    readTools: [
      defineReadTool({
        name: 'queryDepartmentLevel',
        description:
          '查询一级（顶级、根）部门，或查询指定父部门的直属子部门。只列一级部门时省略 parentId，查询一次后直接使用结果。hasChildren 已说明是否存在直属子部门，用户明确要求查看下级时才继续查询。',
        shape: {
          parentId: optionalId.describe('父部门 ID，省略时查询顶级部门'),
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
          keyword,
          status,
          limit: z.int().min(1).max(50).default(20).describe('最多返回条数'),
        },
        required: 'department:read',
        modelFields: ['id', 'name', 'code', 'parentId', 'status'],
        execute: (input) => listDepartments(input),
      }),
    ],
  }
}
