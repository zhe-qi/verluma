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

it('未安装 AI 时不生成示例，显式请求也不改动人工切片', async () => {
  slice('orders')
  expect(existsSync(join(cwd, 'apps/api/src/features/orders/ai.ts.example'))).toBe(false)
  expect(() => slice('orders', '--ai', 'order')).toThrow(/未安装内置助手/)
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
  expect(slice('orders', '--dry-run')).toContain('ai.ts.example')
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
