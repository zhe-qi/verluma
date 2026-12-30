import type { EnterpriseMapping } from '@verluma/contract'

import type { DirectoryMember } from './provisioning.ts'

export type Mapping = EnterpriseMapping
export interface Grant {
  roleId: string
  departmentId: string
  sourceId: string
}
export function grantKey(grant: { roleId: string; departmentId: string | null; sourceId: string }) {
  return JSON.stringify([grant.roleId, grant.departmentId, grant.sourceId])
}

/** 只将已确认的外部 ID 关联到本地 ID。数组顺序和名称均不参与主部门推断。 */
export function mapMember(connectorId: string, member: DirectoryMember, mapping: Mapping) {
  return createMemberMapper(connectorId, mapping)(member)
}

/** 索引仅在当前连接器的本批映射内复用。 */
export function createMemberMapper(connectorId: string, mapping: Mapping) {
  const overrides = new Map(
    mapping.primaryOverrides.map((item) => [item.subjectId, item.externalId]),
  )
  const byDepartment = Map.groupBy(
    mapping.rules.map((rule, index) => ({ rule, index })),
    ({ rule }) => rule.externalId,
  )
  const departments = new Map(mapping.departments.map((d) => [d.externalId, d.departmentId]))
  return (member: DirectoryMember) => {
    const departmentIds = member.departmentIds.flatMap((id) => departments.get(id) ?? []).sort()
    const primary = member.primaryId ?? overrides.get(member.subjectId)
    const primaryId =
      primary && member.departmentIds.includes(primary) ? (departments.get(primary) ?? null) : null
    const status: DirectoryMember['status'] | 'pending' =
      member.status === 'active' && !primaryId ? 'pending' : member.status
    const grants: Grant[] = []
    const unresolved: string[] = []
    if (status === 'active') {
      // 多部门按原配置顺序合并，重复任职只匹配一次规则。
      const candidates =
        member.departmentIds.length === 1
          ? (byDepartment.get(member.departmentIds[0]!) ?? [])
          : [...new Set(member.departmentIds)]
              .flatMap((id) => byDepartment.get(id) ?? [])
              .sort((a, b) => a.index - b.index)
      for (const { rule } of candidates) {
        const departmentId = departments.get(rule.externalId)
        if (!departmentId) {
          continue
        }
        if (rule.kind === 'leader' && !member.leaderDepartmentIds.includes(rule.externalId)) {
          continue
        }
        if (rule.kind === 'role') {
          const evidence = member.roles.filter((r) => r.id === rule.externalRoleId)
          if (!evidence.some((r) => r.departmentIds?.includes(rule.externalId))) {
            if (evidence.some((r) => !r.departmentIds)) {
              unresolved.push(rule.id)
            }
            continue
          }
        }
        grants.push({ roleId: rule.roleId, departmentId, sourceId: connectorId + '/' + rule.id })
      }
    }
    return { status, departmentIds, primaryId, grants, unresolved }
  }
}
