import { z } from 'zod'

import type { EnterpriseCredentials } from '#infra/enterprise-identity/credentials'
import {
  directoryAccess,
  type DirectoryApplication,
  directoryClient,
  DirectoryError,
  pages,
  type DirectoryClient,
  type DirectoryOptions,
  type DirectoryPlatform,
} from '#infra/enterprise-identity/directory'

export type { DirectoryOptions, DirectoryPlatform } from '#infra/enterprise-identity/directory'

export interface DirectoryInput {
  readonly platform: DirectoryPlatform
  readonly includeTree?: boolean
  readonly skipNames?: boolean
  readonly dingtalkHrm?: EnterpriseCredentials['dingtalkHrm']
  readonly loginSubjectId?: string
  readonly loginRules?: readonly { externalId: string; externalRoleId?: string }[]
  readonly accessToken: string
  readonly rootDepartmentIds: readonly string[]
  readonly roleIds: readonly string[]
  readonly trackedSubjectIds?: readonly string[]
}

interface DirectoryRole {
  readonly id: string
  readonly departmentIds: readonly string[] | null
  readonly viaDepartmentId?: string
}

export interface DirectoryMember {
  readonly subjectId: string
  readonly departmentIds: readonly string[]
  readonly primaryId: string | null
  readonly leaderDepartmentIds: readonly string[]
  readonly roles: readonly DirectoryRole[]
  readonly status: 'active' | 'left' | 'out_of_scope'
}

export interface DirectorySnapshot {
  readonly departments?: Array<{ externalId: string; parentId: string | null; name?: string }>
  readonly complete: boolean
  readonly unavailableSubjectIds?: readonly string[]
  readonly reason?: string
  readonly members: readonly DirectoryMember[]
}

const id = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => value.trim() === value)
const numericId = z.int().positive().transform(String)
const success = z.literal(0)
const pageSize = 100

function check(condition: unknown): asserts condition {
  if (!condition) {
    throw new DirectoryError('通讯录数据缺失或前后不一致')
  }
}

function asNumber(value: string) {
  const result = Number(value)
  check(numericId.parse(result) === value)
  return result
}

function inactive(subjectId: string, status: 'left' | 'out_of_scope'): DirectoryMember {
  return {
    subjectId,
    status,
    departmentIds: [],
    primaryId: null,
    leaderDepartmentIds: [],
    roles: [],
  }
}

// 同人跨页、跨部门重复出现时只接受一致的任职信息。所有分页成功后才对外返回快照。
class Directory {
  readonly departmentIds = new Set<string>()
  readonly names = new Map<string, string>()
  readonly parents = new Map<string, string>()
  readonly members = new Map<string, DirectoryMember>()
  readonly unavailable = new Set<string>()
  readonly #leadership = new Map<string, Map<string, boolean>>()

  add(
    entry: Omit<DirectoryMember, 'roles' | 'leaderDepartmentIds'>,
    leaders: Map<string, boolean>,
    currentDepartmentId?: string,
  ) {
    const { subjectId, status } = entry
    const departmentIds = [
      ...new Set(entry.departmentIds.filter((item) => this.departmentIds.has(item))),
    ].sort()
    const member =
      status === 'active' && departmentIds.length > 0
        ? {
            subjectId,
            status,
            departmentIds,
            primaryId:
              entry.primaryId && departmentIds.includes(entry.primaryId) ? entry.primaryId : null,
          }
        : inactive(subjectId, status === 'left' ? 'left' : 'out_of_scope')
    const previous = this.members.get(subjectId)
    if (previous) {
      check(
        previous.status === member.status &&
          previous.primaryId === member.primaryId &&
          previous.departmentIds.length === member.departmentIds.length &&
          previous.departmentIds.every((item, index) => item === member.departmentIds[index]),
      )
    }
    const leadership = this.#leadership.get(subjectId) ?? new Map<string, boolean>()
    for (const [departmentId, leader] of leaders) {
      if (currentDepartmentId && currentDepartmentId !== departmentId) {
        continue
      }
      check(!leadership.has(departmentId) || leadership.get(departmentId) === leader)
      leadership.set(departmentId, leader)
    }
    this.#leadership.set(subjectId, leadership)
    this.members.set(subjectId, {
      ...member,
      leaderDepartmentIds: member.departmentIds.filter((item) => leadership.get(item)),
      roles: [],
    })
  }

