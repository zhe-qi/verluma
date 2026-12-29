import { once } from 'node:events'
import { createServer } from 'node:http'
import { text } from 'node:stream/consumers'
import { isDeepStrictEqual } from 'node:util'

import type {
  DirectoryInput,
  DirectoryOptions,
  DirectoryPlatform,
} from '#features/enterprise-identity/provisioning'

type Phase = 'joined' | 'removed'
type Scenario =
  | 'no-primary'
  | 'both-tags'
  | 'direct-tag'
  | 'wrong-length'
  | 'unknown-scope'
  | 'outside-scope'
  | 'nested'
  | 'pending'
  | 'left'
  | 'abnormal'
  | 'stale'
  | 'different-scopes'
  | 'mixed-hrm'

interface Route {
  path: string
  query?: Record<string, string>
  body?: object
  response: object
  pageTwo?: boolean
  exchange?: boolean
}

interface FixtureOptions {
  scenario?: Scenario
  intercept?: (route: Route) => { status?: number; response?: object; hang?: boolean } | undefined
}

const subject = 'employee-1'
const token = 'fixture-token'
const roleId = '601'
const departmentIds = ['101', '102', '103']

const scope = [
  'directory:department:list',
  'directory:department.base:read',
  'directory:department.parent_id:read',
  'directory:department.leader:read',
  'directory:employee:list',
  'directory:employee.base.department:read',
  'directory:employee.base.active_status:read',
  'directory:employee.base.is_resigned:read',
  'directory:employee.work.staff_status:read',
  'directory:employee:read',
  'contact:functional_role:readonly',
].join(' ')

const exchanges: Record<DirectoryPlatform, Route> = {
  dingtalk: {
    exchange: true,
    path: '/v1.0/oauth2/accessToken',
    body: { appKey: 'app-01', appSecret: 'fixture-secret' },
    response: { accessToken: token, expireIn: 7200 },
  },
  feishu: {
    exchange: true,
    path: '/oauth/v3/token',
    body: {
      grant_type: 'client_credentials',
      client_id: 'app-01',
      client_secret: 'fixture-secret',
      scope,
    },
    response: { code: 0, token_type: 'Bearer', access_token: token, expires_in: 7200, scope },
  },
  wecom: {
    exchange: true,
    path: '/cgi-bin/gettoken',
    query: { corpid: 'corp-01', corpsecret: 'fixture-secret' },
    response: { errcode: 0, access_token: token, expires_in: 7200 },
  },
}

// 每次测试从原始报文开始，精确匹配请求方法、路径、分页、字段和标识类型。
function dingRoutes(departments: number[], scenario?: Scenario): Route[] {
  const routes: Route[] = [
    {
      path: '/topapi/v2/user/get',
      body: { userid: subject },
      response: {
        errcode: 0,
        result: {
          userid: subject,
          active: scenario !== 'left',
          dept_id_list: departments,
          leader_in_dept: departments.map((dept_id) => ({ dept_id, leader: dept_id === 101 })),
        },
      },
    },
    {
      path: '/v1.0/hrm/employees/dimissionInfos',
      query: { userIdList: JSON.stringify([subject]) },
      response: { result: [{ userId: subject, status: 2 }] },
    },
    {
      path: '/topapi/smartwork/hrm/employee/listdimission',
      body: { userid_list: scenario === 'mixed-hrm' ? 'a,b,c,d,e' : subject },
      response: {
        errcode: 0,
        success: true,
        result:
          scenario === 'mixed-hrm'
            ? ['a', 'b', 'c', 'd', 'e'].map((userid, i) => ({ userid, status: i + 1 }))
            : [{ userid: subject, status: scenario === 'left' ? 2 : 1 }],
      },
    },
  ]
  for (const dept of departmentIds.map(Number)) {
    routes.push(
      {
        path: '/topapi/v2/department/get',
        body: { dept_id: dept },
        response: {
          errcode: 0,
          result: { dept_id: dept, parent_id: dept === 102 ? 101 : 1, name: '部门' + dept },
        },
      },
      {
        path: '/topapi/v2/department/listsub',
        body: { dept_id: dept },
        response: {
          errcode: 0,
          result: dept === 101 ? [{ dept_id: 102, parent_id: 101, name: '部门102' }] : [],
        },
      },
    )
    const user = { userid: subject, active: true, dept_id_list: departments, leader: dept === 101 }
    const list =
      departments.includes(dept) && scenario !== 'left' && scenario !== 'pending' ? [user] : []
    const second = { userid: 'employee-2', active: true, dept_id_list: [103], leader: false }
    if (scenario === 'different-scopes' && dept === 103) {
      list.push(second)
    }
    const path = '/topapi/v2/user/list'
    routes.push({
      path,
      body: { dept_id: dept, cursor: 0, size: 100 },
      response: {
        errcode: 0,
        result: { list, has_more: dept === 101, ...(dept === 101 ? { next_cursor: 27 } : {}) },
      },
    })
    if (dept === 101) {
      routes.push({
        path,
        body: { dept_id: dept, cursor: 27, size: 100 },
        pageTwo: true,
        response: { errcode: 0, result: { list, has_more: false } },
      })
    }
  }
  const scope =
    scenario === 'outside-scope' ? [{ dept_id: 101 }, { dept_id: 102 }] : [{ dept_id: 101 }]
  const list = [
    { userid: subject, ...(scenario === 'unknown-scope' ? {} : { manageScopes: scope }) },
    ...(scenario === 'different-scopes'
      ? [{ userid: 'employee-2', manageScopes: [{ dept_id: 103 }] }]
      : []),
  ]
  routes.push({
    path: '/topapi/role/simplelist',
    body: { role_id: 601, offset: 0, size: 100 },
    response: { errcode: 0, result: { list, hasMore: false } },
  })
  return routes
}

