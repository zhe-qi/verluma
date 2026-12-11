const departments = {
  administration: ['manager', 'executive', 'hr'],
  finance: ['finance', 'budget', 'treasury'],
  procurement: ['procurement', 'warehouse', 'quality'],
  technology: ['it', 'security', 'data'],
  governance: ['legal', 'compliance', 'audit'],
  operations: ['operations', 'regional', 'project'],
} as const

export type DemoDepartment = keyof typeof departments
export type DemoRole = (typeof departments)[DemoDepartment][number]
export type ReviewerId = string

interface DirectoryReviewer {
  readonly id: ReviewerId
  readonly department: DemoDepartment
  readonly roles: readonly DemoRole[]
}

const groups = Object.entries(departments) as [DemoDepartment, readonly DemoRole[]][]
export const directoryRoles = groups.flatMap(([department, roles]) =>
  roles.map((id) => ({ id, department })),
)

const legacyReviewers: readonly DirectoryReviewer[] = [
  { id: 'a', department: 'administration', roles: ['manager'] },
  { id: 'b', department: 'finance', roles: ['finance'] },
  { id: 'c', department: 'finance', roles: ['finance', 'budget'] },
  { id: 'd', department: 'finance', roles: ['finance', 'treasury'] },
  { id: 'e', department: 'procurement', roles: ['procurement'] },
]

const membersPerRole = 8
export const directoryReviewers: readonly DirectoryReviewer[] = [
  ...legacyReviewers,
  ...directoryRoles.flatMap(({ id, department }, index) =>
    Array.from({ length: membersPerRole }, (_, offset): DirectoryReviewer => ({
      id: `demo-${String(index * membersPerRole + offset + 1).padStart(3, '0')}`,
      department,
      roles: [id],
    })),
  ),
]

const rolesById = new Map<string, (typeof directoryRoles)[number]>(
  directoryRoles.map((role) => [role.id, role]),
)
const reviewersById = new Map(directoryReviewers.map((reviewer) => [reviewer.id, reviewer]))
const reviewersByRole = new Map<DemoRole, ReviewerId[]>()
for (const reviewer of directoryReviewers) {
  for (const role of reviewer.roles) {
    const members = reviewersByRole.get(role) ?? []
    members.push(reviewer.id)
    reviewersByRole.set(role, members)
  }
}

export function findRole(id: string) {
  return rolesById.get(id)
}

export function findReviewer(id: ReviewerId) {
  return reviewersById.get(id)
}

export function membersForRole(id: string): readonly ReviewerId[] {
  const role = findRole(id)
  return (role && reviewersByRole.get(role.id)) ?? []
}