  // 部门列表和本人的任职声明必须互相印证，避免部分页面缺少兼职成员时信任过时任职。
  snapshot(includeTree?: boolean): DirectorySnapshot {
    const members = [...this.members.values()]
    for (const member of members) {
      const seen = this.#leadership.get(member.subjectId)
      check(member.departmentIds.every((item) => seen?.has(item)))
    }
    if (!includeTree) {
      return { complete: true, members }
    }
    const departments = [...this.departmentIds].map((externalId) => {
      const parent = this.parents.get(externalId)
      const name = this.names.get(externalId)
      return {
        externalId,
        ...(name && { name }),
        parentId: parent && this.departmentIds.has(parent) ? parent : null,
      }
    })
    return { complete: true, members, departments }
  }

  role(subjectId: string, roleId: string, scope?: readonly string[], viaDepartmentId?: string) {
    const member = this.members.get(subjectId)
    if (member?.status !== 'active') {
      return
    }
    // 缺失、全量、超出任职或未映射的范围均暂停整条映射，不能扩大为所有任职。
    const departmentIds =
      scope?.length && scope.every((item) => member.departmentIds.includes(item))
        ? [...new Set(scope)].sort()
        : null
    const previous = member.roles.find(
      (item) => item.id === roleId && item.viaDepartmentId === viaDepartmentId,
    )
    if (previous) {
      check(JSON.stringify(previous.departmentIds) === JSON.stringify(departmentIds))
      return
    }
    const role = { id: roleId, departmentIds, ...(viaDepartmentId ? { viaDepartmentId } : {}) }
    this.members.set(subjectId, { ...member, roles: [...member.roles, role] })
  }
}

interface Context {
  readonly provider: DirectoryProvider
  readonly input: DirectoryInput
  readonly directory: Directory
  readonly request: DirectoryClient
}

async function traverse(
  { input, directory }: Context,
  children: (parent: string) => Promise<string[]>,
) {
  const queue = new Set(input.rootDepartmentIds)
  const parents = directory.parents
  for (const parent of queue) {
    directory.departmentIds.add(parent)
    // oxlint-disable-next-line no-await-in-loop -- 按层遍历部门，限制平台请求并发。
    const ids = await children(parent)
    for (const child of ids) {
      check(!parents.has(child) || parents.get(child) === parent)
      parents.set(child, parent)
      let ancestor: string | undefined = parent
      while (ancestor !== undefined) {
        check(ancestor !== child)
        ancestor = parents.get(ancestor)
      }
      queue.add(child)
    }
  }
}

const departmentName = z.string().trim().min(1).max(256).optional().catch(undefined)
const dingChildren = z.object({
  errcode: success,
  result: z.array(z.object({ dept_id: numericId, parent_id: numericId, name: departmentName })),
})
const dingEmployees = z.object({
  errcode: success,
  result: z.object({
    list: z.array(
      z.object({
        userid: id,
        active: z.boolean(),
        dept_id_list: z.array(numericId),
        leader: z.boolean(),
      }),
    ),
    has_more: z.boolean(),
    next_cursor: z.int().nonnegative().optional(),
  }),
})
const dingRoles = z.object({
  errcode: success,
  result: z.object({
    list: z.array(
      z.object({
        userid: id,
        manageScopes: z
          .array(z.object({ dept_id: numericId }))
          .optional()
          .catch(undefined),
      }),
    ),
    hasMore: z.boolean(),
  }),
})

