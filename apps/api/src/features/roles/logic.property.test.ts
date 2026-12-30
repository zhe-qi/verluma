import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { ALL_PERMISSIONS, DataScopeTypeSchema } from '@verluma/contract'

import {
  evaluateSystemRoleUpdate,
  findUnknownPermissions,
  normalizeCustomDepartmentIds,
  toRole,
} from './logic.ts'

const DATA_SCOPES = DataScopeTypeSchema.options

const permissionSet = new Set<string>(ALL_PERMISSIONS)

const instantArbitrary = fc
  .integer({ min: -8_640_000_000_000_000, max: 8_640_000_000_000_000 })
  .map((epochMilliseconds) => Temporal.Instant.fromEpochMilliseconds(epochMilliseconds))

const roleRowArbitrary = fc.record({
  id: fc.uuid(),
  code: fc.string(),
  name: fc.string(),
  description: fc.option(fc.string(), { nil: null }),
  dataScope: fc.constantFrom(...DATA_SCOPES),
  scopeOverrides: fc.array(
    fc.record({
      permission: fc.constantFrom(...ALL_PERMISSIONS),
      dataScope: fc.constantFrom(...DATA_SCOPES),
      customDepartmentIds: fc.array(fc.uuid(), { maxLength: 4 }),
    }),
    { maxLength: 3 },
  ),
  permissions: fc.array(fc.constantFrom(...ALL_PERMISSIONS), { maxLength: 12 }),
  isSystem: fc.boolean(),
  status: fc.constantFrom('active', 'disabled'),
  createdAt: instantArbitrary,
  updatedAt: instantArbitrary,
})

describe('roles logic（property-based）', () => {
  it('内置角色只锁定显式提供的授权字段，包括空权限和空部门列表', async () => {
    await fc.assert(
      fc.property(
        fc.uuid(),
        fc.boolean(),
        fc.boolean(),
        (id, permissionsProvided, departmentsProvided) => {
          const input = {
            id,
            name: '新名称',
            permissions: permissionsProvided ? [] : undefined,
            customDepartmentIds: departmentsProvided ? [] : undefined,
          }
          const fields = [
            ...(permissionsProvided ? ['permissions'] : []),
            ...(departmentsProvided ? ['customDepartmentIds'] : []),
          ]
          expect(evaluateSystemRoleUpdate(true, input)).toEqual(
            fields.length ? { kind: 'immutable_authz_fields', fields } : { kind: 'allow' },
          )
          expect(evaluateSystemRoleUpdate(false, input)).toEqual({ kind: 'allow' })
        },
      ),
    )
  })

  it('toRole 完整投影字段、拼接自定义部门 ID 并把 Temporal 转 ISO 字符串', async () => {
    await fc.assert(
      fc.property(
        roleRowArbitrary,
        fc.array(fc.uuid(), { maxLength: 8 }),
        (row, customDepartmentIds) => {
          expect(toRole({ role: row, customDepartmentIds })).toEqual({
            ...row,
            customDepartmentIds,
            createdAt: row.createdAt.toString(),
            updatedAt: row.updatedAt.toString(),
          })
        },
      ),
    )
  })

  it('findUnknownPermissions 精确筛出未登记权限点且保持原顺序', async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.oneof(fc.constantFrom(...ALL_PERMISSIONS), fc.string()), { maxLength: 20 }),
        (permissions) => {
          expect(findUnknownPermissions(permissions)).toEqual(
            permissions.filter((permission) => !permissionSet.has(permission)),
          )
        },
      ),
    )
  })

  it('自定义范围必须明确选中部门，重复选择只保留首次出现的顺序', () => {
    expect(normalizeCustomDepartmentIds('CUSTOM', undefined)).toEqual({ kind: 'empty' })
    expect(normalizeCustomDepartmentIds('CUSTOM', [])).toEqual({ kind: 'empty' })
    expect(normalizeCustomDepartmentIds('CUSTOM', ['rd', 'ops', 'rd'])).toEqual({
      kind: 'ok',
      departmentIds: ['rd', 'ops'],
    })
    expect(normalizeCustomDepartmentIds('SELF_ONLY', ['rd'])).toEqual({
      kind: 'ok',
      departmentIds: [],
    })
  })

  it('normalizeCustomDepartmentIds 对非 CUSTOM 归零、对 CUSTOM 去重且空集判为 empty', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom(...DATA_SCOPES),
        fc.array(fc.uuid(), { maxLength: 10 }),
        (dataScope, raw) => {
          const result = normalizeCustomDepartmentIds(dataScope, raw)
          const deduped = [...new Set(raw)]
          const expected =
            dataScope !== 'CUSTOM'
              ? { kind: 'ok', departmentIds: [] }
              : deduped.length === 0
                ? { kind: 'empty' }
                : { kind: 'ok', departmentIds: deduped }
          expect(result).toEqual(expected)
        },
      ),
    )
  })
})
