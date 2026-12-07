import { z } from 'zod'

import { defineReadTool, type AiCapabilityContribution } from '#shared/ai-capability-types'
import { ListRolesInputSchema, RecordStatusSchema, UuidSchema } from '@verluma/contract'

import { getRoleById, listRoles } from './service.ts'

const pagination = {
  page: z.int().min(1).default(1).describe('页码，默认 1'),
  pageSize: z.int().min(1).max(50).default(20).describe('分页条数，默认 20，最多 50'),
}
const keyword = z.string().trim().max(100).optional().describe('搜索关键词')
const status = RecordStatusSchema.optional().describe('启用或停用状态')
const id = UuidSchema.describe('记录 ID')
const optionalId = id.optional()

export function createAiCapabilities(): AiCapabilityContribution {
  return {
    pages: [{ pathname: '/system/roles', title: '角色权限', permission: 'role:read' }],
    readTools: [
      defineReadTool({
        name: 'queryRoles',
        description: '查询角色及数据范围，传 ID 时查询详情',
        shape: {
          ...pagination,
          id: optionalId,
          keyword,
          status,
        },
        required: 'role:read',
        modelFields: ['id', 'code', 'name', 'dataScope', 'status', 'permissions'],
        execute: ({ id, ...input }) =>
          id ? getRoleById(id) : listRoles(ListRolesInputSchema.parse(input)),
      }),
    ],
  }
}