async function dingtalk(context: Context) {
  const { request, directory } = context
  await traverse(context, async (parent) => {
    const { result } = dingChildren.parse(
      await request('/topapi/v2/department/listsub', {}, { dept_id: asNumber(parent) }),
    )
    check(result.every((item) => item.parent_id === parent))
    for (const item of result) {
      if (item.name) {
        directory.names.set(item.dept_id, item.name)
      }
    }
    return result.map((item) => item.dept_id)
  })

  for (const departmentId of directory.departmentIds) {
    // oxlint-disable-next-line no-await-in-loop -- 各部门串行读取，共用应用限流配额。
    await pages<number>(0, async (cursor) => {
      const { result } = dingEmployees.parse(
        await request(
          '/topapi/v2/user/list',
          {},
          { dept_id: asNumber(departmentId), cursor, size: pageSize },
        ),
      )
      for (const row of result.list) {
        check(row.dept_id_list.includes(departmentId))
        // 列表的 leader 只属于本次所查部门，不按 dept_id_list 顺序推定主部门。
        directory.add(
          {
            subjectId: row.userid,
            departmentIds: row.dept_id_list,
            primaryId: null,
            status: row.active ? 'active' : 'out_of_scope',
          },
          new Map([[departmentId, row.leader]]),
        )
      }
      check(!result.has_more || result.next_cursor !== undefined)
      return result.has_more ? result.next_cursor : undefined
    })
  }
}

async function dingRoleMembers({ request, directory, input }: Context) {
  for (const roleId of selectedRoles(input, directory)) {
    // oxlint-disable-next-line no-await-in-loop -- 各角色串行分页，避免突发查询。
    await pages<number>(0, async (offset) => {
      const { result } = dingRoles.parse(
        await request(
          '/topapi/role/simplelist',
          {},
          { role_id: asNumber(roleId), offset, size: pageSize },
        ),
      )
      for (const row of result.list) {
        directory.role(
          row.userid,
          roleId,
          row.manageScopes?.map((scope) => scope.dept_id),
        )
      }
      return result.hasMore ? offset + result.list.length : undefined
    })
  }
}

const wecomDepartments = z.object({
  errcode: success,
  department_id: z.array(
    z.object({ id: numericId, parentid: z.int().nonnegative().transform(String) }),
  ),
})
const wecomEmployees = z.object({
  errcode: success,
  userlist: z.array(
    z.object({
      userid: id,
      department: z.array(numericId),
      is_leader_in_dept: z.array(z.union([z.literal(0), z.literal(1)])),
      main_department: numericId.optional(),
      status: z.literal([1, 2, 4, 5]),
    }),
  ),
})
const wecomTag = z.object({
  errcode: success,
  userlist: z.array(z.object({ userid: id })),
  partylist: z.array(numericId),
})

async function wecom({ request, directory, input }: Context) {
  for (const root of new Set(input.rootDepartmentIds)) {
    const result = wecomDepartments.parse(
      // oxlint-disable-next-line no-await-in-loop -- 每个根部门的响应已递归包含下级，串行核验边界。
      await request('/cgi-bin/department/simplelist', { id: root }),
    )
    const parents = new Map(result.department_id.map((item) => [item.id, item.parentid]))
    check(parents.has(root) && parents.size === result.department_id.length)
    for (const item of parents.keys()) {
      let current = item
      const seen = new Set<string>()
      while (current !== root) {
        check(!seen.has(current))
        seen.add(current)
        const parent = parents.get(current)
        check(parent)
        current = parent
      }
      const parentId = parents.get(item)
      check(parentId && (!directory.parents.has(item) || directory.parents.get(item) === parentId))
      if (item !== parentId) {
        directory.parents.set(item, parentId)
      }
      directory.departmentIds.add(item)
    }
  }
  for (const departmentId of directory.departmentIds) {
    const { userlist } = wecomEmployees.parse(
      // oxlint-disable-next-line no-await-in-loop -- 只查询直属成员，按部门限流。
      await request('/cgi-bin/user/list', { department_id: departmentId }),
    )
    for (const row of userlist) {
      addWecom(directory, row, departmentId)
    }
  }
}

function addWecom(
  directory: Directory,
  row: z.infer<typeof wecomEmployees>['userlist'][number],
  departmentId?: string,
) {
  check(
    (!departmentId || row.department.includes(departmentId)) &&
      row.department.length === row.is_leader_in_dept.length &&
      new Set(row.department).size === row.department.length,
  )
  directory.add(
    {
      subjectId: row.userid,
      departmentIds: row.department,
      primaryId: row.main_department ?? null,
      status: row.status === 1 ? 'active' : row.status === 5 ? 'left' : 'out_of_scope',
    },
    new Map(row.department.map((item, index) => [item, row.is_leader_in_dept[index] === 1])),
    departmentId,
  )
}

