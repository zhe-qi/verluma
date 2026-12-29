import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import type { AiToolServices } from '#shared/ai-capability-types'
import { defineCrudAi, defineCrudList } from '#shared/ai-crud'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { hasDepartmentScope } from '#testing/module-availability'
import { adminContract, buildOffsetPage } from '@verluma/contract'

const departmentId = hasDepartmentScope ? '0195b4e2-0000-7000-8000-000000000602' : null
const actor = {
  id: '0195b4e2-0000-7000-8000-000000000601',
  departmentId,
  email: null,
  name: '测试',
  isSuperAdmin: false,
  isDisabled: false,
  roles: [
    {
      id: 'dict',
      code: 'dict',
      permissions: ['dict:read', 'dict:write'],
      dataScope: departmentId ? 'CUSTOM' : 'SELF_ONLY',
      scopeOverrides: [{ permission: 'dict:read', dataScope: 'ALL', customDepartmentIds: [] }],
      customDepartmentIds: departmentId ? [departmentId] : [],
    },
  ],
} satisfies AuthenticatedUser

// 测试端口只读取 CurrentActor。若误用真实数据库或网络服务，缺少对应服务会直接失败。
function run<A, E>(program: Effect.Effect<A, E, AiToolServices>) {
  return Effect.runSync(Effect.provideService(program, CurrentActor, actor) as Effect.Effect<A, E>)
}

const id = '0195b4e2-0000-7000-8000-000000000603'
const updatedAt = '2026-01-01T00:00:01.123456Z'
const instant = Temporal.Instant.from(updatedAt)
const fields = { code: 'order.status', name: '预填' }
const values = { code: fields.code, name: '提交' }
const receipt = { fields, id, values, updatedAt, startedAt: '2026-01-01T00:00:00Z' }
const row = {
  id,
  ...values,
  deletedAt: null as Temporal.Instant | null,
  revision: 1,
  createdAt: instant,
  updatedAt: instant,
  createdBy: actor.id,
  updatedBy: actor.id,
  status: 'active',
  privateNote: '内部',
}

const page = {
  pathname: '/system/dicts',
  title: '字典',
  permission: 'dict:read',
  search: ['keyword', 'status'],
  fields: ['id', 'code', 'name'],
} as const

const form = {
  contract: adminContract.dicts.create,
  permission: 'dict:write',
  input: ['code', 'name'],
  identity: ['code'],
  read: () => Effect.succeed(row),
} as const

describe('显式 CRUD 声明', () => {
  it('在查询入口应用单对象和分页契约、默认值、逐行投影与历史重裁', () => {
    const factory = defineCrudAi({
      ...page,
      one: {
        name: 'getType',
        contract: adminContract.dicts.getById,
        input: ['id'],
        execute: (input) => Effect.succeed({ ...row, id: input.id }),
      },
      list: {
        name: 'getTypes',
        contract: adminContract.dicts.list,
        execute(input) {
          expect(input).toEqual({
            keyword: '订单',
            status: 'active',
            page: 1,
            pageSize: 20,
            sortBy: 'sortOrder',
            sortOrder: 'asc',
          })
          return Effect.succeed(buildOffsetPage({ ...input, items: [row], total: 1 }))
        },
      },
    })
    const result = factory()
    expect(result.writeTools).toBeUndefined()
    expect(result.pages?.[0]?.form).toBeUndefined()
    const one = result.readTools![0]!
    const list = result.readTools![1]!
    const visible = { id, ...values }
    expect(one.inputSchema(new Set())).toBeNull()
    expect(one.parse({ id }).requiredReadPermissions).toEqual(['dict:read'])
    expect(() => one.parse({ id, privateNote: '内部' })).toThrow(/privateNote/)
    expect(run(one.parse({ id }).execute())).toEqual(visible)
    expect(
      one.reprojectStoredResult?.({ ...visible, privateNote: '内部' }, new Set(), { id }),
    ).toEqual({
      cardResult: visible,
      modelOutput: { id },
    })
    expect(() => list.parse({ sortOrder: 'desc' })).toThrow(/sortOrder/)
    expect(() => list.parse({ pageSize: 51 })).toThrow(/pageSize/)
    expect(() => list.parse({ keyword: '字'.repeat(101) })).toThrow(/keyword/)
    expect(run(list.parse({ keyword: ' 订单 ', status: 'active' }).execute())).toEqual({
      items: [visible],
      pagination: { page: 1, pageSize: 20, totalPages: 1, total: 1 },
    })
  })

  it('表单复用输入契约，拒绝额外字段，按当前范围和实际人工提交值核验', () => {
    let current: typeof row | null = row
    const factory = defineCrudAi({
      ...page,
      form: {
        ...form,
        read(target, scope) {
          expect(target).toEqual({ id })
          expect(scope).toEqual(
            hasDepartmentScope
              ? { kind: 'DEPT_SET', departmentIds: [actor.departmentId], ownerId: actor.id }
              : { kind: 'SELF', ownerId: actor.id },
          )
          return Effect.succeed(current)
        },
        check: (saved) => saved.status === 'active',
      },
    })
    const capability = factory().pages![0]!.form!
    expect(z.toJSONSchema(capability.schema, { io: 'input' }).additionalProperties).toBe(false)
    expect(run(capability.prepare({ ...fields, name: ' 预填 ' }))).toEqual(fields)
    expect(capability.schema.safeParse({ ...fields, status: 'active' }).success).toBe(false)
    expect(run(capability.verify(receipt))).toBe(true)
    for (const patch of [
      { values: fields },
      { values: { ...values, unlisted: 'x' } },
      { fields: { ...fields, code: 'changed' } },
      { updatedAt: instant.add({ microseconds: 1 }).toString() },
      { startedAt: instant.add({ microseconds: 1 }).toString() },
    ]) {
      expect(run(capability.verify({ ...receipt, ...patch }))).toBe(false)
    }
    for (const patch of [
      { id: actor.id },
      { createdBy: id },
      { updatedBy: id },
      { revision: 2 },
      { deletedAt: instant },
      { createdAt: instant.subtract({ microseconds: 1 }) },
      { status: 'disabled' },
    ]) {
      current = { ...row, ...patch }
      expect(run(capability.verify(receipt))).toBe(false)
    }
    current = null
    expect(run(capability.verify(receipt))).toBe(false)
  })

  it('拒绝错误权限、需身份复验或非只读查询、契约外字段和嵌套投影', () => {
    const execute = () => Effect.succeed(null)
    const list = { name: 'list', contract: adminContract.dicts.list, execute }
    expect(() => defineCrudAi({ ...page, list, fields: undefined })).toThrow(/白名单/)
    expect(() => defineCrudAi({ ...page, list, fields: ['privateNote'] })).toThrow(/privateNote/)
    expect(() => defineCrudAi({ ...page, list, permission: 'role:read' })).toThrow(/权限/)
    expect(() =>
      defineCrudAi({ ...page, list: { ...list, contract: adminContract.dicts.create } }),
    ).toThrow(/权限/)
    expect(() =>
      defineCrudList({
        ...list,
        permission: 'dict:read',
        contract: adminContract.dicts.listItems,
        fields: ['extra'],
        input: ['dictTypeId'],
      }),
    ).toThrow(/标量/)
    expect(() => defineCrudAi({ ...page, form: { ...form, identity: ['status'] } })).toThrow(
      /定位字段/,
    )
    expect(() =>
      defineCrudAi({
        ...page,
        permission: 'role:read',
        form: { ...form, permission: 'role:write', contract: adminContract.roles.create },
      }),
    ).toThrow(/身份复验/)
  })
})