function wecomRoutes(department: number[], scenario?: Scenario): Route[] {
  const routes: Route[] = [
    {
      path: '/cgi-bin/department/simplelist',
      query: { id: '101' },
      response: {
        errcode: 0,
        department_id: [
          { id: 101, parentid: 1 },
          { id: 102, parentid: 101 },
        ],
      },
    },
    {
      path: '/cgi-bin/department/simplelist',
      query: { id: '103' },
      response: { errcode: 0, department_id: [{ id: 103, parentid: 1 }] },
    },
  ]
  for (const dept of departmentIds) {
    const user = {
      userid: subject,
      status: scenario === 'left' ? 5 : 1,
      department,
      is_leader_in_dept:
        scenario === 'wrong-length' ? [] : department.map((item) => Number(item === 101)),
      ...(scenario === 'no-primary' ? {} : { main_department: 101 }),
    }
    routes.push(
      {
        path: '/cgi-bin/department/get',
        query: { id: dept },
        response: {
          errcode: 0,
          department: { id: Number(dept), parentid: dept === '102' ? 101 : 1, name: '部门' + dept },
        },
      },
      {
        path: '/cgi-bin/user/get',
        query: { userid: subject },
        response: { errcode: 0, ...user },
      },
      {
        path: '/cgi-bin/user/list',
        query: { department_id: dept },
        pageTwo: dept === '103',
        response: {
          errcode: 0,
          userlist: scenario !== 'stale' && department.includes(Number(dept)) ? [user] : [],
        },
      },
    )
  }
  routes.push({
    path: '/cgi-bin/tag/get',
    query: { tagid: roleId },
    response: {
      errcode: 0,
      userlist: scenario === 'both-tags' || scenario === 'direct-tag' ? [{ userid: subject }] : [],
      partylist: scenario === 'direct-tag' ? [] : [101],
    },
  })
  return routes
}

function feishuRoutes(department: number[], scenario?: Scenario): Route[] {
  const query = { employee_id_type: 'open_id', department_id_type: 'open_department_id' }
  const fields = [
    'base_info.employee_id',
    'base_info.departments.department_id',
    'base_info.departments.leaders',
    'base_info.active_status',
    'base_info.is_resigned',
    'work_info.staff_status',
  ]
  const routes: Route[] = []
  const employee = {
    base_info: {
      employee_id: subject,
      active_status: 2,
      is_resigned: scenario === 'left',
      departments: department.map((dept) => ({
        department_id: String(dept),
        leaders: dept === 101 ? [{ leader_id: subject, leader_type: 2 }] : [],
      })),
    },
    work_info: { staff_status: scenario === 'left' ? 2 : scenario === 'pending' ? 5 : 1 },
  }
  routes.push({
    path: '/open-apis/directory/v1/departments/mget',
    query,
    body: {
      department_ids: ['101', '103', '102'],
      required_fields: ['department_id', 'parent_department_id', 'name'],
    },
    response: {
      code: 0,
      data: {
        departments: departmentIds.map((department_id) => ({
          department_id,
          name: { default_value: '部门' + department_id },
        })),
      },
    },
  })
  const missing = scenario === 'left' || scenario === 'pending'
  for (const dept of departmentIds) {
    routes.push(
      {
        path: '/open-apis/directory/v1/departments/mget',
        query,
        body: {
          department_ids: [dept],
          required_fields: ['department_id', 'parent_department_id'],
        },
        response: {
          code: 0,
          data: {
            departments: [
              {
                department_id: dept,
                parent_department_id: dept === '102' ? '101' : '0',
                name: { default_value: '部门' + dept },
              },
            ],
          },
        },
      },
      {
        path: '/open-apis/directory/v1/departments/filter',
        query,
        body: {
          filter: {
            conditions: [
              { field: 'parent_department_id', operator: 'eq', value: JSON.stringify(dept) },
            ],
          },
          required_fields: ['department_id', 'parent_department_id'],
          page_request: { page_size: 100, page_token: '' },
        },
        response: {
          code: 0,
          data: {
            departments:
              dept === '101' ? [{ department_id: '102', parent_department_id: '101' }] : [],
            page_response: { has_more: false },
          },
        },
      },
    )
    const employees = !missing && department.includes(Number(dept)) ? [employee] : []
    for (const pageToken of dept === '101' ? ['', 'next'] : ['']) {
      const more = dept === '101' && !pageToken
      routes.push({
        path: '/open-apis/directory/v1/employees/filter',
        query,
        pageTwo: !!pageToken,
        body: {
          filter: {
            conditions: [
              { field: 'work_info.staff_status', operator: 'eq', value: '1' },
              {
                field: 'base_info.departments.department_id',
                operator: 'eq',
                value: JSON.stringify(dept),
              },
            ],
          },
          required_fields: fields,
          page_request: { page_size: 100, page_token: pageToken },
        },
        response: {
          code: 0,
          data: {
            employees,
            page_response: more ? { has_more: true, page_token: 'next' } : { has_more: false },
            ...(scenario === 'abnormal' ? { abnormals: [{ id: subject, row_error: 1000 }] } : {}),
          },
        },
      })
    }
  }
  routes.push({
    path: '/open-apis/directory/v1/employees/mget',
    query,
    body: { employee_ids: ['hidden'], required_fields: fields },
    response: { code: 0, data: { employees: [] } },
  })
  routes.push({
    path: '/open-apis/directory/v1/employees/mget',
    query,
    body: { employee_ids: [subject], required_fields: fields },
    response: { code: 0, data: { employees: [employee] } },
  })
  routes.push({
    path: '/open-apis/contact/v3/functional_roles/601/members',
    query: { user_id_type: 'open_id', department_id_type: 'open_department_id', page_size: '100' },
    response: {
      code: 0,
      data: {
        members: [
          {
            user_id: subject,
            scope_type: scenario === 'unknown-scope' ? 'All' : 'Part',
            department_ids: ['101'],
          },
        ],
        has_more: false,
      },
    },
  })
  return routes
}