async function wecomTags({ request, directory, input }: Context) {
  for (const roleId of selectedRoles(input, directory)) {
    // oxlint-disable-next-line no-await-in-loop -- 多个标签独立读取，限制请求并发。
    const tag = wecomTag.parse(await request('/cgi-bin/tag/get', { tagid: roleId }))
    for (const { userid } of tag.userlist) {
      directory.role(userid, roleId)
    }
    const tagged = new Set(tag.partylist)
    for (const member of directory.members.values()) {
      for (const item of member.departmentIds) {
        if (tagged.has(item)) {
          directory.role(member.subjectId, roleId, [item], item)
        }
      }
    }
  }
}

const feishuQuery = { employee_id_type: 'open_id', department_id_type: 'open_department_id' }
const employeeFields = [
  'base_info.employee_id',
  'base_info.departments.department_id',
  'base_info.departments.leaders',
  'base_info.active_status',
  'base_info.is_resigned',
  'work_info.staff_status',
]
const pageResponse = z.object({ has_more: z.boolean(), page_token: z.string().optional() })
const feishuPage = z.object({
  page_response: pageResponse,
  abnormals: z.array(z.unknown()).max(0).optional(),
})
const feishuDepartments = z.object({
  code: success,
  data: feishuPage.extend({
    departments: z.array(z.object({ department_id: id, parent_department_id: id })),
  }),
})
const feishuEmployee = z.object({
  base_info: z.object({
    employee_id: id,
    active_status: z.literal([1, 2, 3, 4, 5]),
    is_resigned: z.boolean(),
    departments: z.array(
      z.object({
        department_id: id,
        leaders: z.array(z.object({ leader_id: id, leader_type: z.literal([1, 2]) })),
      }),
    ),
  }),
  work_info: z.object({ staff_status: z.literal([1, 2, 3, 4, 5]) }),
})
const feishuEmployees = z.object({
  code: success,
  data: feishuPage.extend({ employees: z.array(feishuEmployee) }),
})
const feishuDetails = z.object({
  code: success,
  data: z.object({
    employees: z.array(feishuEmployee),
    abnormals: z
      .array(
        z.object({
          id,
          row_error: z.literal(1000),
          field_errors: z
            .record(z.string(), z.int())
            .refine((fields) => !Object.keys(fields).length)
            .optional(),
        }),
      )
      .optional(),
  }),
})
const feishuRoles = z.object({
  code: success,
  data: pageResponse.extend({
    members: z.array(
      z.object({
        user_id: id,
        scope_type: z.string().optional().catch(undefined),
        department_ids: z.array(id).optional().catch(undefined),
      }),
    ),
  }),
})

function nextToken(page: z.infer<typeof pageResponse>) {
  check(!page.has_more || page.page_token)
  return page.has_more ? page.page_token : undefined
}

function addFeishu(
  directory: Directory,
  { base_info: base, work_info: work }: z.infer<typeof feishuEmployee>,
  departmentId?: string,
) {
  const departmentIds = base.departments.map((item) => item.department_id)
  check(
    new Set(departmentIds).size === departmentIds.length &&
      (!departmentId || departmentIds.includes(departmentId)),
  )
  check(base.is_resigned === (work.staff_status === 2))
  // 飞书明确保证第一个部门是主部门。待离职仍须检查账号激活状态。
  const active = base.active_status === 2 && (work.staff_status === 1 || work.staff_status === 5)
  directory.add(
    {
      subjectId: base.employee_id,
      departmentIds,
      primaryId: departmentIds.at(0) ?? null,
      status: base.is_resigned ? 'left' : active ? 'active' : 'out_of_scope',
    },
    new Map(
      base.departments.map((item) => [
        item.department_id,
        item.leaders.some(({ leader_id }) => leader_id === base.employee_id),
      ]),
    ),
    departmentId,
  )
}

