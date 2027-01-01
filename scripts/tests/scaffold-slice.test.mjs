import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

import { afterEach, beforeEach, expect, it } from 'vitest'

const root = resolve(import.meta.dirname, '../..')
let cwd

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'verluma-slice-'))
  await writeFile(join(cwd, 'package.json'), '{"name":"slice-test","private":true}')
  await mkdir(join(cwd, 'libs/contract/src/domains'), { recursive: true })
  await mkdir(join(cwd, 'apps/api/src/features'), { recursive: true })
  await Promise.all(
    ['libs/contract/src/scopes.ts', '.oxfmtrc.json'].map((file) =>
      copyFile(join(root, file), join(cwd, file)),
    ),
  )
})
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

function slice(...args) {
  return execFileSync(process.execPath, [join(root, 'scripts/dev/scaffold-slice.ts'), ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  })
}

async function installAi() {
  const dir = join(cwd, 'apps/api/src/features/ai')
  await mkdir(dir)
  await writeFile(join(dir, 'module.ts'), "export const moduleManifest = { id: 'ai' }")
}

it('新切片在本地校验路由契约和初始上下文，导出时不重复挂载认证中间件', async () => {
  slice('order-note', '--group', 'sales')
  const router = await readFile(
    join(cwd, 'apps/api/src/features/sales/order-note/router.ts'),
    'utf8',
  )
  expect(router).toContain('type ContractedRouter')
  expect(router).toContain('.use(requireAuthMiddleware)')
  expect(router).toContain('export const adminRouter = {')
  expect(router).toContain(
    '} satisfies ContractedRouter<typeof adminContract.orderNote, AppRouterContext>',
  )
})

it('未安装 AI 时不生成示例，显式请求也不改动人工切片', async () => {
  slice('orders')
  expect(existsSync(join(cwd, 'apps/api/src/features/orders/ai.ts.example'))).toBe(false)
  expect(existsSync(join(cwd, 'apps/api/src/features/orders/agent.ts.example'))).toBe(false)
  expect(() => slice('orders', '--ai', 'order')).toThrow(/未安装内置助手/)
  expect(() => slice('orders', '--agent', 'order')).toThrow(/未安装内置或外部助手/)
})

it('新切片只生成不参与注册的声明，不开放状态跃迁、聊天写入或外部权限', async () => {
  await installAi()
  const dir = join(cwd, 'apps/api/src/features/sales/order-note')
  const args = ['order-note', '--group', 'sales', '--label', '订单备注']
  expect(slice(...args, '--wire', '--dry-run')).toContain('ai.ts.example')
  expect(existsSync(dir)).toBe(false)
  slice(...args)
  expect(existsSync(join(dir, 'ai.ts'))).toBe(false)
  const example = await readFile(join(dir, 'ai.ts.example'), 'utf8')
  expect(example).toContain("pathname: '/sales/order-note'")
  expect(example).toContain("permission: 'order-note:read'")
  expect(example).toContain("fields: ['id', 'code', 'name', 'status', 'revision']")
  expect(example).toContain('contract: adminContract.orderNote.getByCode')
  expect(example).toContain('contract: adminContract.orderNote.list')
  expect(example).toContain('contract: adminContract.orderNote.create')
  expect(example).toContain("input: ['code', 'name']")
  expect(example).not.toMatch(/transition|writeTools|external|execute: create/)
  const agent = await readFile(join(dir, 'agent.ts.example'), 'utf8')
  expect(agent).toContain("required: 'order-note:read'")
  expect(agent).not.toMatch(/transition|external|writeTools/)
  expect(existsSync(join(dir, 'agent.ts'))).toBe(false)
  expect(slice('orders', '--dry-run')).toContain('ai.ts.example')
})

it('只有外部入口时也可生成独立查询示例，须人工审查后逐项发布', async () => {
  const external = join(cwd, 'apps/api/src/features/external')
  const dir = join(cwd, 'apps/api/src/features/orders')
  const domain = join(cwd, 'libs/contract/src/domains/orders')
  await Promise.all([mkdir(external), mkdir(dir), mkdir(domain)])
  await writeFile(join(external, 'module.ts'), "export const moduleManifest = { id: 'external' }")
  const args = ['orders', '--label', '订单', '--agent', 'order']
  expect(() => slice(...args)).toThrow(/仅适用于已有 CRUD/)
  await Promise.all([
    writeFile(join(domain, 'schema.ts'), ''),
    writeFile(join(domain, 'admin.ts'), ''),
    writeFile(join(dir, 'repo.ts'), ''),
    writeFile(join(dir, 'service.ts'), ''),
  ])
  expect(() => slice(...args, '--wire')).toThrow(/只能搭配/)
  expect(slice(...args, '--dry-run')).toContain('agent.ts.example')
  expect(slice(...args)).toContain('默认不对外发布')
  expect((await readdir(dir)).sort()).toEqual(['agent.ts.example', 'repo.ts', 'service.ts'])
  const source = await readFile(join(dir, 'agent.ts.example'), 'utf8')
  expect(source).toContain("name: 'getOrderStatus'")
  expect(source).toContain("name: 'queryOrdersStatus'")
  expect(source).toContain("required: 'order:read'")
  expect(source).toContain('output: { id: fields.id, status: fields.status }')
  expect(source).not.toMatch(/external|writeTools|adminContract/)
  expect(() => slice(...args)).toThrow(/已有 agent.ts/)
  expect(() => slice(...args, '--force')).toThrow(/只能搭配/)
})

it('为已有 CRUD 单独生成声明，拒绝重复、覆盖和隐式接线', async () => {
  await installAi()
  const dir = join(cwd, 'apps/api/src/features/orders')
  const domain = join(cwd, 'libs/contract/src/domains/orders')
  const args = ['orders', '--label', '订单', '--ai', 'order']
  expect(() => slice(...args)).toThrow(/仅适用于已有 CRUD/)
  await mkdir(dir)
  await mkdir(domain)
  await Promise.all([
    writeFile(join(domain, 'schema.ts'), ''),
    writeFile(join(domain, 'admin.ts'), ''),
    writeFile(join(dir, 'repo.ts'), '业务代码'),
    writeFile(join(dir, 'service.ts'), '业务代码'),
  ])
  expect(() => slice(...args, '--wire')).toThrow(/只能搭配/)
  expect(slice(...args, '--dry-run')).not.toContain('service.ts')
  expect(() => slice(...args, '--agent', 'order')).toThrow(/只能搭配/)
  const example = join(dir, 'ai.ts.example')
  expect(existsSync(example)).toBe(false)
  slice(...args)
  expect((await readdir(dir)).sort()).toEqual(['ai.ts.example', 'repo.ts', 'service.ts'])
  expect(await readFile(join(dir, 'service.ts'), 'utf8')).toBe('业务代码')
  const source = await readFile(example, 'utf8')
  expect(source).toContain("permission: 'order:write'")
  expect(source).toContain('read: findOrderRepo')
  expect(source).toContain('execute: listOrders')
  expect(() => slice(...args)).toThrow(/已有 ai.ts/)
  expect(() => slice(...args, '--force')).toThrow(/只能搭配/)
  await rm(example)
  await writeFile(join(dir, 'ai.ts'), '已有声明')
  expect(() => slice(...args)).toThrow(/已有 ai.ts/)
  expect(existsSync(example)).toBe(false)
})
