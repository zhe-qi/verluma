import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeAll, describe, expect, it } from 'vitest'

import { buildCedarSchemaJson } from './actions.ts'
import {
  GLOBAL_RESOURCE,
  createAuthzEvaluator,
  loadDefaultAuthzBundle,
  parseAuthzBundle,
  validatePolicySetWithSchema,
  type AuthzEvaluator,
  type AuthzPrincipalSlice,
  type AuthzResourceSlice,
} from './evaluator.ts'
import { runAuthzValidationSensor } from './validate.ts'

describe('@verluma/authz（AWS Cedar WASM 鉴权闭环测试）', () => {
  let evaluator: AuthzEvaluator

  beforeAll(async () => {
    const bundle = await loadDefaultAuthzBundle()
    evaluator = createAuthzEvaluator(bundle)
  })

  it('cedar validate 传感器通过：cedar.schema.json 与 actions.ts 零漂移，且全契约权限点均已登记', async () => {
    const report = await runAuthzValidationSensor()
    expect(report.errors).toEqual([])
    expect(report.ok).toBe(true)
    expect(report.checkedContractRoutes).toBeGreaterThan(10)
  })

  it('静态策略文件混入模板时拒绝加载', () => {
    expect(() =>
      parseAuthzBundle(
        'permit(principal, action, resource); permit(principal == ?principal, action, resource);',
        '',
      ),
    ).toThrow('包含模板')
  })

  it('模板文件混入静态策略时拒绝加载', () => {
    expect(() =>
      parseAuthzBundle(
        '',
        'permit(principal == ?principal, action, resource); forbid(principal, action, resource);',
      ),
    ).toThrow('包含静态策略')
  })

  it('零字节 schema 文件使传感器报告失败', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'verluma-cedar-'))
    try {
      const path = join(dir, 'cedar.schema.json')
      await writeFile(path, '')
      const report = await runAuthzValidationSensor(path)
      expect(report.ok).toBe(false)
      expect(report.errors).toContain('cedar.schema.json 不是合法的 JSON 文件')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('命中允许策略但同时发生策略求值错误时，保留诊断并从单条和批量结果拒绝', () => {
    const guarded = createAuthzEvaluator({
      ...evaluator.bundle,
      staticPolicies: {
        permit_all: 'permit(principal, action, resource);',
        broken_guard: 'forbid(principal, action, resource) when { principal.missing };',
      },
    })
    const principal: AuthzPrincipalSlice = {
      id: 'user',
      dataScope: 'SELF_ONLY',
      isSuperAdmin: false,
      roles: [],
    }
    const result = guarded.isAuthorized({
      principal,
      action: 'dict:read',
      resource: GLOBAL_RESOURCE,
    })
    expect(result).toMatchObject({ decision: 'deny', allowed: false, reason: ['permit_all'] })
    expect(result.errors.join(' ')).toContain('broken_guard')
    expect(
      guarded.evaluateAllowedActions(principal, GLOBAL_RESOURCE, ['dict:read', 'dict:write']),
    ).toEqual([])
  })

  it('超级管理员放行全部动作，但 forbid 底线（禁用账号）绝对优先', () => {
    const superAdmin: AuthzPrincipalSlice = {
      id: 'user-admin',
      isSuperAdmin: true,
      dataScope: 'ALL',
      roles: [],
    }
    const disabledAdmin: AuthzPrincipalSlice = {
      ...superAdmin,
      isDisabled: true,
    }

    const allowNormal = evaluator.isAuthorized({
      principal: superAdmin,
      action: 'param:write',
      resource: GLOBAL_RESOURCE,
    })
    expect(allowNormal.allowed).toBe(true)
    expect(allowNormal.reason).toContain('permit_super_admin')

    // 禁用账号即使为超管也必须被 forbid 拒绝
    const denyDisabled = evaluator.isAuthorized({
      principal: disabledAdmin,
      action: 'param:read',
      resource: GLOBAL_RESOURCE,
    })
    expect(denyDisabled.allowed).toBe(false)
    expect(denyDisabled.reason).toContain('forbid_disabled_user')
  })

  it('AI 使用、受控写操作与治理审计分别授权，禁用后全部拒绝', () => {
    const principal: AuthzPrincipalSlice = {
      id: 'ai-member',
      isSuperAdmin: false,
      isDisabled: false,
      dataScope: 'SELF_ONLY',
      roles: [{ id: 'ai-role', code: 'member', permissions: ['ai:use'] }],
    }
    const actions = ['ai:use', 'ai:mutate', 'ai:audit:read'] as const
    expect(evaluator.evaluateAllowedActions(principal, GLOBAL_RESOURCE, actions)).toEqual([
      'ai:use',
    ])
    const auditor = {
      ...principal,
      roles: [{ id: 'ai-auditor', code: 'auditor', permissions: ['ai:audit:read'] }] as const,
    }
    expect(
      evaluator.evaluateAllowedActions(auditor, GLOBAL_RESOURCE, [...actions, 'audit:read']),
    ).toEqual(['ai:audit:read'])
    expect(
      evaluator.evaluateAllowedActions(
        { ...principal, isDisabled: true },
        GLOBAL_RESOURCE,
        actions,
      ),
    ).toEqual([])
  })

  it('动作级校验走合成资源实体：仅 permit_action_global 命中，缺权限点仍拒绝', () => {
    const member: AuthzPrincipalSlice = {
      id: 'user-member',
      isSuperAdmin: false,
      departmentId: 'dept-rd',
      dataScope: 'SELF_ONLY',
      roles: [
        { id: '0195b4e2-0000-7000-8000-0000000000a4', code: 'member', permissions: ['dict:read'] },
      ],
    }

    const allowed = evaluator.isAuthorized({
      principal: member,
      action: 'dict:read',
      resource: GLOBAL_RESOURCE,
    })
    expect(allowed.allowed).toBe(true)
    expect(allowed.reason).toContain('permit_action_global')
    expect(allowed.reason).not.toContain('permit_rbac_with_data_scope')

    expect(
      evaluator.isAuthorized({ principal: member, action: 'dict:write', resource: GLOBAL_RESOURCE })
        .allowed,
    ).toBe(false)

    // 即使资源 ID 同为 global，但 resourceType 非 "system" 时也必须被 permit_action_global 拒绝
    expect(
      evaluator.isAuthorized({
        principal: member,
        action: 'dict:read',
        resource: { id: 'global', resourceType: 'resource' },
      }).allowed,
    ).toBe(false)
  })

  it('RBAC 权限点求值：具备权限点即放行；非合成资源一律拒绝（行级判定不归 Cedar）', () => {
    const member: AuthzPrincipalSlice = {
      id: 'user-member',
      isSuperAdmin: false,
      departmentId: 'dept-rd',
      dataScope: 'SELF_ONLY',
      roles: [
        {
          id: '0195b4e2-0000-7000-8000-0000000000a1',
          code: 'member',
          permissions: ['resource:read', 'dict:read'],
        },
      ],
    }

    expect(
      evaluator.isAuthorized({
        principal: member,
        action: 'resource:read',
        resource: GLOBAL_RESOURCE,
      }).allowed,
    ).toBe(true)
    expect(
      evaluator.isAuthorized({
        principal: member,
        action: 'resource:write',
        resource: GLOBAL_RESOURCE,
      }).allowed,
    ).toBe(false)

    // 具体资源实例不由 RBAC 策略放行：单行可见性归 `assertDataScopeAccess()`，
    // 实例级共享归 ReBAC Policy Templates，Cedar 对普通实例保持 fail-closed。
    expect(
      evaluator.isAuthorized({
        principal: member,
        action: 'resource:read',
        resource: { id: 'res-1', resourceType: 'resource', ownerId: 'user-member' },
      }).allowed,
    ).toBe(false)

    // 批量求值供 UI 聚合（模型侧保持细粒度权限点）
    expect(
      evaluator.evaluateAllowedActions(member, GLOBAL_RESOURCE, [
        'resource:read',
        'resource:write',
        'param:write',
      ]),
    ).toEqual(['resource:read'])
  })

  it('ReBAC Policy Templates：按实例共享跨部门资源，且写入前严格拦住非法模板与坏策略', () => {
    const opsMember: AuthzPrincipalSlice = {
      id: 'user-ops',
      isSuperAdmin: false,
      departmentId: 'dept-ops',
      dataScope: 'SELF_ONLY',
      roles: [
        {
          id: '0195b4e2-0000-7000-8000-0000000000a3',
          code: 'member',
          permissions: ['resource:read'],
        },
      ],
    }
    const rdPrivateFile: AuthzResourceSlice = {
      id: 'res-rd-1',
      resourceType: 'resource',
      ownerId: 'user-rd',
      departmentId: 'dept-rd',
    }

    const shareLink = {
      id: 'share_link_1',
      templateId: 'share_resource_read',
      principalId: 'user-ops',
      resourceId: 'res-rd-1',
    } as const

    // 写入前校验：合法链接通过，未知模板名、全局保留资源 ID 与重复链接 ID 必须拦截
    expect(evaluator.validateTemplateLinks([shareLink]).valid).toBe(true)
    expect(
      evaluator.validateTemplateLinks([{ ...shareLink, templateId: 'non_existent_template' }])
        .valid,
    ).toBe(false)
    expect(
      evaluator.validateTemplateLinks([{ ...shareLink, resourceId: GLOBAL_RESOURCE.id }]).valid,
    ).toBe(false)
    expect(evaluator.validateTemplateLinks([shareLink, shareLink]).valid).toBe(false)

    // 共享前跨部门拒绝，挂载模板链接后仅允许 resource:read，仍拒绝 resource:write
    expect(
      evaluator.isAuthorized({
        principal: opsMember,
        action: 'resource:read',
        resource: rdPrivateFile,
      }).allowed,
    ).toBe(false)

    const withShareRead = evaluator.isAuthorized({
      principal: opsMember,
      action: 'resource:read',
      resource: rdPrivateFile,
      templateLinks: [shareLink],
    })
    expect(withShareRead.allowed).toBe(true)
    expect(withShareRead.reason).toContain('share_link_1')

    expect(
      evaluator.isAuthorized({
        principal: opsMember,
        action: 'resource:write',
        resource: rdPrivateFile,
        templateLinks: [shareLink],
      }).allowed,
    ).toBe(false)

    // 坏策略拦截：引用未声明动作或语法错误必须被 cedar-wasm 拒绝
    const badActionPolicy = validatePolicySetWithSchema(buildCedarSchemaJson(), {
      staticPolicies: `permit(principal, action == Verluma::Action::"typo:action", resource);`,
    })
    expect(badActionPolicy.valid).toBe(false)
    expect(badActionPolicy.errors.length).toBeGreaterThan(0)

    const badSyntaxPolicy = validatePolicySetWithSchema(buildCedarSchemaJson(), {
      staticPolicies: `permit ( principal == ;`,
    })
    expect(badSyntaxPolicy.valid).toBe(false)
  })

  it('Stateful 预解析槽位：多求值器隔离、角色层级语义完整，且坏策略包仍 fail-closed 返回诊断错误', () => {
    const roleId = '0195b4e2-0000-7000-8000-0000000000f1'
    const roleScopedEvaluator = createAuthzEvaluator({
      schema: buildCedarSchemaJson(),
      staticPolicies: {
        permit_by_role_parent: `permit (
          principal in Verluma::Role::"${roleId}",
          action == Verluma::Action::"dict:read",
          resource == Verluma::Resource::"global"
        );`,
      },
      templates: {},
    })

    const roleMember: AuthzPrincipalSlice = {
      id: 'user-role-parent',
      isSuperAdmin: false,
      dataScope: 'SELF_ONLY',
      roles: [
        { id: roleId, code: 'auditor', permissions: [] },
        // 刻意传重复 role.id，验证去重与父节点层级语义
        { id: roleId, code: 'auditor', permissions: [] },
      ],
    }

    // 自定义求值器命中 Role 层级策略，不影响默认求值器的预解析槽位
    const roleDecision = roleScopedEvaluator.isAuthorized({
      principal: roleMember,
      action: 'dict:read',
      resource: GLOBAL_RESOURCE,
    })
    expect(roleDecision.allowed).toBe(true)
    expect(roleDecision.reason).toContain('permit_by_role_parent')

    const defaultDecision = evaluator.isAuthorized({
      principal: roleMember,
      action: 'dict:read',
      resource: GLOBAL_RESOURCE,
    })
    expect(defaultDecision.allowed).toBe(false)

    // 超过固定槽位上限（8）后旧求值器被 LRU 淘汰时，再次求值应透明重解析且结果一致
    for (let i = 0; i < 10; i++) {
      createAuthzEvaluator({
        schema: buildCedarSchemaJson(),
        staticPolicies: {
          [`dummy_${i}`]: `forbid (principal, action, resource) when { principal.departmentId == "d_${i}" };`,
        },
        templates: {},
      })
    }
    expect(
      roleScopedEvaluator.isAuthorized({
        principal: roleMember,
        action: 'dict:read',
        resource: GLOBAL_RESOURCE,
      }).allowed,
    ).toBe(true)

    // 坏策略包创建求值器不崩溃，求值时回退并严格 fail-closed
    const brokenEvaluator = createAuthzEvaluator({
      schema: buildCedarSchemaJson(),
      staticPolicies: { broken: 'permit ( principal == ;' },
      templates: {},
    })
    const brokenDecision = brokenEvaluator.isAuthorized({
      principal: roleMember,
      action: 'dict:read',
      resource: GLOBAL_RESOURCE,
    })
    expect(brokenDecision.allowed).toBe(false)
    expect(brokenDecision.errors.length).toBeGreaterThan(0)
  })
})