async function feishu(context: Context) {
  const { request, directory, input } = context
  await traverse(context, async (parent) => {
    const ids: string[] = []
    await pages<string>('', async (token) => {
      const { data } = feishuDepartments.parse(
        await request('/open-apis/directory/v1/departments/filter', feishuQuery, {
          filter: {
            conditions: [
              { field: 'parent_department_id', operator: 'eq', value: JSON.stringify(parent) },
            ],
          },
          required_fields: ['department_id', 'parent_department_id'],
          page_request: { page_size: pageSize, page_token: token },
        }),
      )
      for (const item of data.departments) {
        check(item.parent_department_id === parent)
        ids.push(item.department_id)
      }
      return nextToken(data.page_response)
    })
    return ids
  })

  for (const departmentId of directory.departmentIds) {
    // oxlint-disable-next-line no-await-in-loop -- 多部门员工可能重复出现，按部门串行核对。
    await pages<string>('', async (token) => {
      const { data } = feishuEmployees.parse(
        await request('/open-apis/directory/v1/employees/filter', feishuQuery, {
          filter: {
            conditions: [
              { field: 'work_info.staff_status', operator: 'eq', value: '1' },
              {
                field: 'base_info.departments.department_id',
                operator: 'eq',
                value: JSON.stringify(departmentId),
              },
            ],
          },
          required_fields: employeeFields,
          page_request: { page_size: pageSize, page_token: token },
        }),
      )
      for (const employee of data.employees) {
        addFeishu(directory, employee, departmentId)
      }
      return nextToken(data.page_response)
    })
  }

  // 列表按部门筛选仅支持在职员工。对已跟踪但未列出的身份按 ID 补查，不能将待离职当成正式离职。
  const missing = [...new Set(input.trackedSubjectIds)].filter(
    (subject) => !directory.members.has(subject),
  )
  for (let index = 0; index < missing.length; index += pageSize) {
    const employeeIds = missing.slice(index, index + pageSize)
    // oxlint-disable-next-line no-await-in-loop -- 批查每次最多 100 人，串行避免限流。
    const employees = await feishuById(request, employeeIds, directory.unavailable)
    for (const employee of employees) {
      addFeishu(directory, employee)
    }
  }
}

async function feishuById(
  request: DirectoryClient,
  employeeIds: string[],
  unavailable?: Set<string>,
) {
  const { data } = feishuDetails.parse(
    await request('/open-apis/directory/v1/employees/mget', feishuQuery, {
      employee_ids: employeeIds,
      required_fields: employeeFields,
    }),
  )
  const expected = new Set(employeeIds)
  // 只隔离明确无行权限的、此次请求中的标识。登录、列异常或不一致响应继续拒绝。
  for (const row of data.abnormals ?? []) {
    check(unavailable && expected.delete(row.id))
    unavailable.add(row.id)
  }
  for (const employee of data.employees) {
    check(expected.delete(employee.base_info.employee_id))
  }
  check(expected.size === 0)
  return data.employees
}

async function feishuRoleMembers({ request, directory, input }: Context) {
  for (const roleId of selectedRoles(input, directory)) {
    check(/^[a-zA-Z0-9_-]+$/.test(roleId))
    // oxlint-disable-next-line no-await-in-loop -- 通讯录角色成员单独分页，与员工列表共享限流配额。
    await pages<string>('', async (token) => {
      const { data } = feishuRoles.parse(
        await request(`/open-apis/contact/v3/functional_roles/${roleId}/members`, {
          user_id_type: 'open_id',
          department_id_type: 'open_department_id',
          page_size: String(pageSize),
          ...(token ? { page_token: token } : {}),
        }),
      )
      for (const row of data.members) {
        directory.role(
          row.user_id,
          roleId,
          row.scope_type === 'Part' ? row.department_ids : undefined,
        )
      }
      return nextToken(data)
    })
  }
}

