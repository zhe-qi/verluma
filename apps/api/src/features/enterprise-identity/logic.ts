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
  const departments = new Map(mapping.departments.map((d) => [d.externalId, d.departmentId]))
  const departmentIds = member.departmentIds.flatMap((id) => departments.get(id) ?? []).sort()
  const primary =
    member.primaryId ??
    mapping.primaryOverrides.find((x) => x.subjectId === member.subjectId)?.externalId
  const primaryId =
    primary && member.departmentIds.includes(primary) ? (departments.get(primary) ?? null) : null
  const status: DirectoryMember['status'] | 'pending' =
    member.status === 'active' && !primaryId ? 'pending' : member.status
  const grants: Grant[] = []
  const unresolved: string[] = []
  if (status === 'active') {
    for (const rule of mapping.rules) {
      const departmentId = departments.get(rule.externalId)
      if (!departmentId || !departmentIds.includes(departmentId)) {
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
