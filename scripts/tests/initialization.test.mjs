import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { expect, it } from 'vitest'

import { moduleDeliverables } from '../template/modules.gen.mjs'
import { templateBaseline } from '../upgrade/verluma.ts'
import { checkTarget, expectedInventory, inspectInitialization } from '../verify/initialization.mjs'

const source = resolve(import.meta.dirname, '../..')
const csv = ['imports', 'exports', 'csv']

it('只接受显式且完整的目标，不自动补模块或默认引擎', () => {
  expect(checkTarget([])).toEqual(new Set())
  expect(() => checkTarget(['proposals'])).toThrow(/已知可选模块/)
  expect(() => checkTarget(['constructor'])).toThrow(/已知可选模块/)
  expect(() => checkTarget(['ai', 'ai'])).toThrow(/重复/)
  expect(() => checkTarget(['imports', 'csv'])).toThrow(/exports/)
  expect(() => checkTarget(['imports', 'exports'])).toThrow(/引擎/)
  expect(() => checkTarget(['enterprise-identity'])).toThrow(/departments/)
})

it('单 CSV 保留传输、MCP 和控制导出，排除提案、助手和 Excelize', () => {
  const result = expectedInventory(csv)
  expect(result.modules).toEqual(expect.arrayContaining(['mcp', 'imports', 'exports']))
  expect(result.files).toContain('apps/api/src/shared/controlled-export.ts')
  expect(result.tables).toContain('export_jobs')
  expect(result.tables).not.toContain('proposals')
  expect(result.api).not.toContain('proposals/admin')
  expect(result.dependencies).toContain('apps/api/package.json#fflate')
  expect(result.dependencies).not.toContain('apps/api/package.json#@verluma/excelize')
  expect(result.enums).not.toContain('ai_message_role')
  expect(result.guardExempt).toEqual([])
})

it('不带导出的组织审批仍须交付公告审批、部门授权、核心契约和夹具', () => {
  const { files } = expectedInventory(['approvals', 'departments'])
  expect(files).toEqual(
    expect.arrayContaining([
      'apps/api/src/contract-consistency.test.ts',
      'apps/api/src/features/approvals/adapters.test.ts',
      'apps/api/src/features/departments/user-authz-escalation.test.ts',
      'apps/api/src/testing/approval-adapters-fixture.ts',
      'apps/api/src/testing/department-authz-fixture.ts',
    ]),
  )
  expect(files).not.toContain('apps/api/src/features/approvals/adapters.exports.test.ts')
  expect(files).not.toContain('apps/api/src/contract-consistency.authz.test.ts')
})

it('共享提案按任一助手保留，记忆和引擎依赖分别核对', () => {
  const result = expectedInventory(['ai', 'context-engine'])
  expect(result.tables).toEqual(expect.arrayContaining(['memory_owners', 'proposals']))
  expect(result.forcedRls).toEqual(['rls_opt_in_records'])
  expect(result.guardExempt).toContain('ai_conversations')
  expect(result.dependencies).toContain('apps/api/package.json#saxes')
  expect(result.dependencies).not.toContain('apps/api/package.json#fflate')
  expect(expectedInventory(['external']).tables).toContain('proposals')
  const knowledge = expectedInventory(['context-engine'])
  expect(knowledge.tables).not.toContain('memory_owners')
  expect(knowledge.tables).not.toContain('proposals')
})

it('用完整工程作反例，独立核对锁、路由、迁移、回归和依赖，忽略契约的类型转出', () => {
  const root = mkdtempSync(join(tmpdir(), 'verluma-inventory-'))
  try {
    for (const dir of ['apps', 'libs', '.agents', 'scripts']) {
      symlinkSync(join(source, dir), join(root, dir), 'junction')
    }
    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      readFileSync(join(source, 'pnpm-workspace.yaml')),
    )
    const ids = Object.keys(moduleDeliverables)
    const lock = { ...templateBaseline(source, ids), sourceDirty: false }
    writeFileSync(join(root, 'verluma.lock'), JSON.stringify(lock))
    const pnpm = readFileSync(join(source, 'pnpm-lock.yaml'), 'utf8')
    const importer = join(root, 'pnpm-lock.yaml')
    writeFileSync(importer, pnpm)
    const full = inspectInitialization(root, ids)
    // 源仓的历史会话回退表不能带入新空库。
    expect(full.errors).toEqual([])
    expect(full.differences).toEqual({ tables: { missing: [], unexpected: ['state_sessions'] } })
    const { ok, differences } = inspectInitialization(root, csv)
    expect(ok).toBe(false)
    expect(differences.lockModules.unexpected).toContain('ai')
    expect(differences.modules.unexpected).toContain('proposals')
    expect(differences.tables.unexpected).toContain('proposals')
    expect(differences.forcedRls.unexpected).toContain('enterprise_connectors')
    expect(differences.api.unexpected).toContain('proposals/admin')
    expect(differences.routers.unexpected).toContain('proposals')
    expect(differences.routes.unexpected).toContain('_authenticated/ai-agent')
    expect(differences.paths.unexpected).toContain('_authenticated/ai-agent#/ai-agent')
    expect(differences.catalog.unexpected).toContain('saxes')
    expect(differences.dependencies.unexpected).toContain('apps/api/package.json#saxes')
    expect(differences.files.unexpected).toContain('apps/api/src/features/proposals/service.ts')
    writeFileSync(importer, pnpm.replace(/^ {6}fflate:$/m, '      extra:'))
    const drift = inspectInitialization(root, ids)
    expect(drift.differences.lockDependencies).toEqual({
      missing: ['apps/api/package.json#fflate'],
      unexpected: ['apps/api/package.json#extra'],
    })
    expect(drift.differences.dependencies).toBeUndefined()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
