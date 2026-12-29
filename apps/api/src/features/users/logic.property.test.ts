import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { DataScopeTypeSchema } from '@verluma/contract'

import {
  buildSoftDeletedIdentity,
  canManageUnassignedDepartmentUser,
  evaluateUserSelfMutation,
  groupRoleBindingsByUser,
  shouldInvalidateAuthzCacheOnUserUpdate,
  toAdminUser,
} from './logic.ts'

const DATA_SCOPES = DataScopeTypeSchema.options

const instantArbitrary = fc
  .integer({ min: -8_640_000_000_000_000, max: 8_640_000_000_000_000 })
  .map((epochMilliseconds) => Temporal.Instant.fromEpochMilliseconds(epochMilliseconds))

const grantFields = {
  departmentId: fc.option(fc.uuid(), { nil: null }),
  source: fc.constant('manual'),
  sourceId: fc.uuid(),
  createdAt: instantArbitrary,
}
const roleBindingArbitrary = fc.record({
  ...grantFields,
  userId: fc.constantFrom('user-a', 'user-b', 'user-c'),
  roleId: fc.uuid(),
  roleCode: fc.string({ maxLength: 20 }),
})

const adminUserSourceArbitrary = fc.record({
  user: fc.record({
    id: fc.uuid(),
    name: fc.string(),
    email: fc.emailAddress(),
    username: fc.string({ minLength: 3, maxLength: 32 }),
    departmentId: fc.option(fc.uuid(), { nil: null }),
    departmentIds: fc.array(fc.uuid()),
    memberships: fc.array(fc.record({ id: fc.uuid(), name: fc.string(), code: fc.string() })),
    status: fc.constantFrom('active', 'disabled'),
    isSuperAdmin: fc.boolean(),
    mustChangePassword: fc.boolean(),
    twoFactorEnabled: fc.boolean(),
    createdAt: instantArbitrary,
    updatedAt: instantArbitrary,
  }),
  departmentCode: fc.option(fc.string(), { nil: null }),
  departmentName: fc.option(fc.string(), { nil: null }),
  roleBindings: fc.array(fc.record({ ...grantFields, roleId: fc.uuid(), roleCode: fc.string() }), {
    maxLength: 10,
  }),
})

const userUpdatePatchArbitrary = fc.record({
  status: fc.option(fc.constantFrom('active', 'disabled'), { nil: undefined }),
  departmentId: fc.option(fc.option(fc.uuid(), { nil: null }), { nil: undefined }),
  name: fc.option(fc.string(), { nil: undefined }),
  email: fc.option(fc.emailAddress(), { nil: undefined }),
})

