import { expect, it } from 'vitest'
import { z } from 'zod'

import { createFeatureAiCapabilities, crudAiFactories } from '#ai-capabilities'
import {
  createAiCapabilityRegistry,
  type AiCapabilityContribution,
  type AiJson,
} from '#shared/ai-capabilities'
import type { CrudAiSpec } from '#shared/ai-crud'
import { getAccessMeta, getOpenAPIMeta } from '@verluma/contract'

const registry = createAiCapabilityRegistry(createFeatureAiCapabilities())
const factories: readonly ((() => AiCapabilityContribution) & { spec: CrudAiSpec })[] =
  crudAiFactories

it('标准 CRUD 只贡献声明的页面与读工具，不生成聊天写工具', () => {
  expect(factories.flatMap((factory) => factory().writeTools ?? [])).toEqual([])
  for (const factory of factories) {
    const { spec } = factory
    expect(registry.getPage(spec.pathname)).toMatchObject({
      permission: spec.permission,
      title: spec.title,
      search: spec.search,
    })
    expect(factory().readTools?.map((tool) => tool.name)).toEqual(
      [spec.one, spec.list].flatMap((query) => (query ? [query.name] : [])),
    )
  }
})

// 从每个已注册的契约生成边界用例。真实行范围和保存结果仍以业务服务集成测试为准。
for (const { spec } of factories) {
  for (const kind of ['one', 'list'] as const) {
    const query = spec[kind]
    if (!query) {
      continue
    }
    const tool = registry.getReadTool(query.name)!
    it(`${query.name} 只接受已授权的契约参数`, () => {
      expect(getAccessMeta(query.contract)).toMatchObject({
        auth: 'authenticated',
        scope: 'admin',
        permission: spec.permission,
      })
      expect(getOpenAPIMeta(query.contract)?.method).toBe('GET')
      expect(tool.fixedReadPermissions).toEqual([spec.permission])
      expect(tool.inputSchema(new Set())).toBeNull()
      const schema = tool.inputSchema(new Set([spec.permission]))!
      const keys = 'input' in query ? query.input : ['page', 'pageSize', ...(spec.search ?? [])]
      expect(schema.additionalProperties).toBe(false)
      expect(
        Object.keys(z.record(z.string(), z.unknown()).parse(schema.properties)).sort(),
      ).toEqual([...keys].sort())
      expect(() => tool.parse({ __unexpected: true })).toThrow(z.ZodError)
    })

    it(`${query.name} 仅投影声明字段，历史不能补回已删字段`, () => {
      const row = Object.fromEntries(spec.fields!.map((key) => [key, '示例']))
      const raw = { ...row, __private: '内部' }
      const pagination = { page: 1, pageSize: 20, total: 1, totalPages: 1 }
      const result =
        kind === 'one'
          ? raw
          : {
              items: [raw],
              pagination: { ...pagination, __private: 1 },
              nextCursor: '内部',
            }
      const visible = kind === 'one' ? row : { items: [row], pagination }
      const redacted: AiJson = kind === 'one' ? {} : { items: [{}], pagination }
      expect(tool.projectCardResult?.(result)).toEqual(visible)
      expect(tool.projectForModel(result, new Set()).value).toEqual(visible)
      expect(tool.projectForModel(result, new Set(spec.fields)).value).toEqual(redacted)
      expect(tool.reprojectStoredResult?.(result, new Set(), redacted)).toEqual({
        cardResult: visible,
        modelOutput: redacted,
      })
    })
  }
}
for (const { spec, list } of factories.flatMap(({ spec }) =>
  spec.list ? [{ spec, list: spec.list }] : [],
)) {
  it(`${list.name} 使用默认分页且限制最大页长`, () => {
    const tool = registry.getReadTool(list.name)!
    expect(() => tool.parse({ pageSize: 51 })).toThrow(z.ZodError)
    expect(tool.parse({}).requiredReadPermissions).toEqual([spec.permission])
  })
}
for (const { spec, form } of factories.flatMap(({ spec }) =>
  spec.form ? [{ spec, form: spec.form }] : [],
)) {
  it(`${spec.pathname} 预填遵循业务契约和表单白名单，禁止附加字段`, () => {
    const page = registry.getPage(spec.pathname)!
    expect(getAccessMeta(form.contract)).toMatchObject({
      auth: 'authenticated',
      scope: 'admin',
      permission: page.form?.permission,
    })
    const schema = z.toJSONSchema(page.form!.schema, { io: 'input' })
    expect(schema.additionalProperties).toBe(false)
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual([...form.input].sort())
    expect(page.form!.schema.safeParse({ __unexpected: 'x' }).success).toBe(false)
  })
}
