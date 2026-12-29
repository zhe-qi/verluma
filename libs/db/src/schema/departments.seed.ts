import { eq, type AnyRelations } from 'drizzle-orm'

import type { SeedDb } from '../seed-types.ts'
import type { SEED_IDS } from '../seed.ts'
import { departmentLeaders, departments, userDepartments } from './departments.ts'

export async function seedDepartments<TRelations extends AnyRelations>(
  tx: SeedDb<TRelations>,
  ids: typeof SEED_IDS,
): Promise<void> {
  // 部门树（单租户 + 部门数据权限基础）
  await tx
    .insert(departments)
    .values([
      {
        id: ids.deptHq,
        parentId: null,
        code: 'HQ',
        name: '总公司',
        ancestors: '/',
        sortOrder: 0,
        status: 'active',
      },
      {
        id: ids.deptRd,
        parentId: ids.deptHq,
        code: 'RD',
        name: '研发中心',
        ancestors: `/${ids.deptHq}`,
        sortOrder: 1,
        status: 'active',
      },
      {
        id: ids.deptRdBackend,
        parentId: ids.deptRd,
        code: 'RD_BACKEND',
        name: '后端研发组',
        ancestors: `/${ids.deptHq}/${ids.deptRd}`,
        sortOrder: 1,
        status: 'active',
      },
      {
        id: ids.deptRdFrontend,
        parentId: ids.deptRd,
        code: 'RD_FRONTEND',
        name: '前端研发组',
        ancestors: `/${ids.deptHq}/${ids.deptRd}`,
        sortOrder: 2,
        status: 'active',
      },
      {
        id: ids.deptRdQa,
        parentId: ids.deptRd,
        code: 'RD_QA',
        name: '质量保障组',
        ancestors: `/${ids.deptHq}/${ids.deptRd}`,
        sortOrder: 3,
        status: 'active',
      },
      {
        id: ids.deptOps,
        parentId: ids.deptHq,
        code: 'OPS',
        name: '运营中心',
        ancestors: `/${ids.deptHq}`,
        sortOrder: 2,
        status: 'active',
      },
      {
        id: ids.deptOpsMarketing,
        parentId: ids.deptOps,
        code: 'OPS_MARKETING',
        name: '市场推广部',
        ancestors: `/${ids.deptHq}/${ids.deptOps}`,
        sortOrder: 1,
        status: 'active',
      },
      {
        id: ids.deptOpsService,
        parentId: ids.deptOps,
        code: 'OPS_SERVICE',
        name: '客户服务部',
        ancestors: `/${ids.deptHq}/${ids.deptOps}`,
        sortOrder: 2,
        status: 'active',
      },
      {
        id: ids.deptFinance,
        parentId: ids.deptHq,
        code: 'FIN',
        name: '财务部',
        ancestors: `/${ids.deptHq}`,
        sortOrder: 3,
        status: 'active',
      },
      {
        id: ids.deptHr,
        parentId: ids.deptHq,
        code: 'HR',
        name: '人力资源部',
        ancestors: `/${ids.deptHq}`,
        sortOrder: 4,
        status: 'active',
      },
      {
        id: ids.deptLegal,
        parentId: ids.deptHq,
        code: 'LEGAL',
        name: '法务合规部',
        ancestors: `/${ids.deptHq}`,
        sortOrder: 5,
        status: 'active',
      },
    ])
    .onConflictDoNothing()
}

export async function seedMemberships<R extends AnyRelations>(
  tx: SeedDb<R>,
  rows: { userId: string; departmentId: string }[],
) {
  if (rows.length) {
    await tx.insert(userDepartments).values(rows).onConflictDoNothing()
  }
}

export async function seedDepartmentLeader<R extends AnyRelations>(
  tx: SeedDb<R>,
  id: string,
  userId: string,
) {
  const existing = await tx
    .select({ id: departmentLeaders.userId })
    .from(departmentLeaders)
    .where(eq(departmentLeaders.departmentId, id))
    .limit(1)
  if (!existing.length) {
    await tx.insert(departmentLeaders).values({ departmentId: id, userId }).onConflictDoNothing()
  }
}

export const departmentAuditExample = {
  resourceType: 'department',
  action: 'department:update',
  before: { sortOrder: 2 },
  after: { sortOrder: 1 },
} as const