// 只读已确认规则涉及的角色。登录仅复核本人任职对应的规则，不在登录中发放授权。
function selectedRoles(input: DirectoryInput, directory: Directory) {
  if (!input.loginSubjectId) {
    return new Set(input.roleIds)
  }
  const member = directory.members.get(input.loginSubjectId)
  if (member?.status !== 'active') {
    return new Set<string>()
  }
  if (!input.loginRules) {
    return new Set(input.roleIds)
  }
  return new Set(
    input.loginRules.flatMap((rule) =>
      rule.externalRoleId && member.departmentIds.includes(rule.externalId)
        ? [rule.externalRoleId]
        : [],
    ),
  )
}

const dingDeparture = z.object({
  errcode: success,
  success: z.literal(true),
  result: z.array(z.object({ userid: id, status: z.literal([1, 2, 3, 4, 5]) })),
})
const dingDepartureV1 = z.object({
  result: z.array(z.object({ userId: id, status: z.literal([1, 2, 3, 4]) })),
})

// 通讯录缺席和未激活均不能证明离职。仅在服务端已开启智能人事读取的应用中核对。
async function checkDepartures({ request, input, directory }: Context) {
  const candidates = [...new Set(input.trackedSubjectIds)].filter(
    (subject) => directory.members.get(subject)?.status !== 'active',
  )
  for (let i = 0; i < candidates.length; i += 50) {
    const batch = candidates.slice(i, i + 50)
    const modern = input.dingtalkHrm === 'v1'
    check(modern || batch.every((subject) => !subject.includes(',')))
    // oxlint-disable-next-line no-await-in-loop -- 智能人事每批最多 50 人，串行限制请求频率。
    const raw = await (modern
      ? request('/v1.0/hrm/employees/dimissionInfos', { userIdList: JSON.stringify(batch) })
      : request(
          '/topapi/smartwork/hrm/employee/listdimission',
          {},
          { userid_list: batch.join(',') },
        ))
    const expected = new Set(batch)
    const rows = modern ? dingDepartureV1.parse(raw).result : dingDeparture.parse(raw).result
    for (const row of rows) {
      const subject = 'userId' in row ? row.userId : row.userid
      check(expected.delete(subject))
      if (row.status === 2) {
        directory.members.set(subject, inactive(subject, 'left'))
      }
    }
  }
}

const dingPerson = z.object({
  errcode: success,
  result: z.object({
    userid: id,
    active: z.boolean(),
    dept_id_list: z.array(numericId),
    leader_in_dept: z.array(z.object({ dept_id: numericId, leader: z.boolean() })),
  }),
})
const wecomPerson = wecomEmployees.shape.userlist.element.extend({ errcode: success })
const dingDepartment = z.object({
  errcode: success,
  result: z.object({
    dept_id: numericId,
    parent_id: z.int().nonnegative().transform(String).optional(),
    name: departmentName,
  }),
})
const wecomDepartment = z.object({
  errcode: success,
  department: wecomDepartments.shape.department_id.element.extend({ name: departmentName }),
})
const feishuDepartment = z.object({
  code: success,
  data: z.object({
    departments: z
      .array(
        z.object({
          department_id: id,
          parent_department_id: id.optional(),
          name: z.object({ default_value: departmentName }).optional(),
        }),
      )
      .max(pageSize),
    abnormals: z.array(z.unknown()).max(0).optional(),
  }),
})

async function feishuByDepartment({ input, request }: Context, ids: string[]) {
  const { data } = feishuDepartment.parse(
    await request('/open-apis/directory/v1/departments/mget', feishuQuery, {
      department_ids: ids,
      required_fields: [
        'department_id',
        'parent_department_id',
        ...(input.includeTree ? ['name'] : []),
      ],
    }),
  )
  const expected = new Set(ids)
  for (const item of data.departments) {
    check(expected.delete(item.department_id))
  }
  check(!expected.size)
  return data.departments
}

interface DirectoryProvider {
  read: (context: Context) => Promise<void>
  roles: (context: Context) => Promise<void>
  department: (
    context: Context,
    externalId: string,
  ) => Promise<{ name: string | undefined; parent: string | undefined }>
  loginMember: (context: Context, subjectId: string) => Promise<void>
  rootId: string
  collectNames?: (context: Context, ids: string[]) => Promise<void>
  checkDepartures?: (context: Context) => Promise<void>
}

