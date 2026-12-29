import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'

import type { AuthContribution } from '#infra/auth.layer'
import { resolveActiveModules } from '@verluma/registry-plugin'

import {
  combineAuthContributions,
  createModuleRegistry,
  type ModuleManifest,
} from './module-manifest.ts'

describe('模块扩展点', () => {
  const modules = [
    { id: 'gateway', deps: ['a2a'] },
    { id: 'a2a', deps: ['exports', 'dicts'] },
    { id: 'exports' },
  ]
  it('认证扩展共存并隔离路由，重叠路径封闭，禁用的扩展不贡献模型和端点', () => {
    const extension = (id: string): AuthContribution => ({
      plugins: [{ id }],
      schema: {},
      disabledPaths: [],
      discoveryPaths: [],
      protocolPaths: [],
      adapt: (base) => base,
      route: (path) => (path === '/' + id || path === '/shared' ? 'public' : undefined),
    })
    const oauth = { ...extension('oauth2'), verifier: () => async () => null }
    const identity = extension('enterprise')
    const combined = combineAuthContributions([oauth, identity])!
    expect(combined.route('/enterprise')).toBe('public')
    expect(combined.route('/oauth2')).toBe('public')
    expect(combined.route('/shared')).toBe('blocked')
    expect(combined.route('/sign-in/username')).toBeUndefined()
    expect(combined.verifier).toBe(oauth.verifier)
    expect(combineAuthContributions([])).toBeUndefined()
    expect(() => combineAuthContributions([identity, identity])).toThrow('重复注册')
    expect(() =>
      combineAuthContributions([oauth, { ...identity, verifier: oauth.verifier }]),
    ).toThrow('验证器重复注册')
  })
  it('按依赖顺序激活，普通切片可由其目录满足依赖', () => {
    expect(
      resolveActiveModules(modules, new Set(['gateway', 'a2a', 'exports', 'dicts'])).map(
        (m) => m.id,
      ),
    ).toEqual(['exports', 'a2a', 'gateway'])
  })
  it('直接或传递缺少依赖时均跳过', () => {
    expect(resolveActiveModules(modules, new Set(['gateway', 'a2a', 'exports']))).toEqual([
      { id: 'exports' },
    ])
  })
  it('拒绝重复名称、自引用及跨模块循环', () => {
    expect(() => resolveActiveModules([{ id: 'a' }, { id: 'a' }], new Set(['a']))).toThrow(
      '模块重复',
    )
    expect(() => resolveActiveModules([{ id: 'a', deps: ['a'] }], new Set(['a']))).toThrow('a → a')
    expect(() =>
      resolveActiveModules(
        [
          { id: 'a', deps: ['b'] },
          { id: 'b', deps: ['a'] },
        ],
        new Set(['a', 'b']),
      ),
    ).toThrow('a → b → a')
  })
  it.each(['general', 'avatar', 'import_source', 'orders.invoice'] as const)(
    '模块不能注册内部或其他模块的资源用途 %s',
    (purpose) => {
      const download = () => Effect.die('测试中不应签发链接')
      expect(() =>
        createModuleRegistry(
          [
            {
              id: 'contracts',
              contributes: { resourceDownloaders: [{ purpose, download }] },
            },
          ],
          ['contracts'],
        ),
      ).toThrow('无效的资源下载用途')
    },
  )
  it('拒绝同一用途的多个签名器与重复受众过滤器', () => {
    const download = () => Effect.die('测试中不应签发链接')
    const sseNoticeAudience = () => Effect.succeed([])
    const module = {
      id: 'exports',
      contributes: {
        resourceDownloaders: [{ purpose: 'export_artifact', download }],
        sseNoticeAudience,
      },
    } satisfies ModuleManifest
    expect(
      createModuleRegistry([module], ['exports']).resourceDownloaders.get('export_artifact'),
    ).toBe(download)
    expect(() => createModuleRegistry([module, module], ['exports'])).toThrow('资源下载用途重复')
    expect(() =>
      createModuleRegistry(
        [module, { id: 'other', contributes: { sseNoticeAudience } }],
        ['exports', 'other'],
      ),
    ).toThrow('公告受众重复')
  })
})