export async function withDirectoryFixture<T>(
  platform: DirectoryPlatform,
  phase: Phase,
  run: (input: DirectoryInput, options: DirectoryOptions) => Promise<T>,
  options: FixtureOptions = {},
): Promise<T> {
  const departments =
    options.scenario === 'nested' ? [102, 103] : phase === 'joined' ? [101, 103] : [101]
  const routes = { dingtalk: dingRoutes, feishu: feishuRoutes, wecom: wecomRoutes }[platform](
    departments,
    options.scenario,
  )
  routes.push(exchanges[platform])
  if (platform === 'feishu') {
    const loginScope = scope
      .replace('directory:department:list', 'directory:department:read')
      .replace('directory:employee:list ', '')
    const inspectScope = scope.replace(
      'directory:department:list',
      'directory:department:list directory:department:read',
    )
    for (const extra of [loginScope, inspectScope]) {
      const exchange = exchanges.feishu
      routes.push({
        ...exchange,
        body: { ...exchange.body, scope: extra },
        response: { ...exchange.response, scope: extra },
      })
    }
  }
  const failures: string[] = []
  const server = createServer((request, response) => {
    void text(request)
      .then((raw) => {
        const { pathname, searchParams } = new URL(request.url ?? '', 'http://127.0.0.1')
        const query = Object.fromEntries(searchParams)
        const validToken =
          pathname === exchanges[platform].path
            ? !request.headers.authorization && !query.access_token
            : pathname === '/v1.0/hrm/employees/dimissionInfos'
              ? request.headers['x-acs-dingtalk-access-token'] === token && !query.access_token
              : platform === 'feishu'
                ? request.headers.authorization === `Bearer ${token}`
                : query.access_token === token
        delete query.access_token
        const route = routes.find(
          (item) =>
            item.path === pathname &&
            validToken &&
            request.method === (item.body ? 'POST' : 'GET') &&
            isDeepStrictEqual(query, item.query ?? {}) &&
            isDeepStrictEqual(raw ? JSON.parse(raw) : undefined, item.body),
        )
        if (!route) {
          failures.push(request.method ?? '未知请求')
          response.writeHead(400).end()
          return
        }
        const override = options.intercept?.(route)
        if (!override?.hang) {
          response
            .writeHead(override?.status ?? 200, {
              'Content-Type': 'application/json',
              'Retry-After': '0',
            })
            .end(JSON.stringify(override?.response ?? route.response))
        }
      })
      .catch(() => {
        failures.push(request.method ?? '未知请求')
        response.writeHead(500).end()
      })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new Error('回环服务未取得随机端口')
    }
    const value = await run(
      {
        platform,
        accessToken: token,
        rootDepartmentIds: ['101', '103'],
        roleIds: [roleId],
        trackedSubjectIds: [subject],
      },
      { origin: `http://127.0.0.1:${address.port}` },
    )
    if (failures.length > 0) {
      throw new Error('存在未匹配的通讯录请求')
    }
    return value
  } finally {
    // 先停止接收新连接，避免正在超时的客户端补建空闲连接阻塞关闭。
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }
}