describe('users logic（property-based）', () => {
  it('toAdminUser 完整投影字段，并保持角色绑定顺序摊平 roleIds / roleCodes', async () => {
    await fc.assert(
      fc.property(adminUserSourceArbitrary, (source) => {
        expect(toAdminUser(source)).toEqual({
          id: source.user.id,
          name: source.user.name,
          email: source.user.email,
          username: source.user.username,
          departmentId: source.user.departmentId,
          departmentIds: source.user.departmentIds,
          memberships: source.user.memberships,
          roleBindings: source.roleBindings.map((binding) => ({
            ...binding,
            createdAt: binding.createdAt.toString(),
          })),
          departmentCode: source.departmentCode,
          departmentName: source.departmentName,
          status: source.user.status,
          isSuperAdmin: source.user.isSuperAdmin,
          mustChangePassword: source.user.mustChangePassword,
          twoFactorEnabled: source.user.twoFactorEnabled,
          roleIds: source.roleBindings.map((binding) => binding.roleId),
          roleCodes: source.roleBindings.map((binding) => binding.roleCode),
          createdAt: source.user.createdAt.toString(),
          updatedAt: source.user.updatedAt.toString(),
        })
      }),
    )
  })

  it('groupRoleBindingsByUser 与朴素顺序分组完全等价', async () => {
    await fc.assert(
      fc.property(fc.array(roleBindingArbitrary, { maxLength: 50 }), (bindings) => {
        const grouped = groupRoleBindingsByUser(bindings)
        const expected = new Map<string, Array<{ roleId: string; roleCode: string }>>()

        for (const binding of bindings) {
          const roles = expected.get(binding.userId) ?? []
          roles.push(binding)
          expected.set(binding.userId, roles)
        }

        expect([...grouped.entries()]).toEqual([...expected.entries()])
      }),
    )
  })

  it('evaluateUserSelfMutation 对非自身操作一律放行，对自身敏感操作保持最小权限', async () => {
    await fc.assert(
      fc.property(
        fc.uuid(),
        fc.uuid(),
        fc.boolean(),
        fc.constantFrom('active', 'disabled'),
        (actorId, targetUserId, isSuperAdmin, nextStatus) => {
          const actor = { id: actorId, isSuperAdmin }
          const isSelf = actorId === targetUserId
          const expectedUpdateStatus =
            isSelf && nextStatus === 'disabled'
              ? { kind: 'deny', why: '禁止停用当前登录账号自身' }
              : { kind: 'allow' }
          const expectedAssignRoles =
            isSelf && !isSuperAdmin
              ? { kind: 'deny', why: '禁止修改当前登录账号自身的角色绑定' }
              : { kind: 'allow' }

          expect(
            evaluateUserSelfMutation(actor, targetUserId, { kind: 'update_status', nextStatus }),
          ).toEqual(expectedUpdateStatus)
          expect(evaluateUserSelfMutation(actor, targetUserId, { kind: 'assign_roles' })).toEqual(
            expectedAssignRoles,
          )
          const expectedResetPassword = isSelf
            ? { kind: 'deny', why: '修改本人密码请使用个人密码修改入口' }
            : { kind: 'allow' }
          expect(evaluateUserSelfMutation(actor, targetUserId, { kind: 'reset_password' })).toEqual(
            expectedResetPassword,
          )
        },
      ),
    )
  })

  it('buildSoftDeletedIdentity 在 UUIDv7 前缀相同但尾段不同时始终生成不同标识', async () => {
    await fc.assert(
      fc.property(
        fc.emailAddress(),
        fc.string({ minLength: 3, maxLength: 32 }),
        fc
          .tuple(
            fc.integer({ min: 0, max: 999_999_999_999 }),
            fc.integer({ min: 0, max: 999_999_999_999 }),
          )
          .filter(([left, right]) => left !== right),
        (email, username, [left, right]) => {
          const prefix = '0195b4e2-0000-7000-8000-'
          const firstId = `${prefix}${String(left).padStart(12, '0')}`
          const secondId = `${prefix}${String(right).padStart(12, '0')}`

          const first = buildSoftDeletedIdentity(email, username, firstId)
          const second = buildSoftDeletedIdentity(email, username, secondId)

          expect(first.email).not.toBe(second.email)
          expect(first.username).not.toBe(second.username)
          expect(first.email?.endsWith(firstId.slice(-12))).toBe(true)
        },
      ),
    )
  })

  it('canManageUnassignedDepartmentUser 等价于超管或 ALL 数据范围', async () => {
    await fc.assert(
      fc.property(fc.boolean(), fc.constantFrom(...DATA_SCOPES), (isSuperAdmin, dataScope) => {
        expect(canManageUnassignedDepartmentUser({ isSuperAdmin, dataScope })).toBe(
          isSuperAdmin || dataScope === 'ALL',
        )
      }),
    )
  })

  it('shouldInvalidateAuthzCacheOnUserUpdate 仅当权限相关字段任一显式出现时为 true', async () => {
    await fc.assert(
      fc.property(userUpdatePatchArbitrary, (patch) => {
        expect(shouldInvalidateAuthzCacheOnUserUpdate(patch)).toBe(
          patch.status !== undefined ||
            patch.departmentId !== undefined ||
            patch.name !== undefined ||
            patch.email !== undefined,
        )
      }),
    )
  })
})