const directoryProviders: Record<DirectoryPlatform, DirectoryProvider> = {
  dingtalk: {
    read: dingtalk,
    roles: dingRoleMembers,
    rootId: '1',
    checkDepartures,
    async department({ request }, externalId) {
      const { result } = dingDepartment.parse(
        await request('/topapi/v2/department/get', {}, { dept_id: asNumber(externalId) }),
      )
      check(result.dept_id === externalId)
      return { name: result.name, parent: result.parent_id }
    },
    async loginMember(context, subjectId) {
      const { request, directory } = context
      const raw = await request('/topapi/v2/user/get', {}, { userid: subjectId })
      const { result } = dingPerson.parse(raw)
      check(result.userid === subjectId)
      if (!result.active) {
        directory.members.set(subjectId, inactive(subjectId, 'out_of_scope'))
        return
      }
      await visibleDepartments(context, result.dept_id_list)
      const leaders = new Map(result.leader_in_dept.map((item) => [item.dept_id, item.leader]))
      check(leaders.size === result.leader_in_dept.length)
      directory.add(
        { subjectId, status: 'active', departmentIds: result.dept_id_list, primaryId: null },
        leaders,
      )
    },
  },
  wecom: {
    read: wecom,
    roles: wecomTags,
    rootId: '1',
    async department({ request }, externalId) {
      const { department } = wecomDepartment.parse(
        await request('/cgi-bin/department/get', { id: externalId }),
      )
      check(department.id === externalId)
      return { name: department.name, parent: department.parentid }
    },
    async loginMember(context, subjectId) {
      const { request, directory } = context
      const row = wecomPerson.parse(await request('/cgi-bin/user/get', { userid: subjectId }))
      check(row.userid === subjectId)
      if (row.status === 1) {
        await visibleDepartments(context, row.department)
      }
      addWecom(directory, row)
    },
  },
  feishu: {
    read: feishu,
    roles: feishuRoleMembers,
    rootId: '0',
    async collectNames(context, ids) {
      for (let index = 0; index < ids.length; index += pageSize) {
        // oxlint-disable-next-line no-await-in-loop -- 飞书批量读取每批最多 100 个部门。
        const names = await feishuByDepartment(context, ids.slice(index, index + pageSize))
        for (const row of names) {
          if (row.name?.default_value) {
            context.directory.names.set(row.department_id, row.name.default_value)
          }
        }
      }
    },
    async department(context, externalId) {
      const [row] = await feishuByDepartment(context, [externalId])
      check(row?.department_id === externalId)
      return { name: row.name?.default_value, parent: row.parent_department_id }
    },
    async loginMember(context, subjectId) {
      const { request, directory } = context
      const [employee] = await feishuById(request, [subjectId])
      check(employee)
      if (!employee.base_info.is_resigned) {
        await visibleDepartments(
          context,
          employee.base_info.departments.map((dept) => dept.department_id),
        )
      }
      addFeishu(directory, employee)
    },
  },
}

// 名称只用于探测展示，拒绝访问部门详情时保留经列表确认的 ID。不得以名称作匹配依据。
async function collectNames(context: Context) {
  const { directory } = context
  const ids = [...directory.departmentIds].filter((item) => !directory.names.has(item))
  if (context.provider.collectNames) {
    return context.provider.collectNames(context, ids)
  }
  for (const department of ids) {
    // oxlint-disable-next-line no-await-in-loop -- 部门详情与列表共享应用配额。
    const info = await context.provider.department(context, department)
    if (info.name) {
      directory.names.set(department, info.name)
    }
  }
}

// 个人详情可能包含根部门之外的任职，沿当前父链确认范围。失败、成环或层级异常均拒绝登录。
async function visibleDepartments(context: Context, ids: string[]) {
  const { input, directory } = context
  check(new Set(ids).size === ids.length)
  for (const externalId of ids) {
    let current = externalId
    const seen = new Set<string>()
    while (!input.rootDepartmentIds.includes(current)) {
      if (current === '0' || current === context.provider.rootId) {
        break
      }
      check(!seen.has(current) && seen.size < 100)
      seen.add(current)
      let parent = directory.parents.get(current)
      if (!parent) {
        // oxlint-disable-next-line no-await-in-loop -- 下一级依赖本部门的父级响应。
        parent = (await context.provider.department(context, current)).parent
        check(parent)
        directory.parents.set(current, parent)
      }
      current = parent
    }
    if (input.rootDepartmentIds.includes(current)) {
      directory.departmentIds.add(externalId)
    }
  }
}

