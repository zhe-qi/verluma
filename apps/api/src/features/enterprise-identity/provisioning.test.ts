import { assert, describe, it } from '@effect/vitest'

import { withDirectoryFixture } from '#testing/enterprise-directory-fixture'

import { mapMember } from './logic.ts'
import {
  readDirectory,
  readEnterpriseDirectory,
  type DirectoryMember,
  type DirectorySnapshot,
} from './provisioning.ts'

function incomplete(snapshot: DirectorySnapshot) {
  assert.isFalse(snapshot.complete)
  assert.deepEqual(snapshot.members, [])
  assert.isNotEmpty(snapshot.reason)
  assert.notInclude(JSON.stringify(snapshot), 'fixture-token')
  assert.notInclude(JSON.stringify(snapshot), 'fixture-secret')
}

describe('企业通讯录只读适配器', () => {
  for (const platform of ['dingtalk', 'feishu', 'wecom'] as const) {
    describe(`平台 ${platform}`, () => {
      it('跨页、跨部门去重，兼职退出时主部门负责人和对应角色不变', async () => {
        const member: DirectoryMember = {
          subjectId: 'employee-1',
          status: 'active',
          departmentIds: ['101', '103'],
          primaryId: platform === 'dingtalk' ? null : '101',
          leaderDepartmentIds: ['101'],
          roles: [
            {
              id: '601',
              departmentIds: ['101'],
              ...(platform === 'wecom' ? { viaDepartmentId: '101' } : {}),
            },
          ],
        }
        const calls: string[] = []
        const joined = await withDirectoryFixture(platform, 'joined', readDirectory, {
          intercept(route) {
            if (route.pageTwo) {
              calls.push(route.path)
            }
            return undefined
          },
        })
        assert.lengthOf(calls, 1)
        assert.deepEqual(joined, { complete: true, members: [member] })
        assert.deepEqual(await withDirectoryFixture(platform, 'removed', readDirectory), {
          complete: true,
          members: [{ ...member, departmentIds: ['101'] }],
        })
      })

      it('登录仅反查本人及相关角色，结果与完整同步相同', async () => {
        const calls: string[] = []
        const result = await withDirectoryFixture(
          platform,
          'joined',
          (input, options) => readDirectory({ ...input, loginSubjectId: 'employee-1' }, options),
          {
            intercept({ path }) {
              calls.push(path)
              return undefined
            },
          },
        )
        assert.deepEqual(result, await withDirectoryFixture(platform, 'joined', readDirectory))
        assert.lengthOf(calls, 2)
      })
      it('定向复核沿父链确认根内兼职，跳过无关角色，父级反查失败时不产生快照', async () => {
        const read = (
          input: Parameters<typeof readDirectory>[0],
          options: Parameters<typeof readDirectory>[1],
        ) =>
          readDirectory(
            {
              ...input,
              rootDepartmentIds: ['101'],
              loginSubjectId: 'employee-1',
              loginRules: [{ externalId: '103', externalRoleId: '601' }],
            },
            options,
          )
        const paths: string[] = []
        const found = await withDirectoryFixture(platform, 'joined', read, {
          scenario: 'nested',
          intercept({ path }) {
            paths.push(path)
            return undefined
          },
        })
        assert.deepEqual(found.members[0]?.departmentIds, ['102'])
        assert.lengthOf(paths, 3)
        assert.deepEqual(found.members[0]?.roles, [])
        incomplete(
          await withDirectoryFixture(platform, 'joined', read, {
            scenario: 'nested',
            intercept({ path }) {
              if (path.includes('department')) {
                return { response: {} }
              }
            },
          }),
        )
      })
      it('个人反查响应与指定成员不符时禁止登录', async () => {
        const result = await withDirectoryFixture(
          platform,
          'joined',
          (input, options) => readDirectory({ ...input, loginSubjectId: 'employee-1' }, options),
          {
            intercept({ response }) {
              return {
                response: JSON.parse(JSON.stringify(response).replaceAll('employee-1', 'other')),
              }
            },
          },
        )
        assert.isFalse(result.complete)
        incomplete(result)
      })
      it('组织探测仅返回可见部门的名称，不写入普通同步快照', async () => {
        const result = await withDirectoryFixture(platform, 'joined', (input, options) =>
          readDirectory({ ...input, includeTree: true }, options),
        )
        assert.deepInclude(result.departments ?? [], {
          externalId: '102',
          parentId: '101',
          name: '部门102',
        })
        assert.deepInclude(result.departments ?? [], {
          externalId: '101',
          parentId: null,
          name: '部门101',
        })
      })

      const app = { platform, appId: 'app-01', enterpriseId: 'corp-01' }
      const credentials = { appSecret: 'fixture-secret' }
      it('通过平台的自建应用凭证换取短期令牌，复用时持续校验数据，失效后刷新', async () => {
        let calls = 0
        let invalid = false
        await withDirectoryFixture(
          platform,
          'joined',
          async (input, options) => {
            const read = () =>
              readEnterpriseDirectory(
                app,
                credentials,
                input,
                new AbortController().signal,
                options,
              )
            const first = await read()
            assert.isTrue(first.complete)
            assert.deepEqual(await read(), first)
            assert.strictEqual(calls, 1)
            invalid = true
            incomplete(await read())
            invalid = false
            assert.deepEqual(await read(), first)
            assert.strictEqual(calls, 2)
          },
          {
            intercept({ exchange }) {
              if (exchange) {
                calls += 1
              } else if (invalid) {
                return { status: 401 }
              }
            },
          },
        )
      })

      it('交换凭证失败时不读取成员，配置和凭证均不出现在失败结果中', async () => {
        const calls: string[] = []
        const snapshot = await withDirectoryFixture(
          platform,
          'joined',
          (input, options) =>
            readEnterpriseDirectory(app, credentials, input, new AbortController().signal, options),
          {
            intercept({ path }) {
              calls.push(path)
              return { response: { code: 401, errcode: 401, errmsg: 'fixture-secret' } }
            },
          },
        )
        incomplete(snapshot)
        assert.lengthOf(calls, 1)
      })

      it('凭证过期时不重试，不回显令牌和上游报错文本', async () => {
        let count = 0
        incomplete(
          await withDirectoryFixture(platform, 'joined', readDirectory, {
            intercept() {
              count += 1
              return {
                response:
                  platform === 'feishu'
                    ? { code: 99991663, msg: 'fixture-token' }
                    : { errcode: 40014, errmsg: 'fixture-token' },
              }
            },
          }),
        )
        assert.strictEqual(count, 1)
      })

      it('后续页限流最多重试一次，舍弃残批，下一轮可重新同步', async () => {
        let attempts = 0
        incomplete(
          await withDirectoryFixture(platform, 'joined', readDirectory, {
            intercept({ pageTwo }) {
              if (pageTwo) {
                attempts += 1
                return { status: 429 }
              }
            },
          }),
        )
        assert.strictEqual(attempts, 2)
        assert.isTrue((await withDirectoryFixture(platform, 'joined', readDirectory)).complete)
      })

      it('后续页超时不返回前面的数据', async () => {
        let hang = false
        incomplete(
          await withDirectoryFixture(
            platform,
            'joined',
            (input, options) => readDirectory(input, { ...options, timeoutMs: 350 }),
            {
              intercept({ pageTwo }) {
                if (pageTwo) {
                  hang = true
                  return { hang: true }
                }
              },
            },
          ),
        )
        assert.isTrue(hang)
      })
    })
  }

  it('飞书返回未经请求的写权限时拒绝使用令牌', async () => {
    const result = await withDirectoryFixture(
      'feishu',
      'joined',
      (input, options) =>
        readEnterpriseDirectory(
          { platform: 'feishu', appId: 'app-01', enterpriseId: 'corp-01' },
          { appSecret: 'fixture-secret' },
          input,
          new AbortController().signal,
          options,
        ),
      {
        intercept({ exchange, response }) {
          if (exchange) {
            return { response: { ...response, scope: 'contact:functional_role' } }
          }
        },
      },
    )
    assert.strictEqual(result.reason, '企业应用凭证换取失败')
    incomplete(result)
  })

  it('企业微信任职声明和部门成员列表不一致时暂停同步', async () => {
    const result = await withDirectoryFixture('wecom', 'joined', readDirectory, {
      intercept({ pageTwo }) {
        if (pageTwo) {
          return { response: { errcode: 0, userlist: [] } }
        }
      },
    })
    assert.strictEqual(result.reason, '通讯录数据缺失或前后不一致')
    incomplete(result)
  })

  it('钉钉同角色不同成员各自保留管理范围', async () => {
    const result = await withDirectoryFixture('dingtalk', 'joined', readDirectory, {
      scenario: 'different-scopes',
    })
    assert.deepEqual(
      result.members.map(({ subjectId, roles }) => [subjectId, roles]),
      [
        ['employee-1', [{ id: '601', departmentIds: ['101'] }]],
        ['employee-2', [{ id: '601', departmentIds: ['103'] }]],
      ],
    )
  })

  it('钉钉和飞书的重复游标都会终止读取', async () => {
    const ding = await withDirectoryFixture('dingtalk', 'joined', readDirectory, {
      intercept({ pageTwo }) {
        if (pageTwo) {
          return { response: { errcode: 0, result: { list: [], has_more: true, next_cursor: 27 } } }
        }
      },
    })
    const feishu = await withDirectoryFixture('feishu', 'joined', readDirectory, {
      intercept({ pageTwo }) {
        if (pageTwo) {
          return {
            response: {
              code: 0,
              data: { employees: [], page_response: { has_more: true, page_token: 'next' } },
            },
          }
        }
      },
    })
    for (const result of [ding, feishu]) {
      incomplete(result)
      assert.include(result.reason, '游标重复')
    }
  })

  it('单人管理范围格式无效仅暂停对应条目，保留同角色其他成员的范围', async () => {
    const result = await withDirectoryFixture('dingtalk', 'joined', readDirectory, {
      scenario: 'different-scopes',
      intercept({ path }) {
        if (path === '/topapi/role/simplelist') {
          return {
            response: {
              errcode: 0,
              result: {
                hasMore: false,
                list: [
                  {
                    userid: 'employee-1',
                    manageScopes: [{ dept_id: 101 }, { dept_id: '无法识别' }],
                  },
                  { userid: 'employee-2', manageScopes: [{ dept_id: 103 }] },
                ],
              },
            },
          }
        }
      },
    })
    assert.isTrue(result.complete)
    assert.deepEqual(
      result.members.map(({ subjectId, roles }) => [subjectId, roles]),
      [
        ['employee-1', [{ id: '601', departmentIds: null }]],
        ['employee-2', [{ id: '601', departmentIds: ['103'] }]],
      ],
    )
  })

  it('未设置、超出任职和全量管理范围均暂停该条角色', async () => {
    const ding = await withDirectoryFixture('dingtalk', 'joined', readDirectory, {
      scenario: 'unknown-scope',
    })
    const partial = await withDirectoryFixture('dingtalk', 'joined', readDirectory, {
      scenario: 'outside-scope',
    })
    const feishu = await withDirectoryFixture('feishu', 'joined', readDirectory, {
      scenario: 'unknown-scope',
    })
    for (const result of [ding, partial, feishu]) {
      assert.isTrue(result.complete)
      assert.deepEqual(result.members[0]?.roles, [{ id: '601', departmentIds: null }])
    }
  })

  it('钉钉仅对已跟踪且不再可见的成员按需查询人事状态，待离职与未授权不会被认定离职', async () => {
    const hr = (
      input: Parameters<typeof readDirectory>[0],
      options: Parameters<typeof readDirectory>[1],
    ) => readDirectory({ ...input, dingtalkHrm: true }, options)
    const left = await withDirectoryFixture('dingtalk', 'joined', hr, { scenario: 'left' })
    assert.strictEqual(left.members[0]?.status, 'left')
    const pending = await withDirectoryFixture('dingtalk', 'joined', hr, { scenario: 'pending' })
    assert.strictEqual(pending.members[0]?.status, 'out_of_scope')
    const noHrm = await withDirectoryFixture('dingtalk', 'joined', readDirectory, {
      scenario: 'left',
    })
    assert.strictEqual(noHrm.members[0]?.status, 'out_of_scope')
    incomplete(
      await withDirectoryFixture('dingtalk', 'joined', hr, {
        scenario: 'left',
        intercept({ path }) {
          if (path.endsWith('listdimission')) {
            return {
              response: { errcode: 0, success: true, result: [{ userid: 'other', status: 2 }] },
            }
          }
        },
      }),
    )
  })

  it('钉钉人事旧接口仅状态 2 证明离职，未知值阻断快照', async () => {
    const lookup = (status: number) =>
      withDirectoryFixture(
        'dingtalk',
        'joined',
        (input, options) => readDirectory({ ...input, dingtalkHrm: true }, options),
        {
          scenario: 'pending',
          intercept({ path }) {
            if (path.endsWith('listdimission')) {
              return {
                response: { errcode: 0, success: true, result: [{ userid: 'employee-1', status }] },
              }
            }
          },
        },
      )
    const statuses = await Promise.all([1, 2, 3, 4, 5, 6].map(lookup))
    assert.deepEqual(
      statuses.map((s) => s.members[0]?.status),
      ['out_of_scope', 'left', 'out_of_scope', 'out_of_scope', 'out_of_scope', undefined],
    )
    incomplete(statuses[5]!)
    const mixed = await withDirectoryFixture(
      'dingtalk',
      'joined',
      (input, options) =>
        readDirectory(
          { ...input, dingtalkHrm: true, trackedSubjectIds: ['a', 'b', 'c', 'd', 'e'] },
          options,
        ),
      { scenario: 'mixed-hrm' },
    )
    assert.isTrue(mixed.complete)
    assert.deepEqual(
      mixed.members.filter((m) => m.status === 'left').map((m) => m.subjectId),
      ['b'],
    )
    assert.deepEqual(
      mixed.members.filter((m) => m.status === 'out_of_scope').map((m) => m.subjectId),
      ['a', 'c', 'd', 'e'],
    )
  })

  it('钉钉新版智能人事使用请求头和用户标识数组核对离职', async () => {
    const result = await withDirectoryFixture(
      'dingtalk',
      'joined',
      (input, options) => readDirectory({ ...input, dingtalkHrm: 'v1' }, options),
      { scenario: 'pending' },
    )
    assert.strictEqual(result.members[0]?.status, 'left')
  })

  it('飞书首次无跟踪记录也要求补查权限，缺少时不能启用', async () => {
    const app = { platform: 'feishu' as const, appId: 'app-01', enterpriseId: 'corp-01' }
    const first = (
      input: Parameters<typeof readDirectory>[0],
      options: Parameters<typeof readDirectory>[1],
    ) =>
      readEnterpriseDirectory(
        app,
        { appSecret: 'fixture-secret' },
        { ...input, trackedSubjectIds: [] },
        new AbortController().signal,
        options,
      )
    assert.isTrue((await withDirectoryFixture('feishu', 'joined', first)).complete)
    incomplete(
      await withDirectoryFixture('feishu', 'joined', first, {
        intercept({ exchange, response }) {
          if (exchange && 'scope' in response && typeof response.scope === 'string') {
            return {
              response: {
                ...response,
                scope: response.scope.replace('directory:employee:read ', ''),
              },
            }
          }
        },
      }),
    )
  })

  it('飞书单行权限撤回不推断为离职，可独立核对其他员工，字段和服务异常仍阻断', async () => {
    const check = (abnormal: object) =>
      withDirectoryFixture(
        'feishu',
        'joined',
        (input, options) =>
          readDirectory({ ...input, trackedSubjectIds: ['employee-1', 'hidden'] }, options),
        {
          intercept({ path }) {
            if (path.endsWith('employees/mget')) {
              return {
                response: {
                  code: 0,
                  data: { employees: [], abnormals: [{ id: 'hidden', ...abnormal }] },
                },
              }
            }
          },
        },
      )
    const row = await check({ row_error: 1000 })
    assert.isFalse(row.complete)
    assert.deepEqual(row.unavailableSubjectIds, ['hidden'])
    assert.deepEqual(
      row.members.map((m) => m.subjectId),
      ['employee-1'],
    )
    incomplete(await check({ row_error: 0, field_errors: { status: 1000 } }))
    incomplete(await check({ row_error: 0, field_errors: { status: 2000 } }))
    incomplete(await check({ row_error: 1000, id: 'other' }))
  })

  it('飞书登录强制个人与部门详情权限，组织探测缺详情权限时仅显示部门标识', async () => {
    const app = { platform: 'feishu' as const, appId: 'app-01', enterpriseId: 'corp-01' }
    const credentials = { appSecret: 'fixture-secret' }
    let denied = false
    await withDirectoryFixture(
      'feishu',
      'joined',
      async (input, options) => {
        const fetchMember = () =>
          readEnterpriseDirectory(
            app,
            credentials,
            { ...input, loginSubjectId: 'employee-1' },
            new AbortController().signal,
            options,
          )
        denied = true
        const failed = await fetchMember()
        incomplete(failed)
        const tree = await readEnterpriseDirectory(
          app,
          credentials,
          { ...input, includeTree: true },
          new AbortController().signal,
          options,
        )
        assert.isTrue(tree.complete)
        assert.deepInclude(tree.departments ?? [], { externalId: '102', parentId: '101' })
        denied = false
        assert.strictEqual((await fetchMember()).members[0]?.subjectId, 'employee-1')
        const named = await readEnterpriseDirectory(
          app,
          credentials,
          { ...input, includeTree: true },
          new AbortController().signal,
          options,
        )
        assert.deepInclude(named.departments ?? [], {
          externalId: '102',
          parentId: '101',
          name: '部门102',
        })
      },
      {
        intercept({ exchange, body }) {
          if (exchange && denied && JSON.stringify(body).includes('directory:department:read')) {
            return { response: { code: 403 } }
          }
        },
      },
    )
  })

  it('飞书用同一标识补查待离职和离职，列级权限异常中断批次', async () => {
    const pending = await withDirectoryFixture('feishu', 'joined', readDirectory, {
      scenario: 'pending',
    })
    assert.deepEqual(pending, await withDirectoryFixture('feishu', 'joined', readDirectory))
    const left = await withDirectoryFixture('feishu', 'joined', readDirectory, { scenario: 'left' })
    assert.deepEqual(left.members, [
      {
        subjectId: 'employee-1',
        status: 'left',
        primaryId: null,
        departmentIds: [],
        leaderDepartmentIds: [],
        roles: [],
      },
    ])
    incomplete(
      await withDirectoryFixture('feishu', 'joined', readDirectory, { scenario: 'abnormal' }),
    )
  })

  it('企业微信不推断主部门，成员与负责人下标错位时无法形成完整快照', async () => {
    const hidden = await withDirectoryFixture('wecom', 'joined', readDirectory, {
      scenario: 'no-primary',
    })
    assert.isNull(hidden.members[0]?.primaryId)
    incomplete(
      await withDirectoryFixture('wecom', 'joined', readDirectory, { scenario: 'wrong-length' }),
    )
  })

  it('企业微信标签保留两种独立来源，撤掉其中任一种均不扩大范围', async () => {
    const both = await withDirectoryFixture('wecom', 'joined', readDirectory, {
      scenario: 'both-tags',
    })
    const onlyUser = await withDirectoryFixture('wecom', 'joined', readDirectory, {
      scenario: 'direct-tag',
    })
    const onlyDept = await withDirectoryFixture('wecom', 'joined', readDirectory)
    const direct = { id: '601', departmentIds: null }
    const department = { id: '601', departmentIds: ['101'], viaDepartmentId: '101' }
    assert.deepEqual(both.members[0]?.roles, [direct, department])
    assert.deepEqual(onlyUser.members[0]?.roles, [direct])
    assert.deepEqual(onlyDept.members[0]?.roles, [department])
  })

  it('企业微信直接标签不能代替部门证据，同部门重复命中不阻断登录核验', async () => {
    const authorize = async (scenario?: 'direct-tag' | 'both-tags') => {
      const result = await withDirectoryFixture(
        'wecom',
        'joined',
        (input, options) => readDirectory({ ...input, loginSubjectId: 'employee-1' }, options),
        { scenario },
      )
      assert.isTrue(result.complete)
      return mapMember('source', result.members[0]!, {
        departments: [
          { externalId: '101', departmentId: 'a' },
          { externalId: '103', departmentId: 'b' },
        ],
        roots: ['101', '103'],
        links: [],
        primaryOverrides: [],
        allowCreate: false,
        rules: ['101', '103'].map((externalId) => ({
          id: externalId,
          kind: 'role',
          roleId: 'reader',
          externalId,
          externalRoleId: '601',
        })),
      })
    }
    const both = await authorize('both-tags')
    const onlyDept = await authorize()
    const onlyUser = await authorize('direct-tag')
    assert.deepEqual(both.grants, onlyDept.grants)
    assert.deepEqual(both.unresolved, ['103'])
    assert.deepEqual(onlyDept.unresolved, [])
    assert.deepEqual(onlyUser.unresolved, ['101', '103'])
    assert.deepEqual(onlyUser.grants, [])
  })

  it('企业微信的范围缩小与退出企业分别处理', async () => {
    const stale = await withDirectoryFixture('wecom', 'joined', readDirectory, {
      scenario: 'stale',
    })
    const left = await withDirectoryFixture('wecom', 'joined', readDirectory, { scenario: 'left' })
    assert.strictEqual(stale.members[0]?.status, 'out_of_scope')
    assert.strictEqual(left.members[0]?.status, 'left')
    for (const result of [stale, left]) {
      assert.deepEqual(result.members[0]?.roles, [])
      assert.deepEqual(result.members[0]?.departmentIds, [])
    }
  })

  it('仅允许随机端口回环测试地址，空同步范围和主动中断均不返回快照', async () => {
    await withDirectoryFixture('dingtalk', 'joined', async (input, options) => {
      const invalid = await readDirectory(input, { origin: `${options.origin}/proxy` })
      assert.include(invalid.reason, '请求地址无效')
      incomplete(invalid)
      incomplete(await readDirectory({ ...input, rootDepartmentIds: [] }, options))
      incomplete(await readDirectory(input, { ...options, signal: AbortSignal.abort() }))
    })
  })
})
