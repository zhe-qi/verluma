import { describe, expect, it } from 'vitest'

import { resolveActiveModules } from '@verluma/registry-plugin'

import { moduleManifest } from './a2a.module.ts'

describe('A2A 模块清单', () => {
  it('声明 exports 与 dicts 依赖：缺任一依赖时零报错退出注册', () => {
    expect(moduleManifest.deps).toEqual(['exports', 'dicts'])
    expect(resolveActiveModules([moduleManifest], new Set(['a2a', 'exports']))).toEqual([])
    expect(resolveActiveModules([moduleManifest], new Set(['a2a', 'dicts']))).toEqual([])
    expect(resolveActiveModules([moduleManifest], new Set(['a2a', 'exports', 'dicts']))).toEqual([
      moduleManifest,
    ])
  })

  it('只贡献一个 HTTP 插件，不额外声明图层、任务或 MCP 增强', () => {
    expect(moduleManifest.contributes.httpPlugins).toHaveLength(1)
    expect(moduleManifest.contributes).not.toHaveProperty('layers')
    expect(moduleManifest.contributes).not.toHaveProperty('tasks')
    expect(moduleManifest.contributes).not.toHaveProperty('mcpEnhancers')
  })
})