export async function readDirectory(
  input: DirectoryInput,
  options: DirectoryOptions = {},
): Promise<DirectorySnapshot> {
  try {
    check(input.rootDepartmentIds.length > 0)
    z.array(id).parse([
      ...input.rootDepartmentIds,
      ...input.roleIds,
      ...(input.trackedSubjectIds ?? []),
    ])
    const directory = new Directory()
    const request = directoryClient(input.platform, input.accessToken, options)
    const provider = directoryProviders[input.platform]
    const context = { input, request, directory, provider }
    if (input.loginSubjectId !== undefined) {
      check(
        !input.includeTree &&
          input.trackedSubjectIds?.length === 1 &&
          input.trackedSubjectIds[0] === input.loginSubjectId,
      )
      await provider.loginMember(context, input.loginSubjectId)
    } else {
      await provider.read(context)
    }
    if (input.dingtalkHrm) {
      await provider.checkDepartures?.(context)
    }
    await provider.roles(context)
    if (input.includeTree && !input.skipNames) {
      try {
        await collectNames(context)
      } catch {
        // 详情读取受限仅影响名称展示。已取消的请求仍须终止。
        options.signal?.throwIfAborted()
      }
    }
    for (const subjectId of input.trackedSubjectIds ?? []) {
      if (!directory.members.has(subjectId) && !directory.unavailable.has(subjectId)) {
        directory.members.set(subjectId, inactive(subjectId, 'out_of_scope'))
      }
    }
    const snapshot = directory.snapshot(input.includeTree)
    return directory.unavailable.size
      ? {
          ...snapshot,
          complete: false,
          unavailableSubjectIds: [...directory.unavailable],
          reason: '部分已跟踪成员缺少行级读取权限',
        }
      : snapshot
  } catch (error) {
    // 严禁把含凭证的 URL、上游原文或半批数据带入同步记录。
    const reason = error instanceof DirectoryError ? error.message : '通讯录请求失败或响应不完整'
    return { complete: false, reason, members: [] }
  }
}

/** 仅供内部同步服务注入。调用者负责验证连接器和当前租户，HTTP 层只接受固定平台地址。 */
export async function readEnterpriseDirectory(
  app: DirectoryApplication,
  credentials: EnterpriseCredentials,
  query: Omit<DirectoryInput, 'accessToken'>,
  signal: AbortSignal,
  options: Omit<DirectoryOptions, 'signal'> = {},
): Promise<DirectorySnapshot> {
  const settings = { ...options, signal }
  if (
    app.platform !== query.platform ||
    !app.enterpriseId.trim() ||
    !app.appId.trim() ||
    !credentials.appSecret.trim() ||
    !query.rootDepartmentIds.length
  ) {
    return { complete: false, members: [], reason: '企业应用配置无效' }
  }
  try {
    // 部门名称属于可选探测字段。没有详情权限时仍可按原列表权限读组织树，登录不能这样降级。
    let names = query.includeTree
    const access = await directoryAccess(app, credentials, query, settings).catch(
      (error: unknown) => {
        if (
          app.platform !== 'feishu' ||
          !query.includeTree ||
          query.loginSubjectId ||
          signal.aborted
        ) {
          throw error
        }
        names = false
        return directoryAccess(app, credentials, { ...query, includeTree: false }, settings)
      },
    )
    const snapshot = await readDirectory(
      {
        ...query,
        skipNames: !names,
        dingtalkHrm: credentials.dingtalkHrm,
        accessToken: access.accessToken,
      },
      settings,
    )
    if (!snapshot.complete) {
      access.invalidate()
    }
    return snapshot
  } catch {
    return { complete: false, members: [], reason: '企业应用凭证换取失败' }
  }
}
