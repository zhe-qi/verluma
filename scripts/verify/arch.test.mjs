import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'

import { expect, it } from 'vitest'

const api = 'apps/api/src/'
const features = api + 'features/'
const infra = api + 'infra/db.layer.ts'
const schema = 'libs/db/src/schema/index.ts'
const logic = features + 'sample/logic.ts'

// 真实的包内别名、Admin 路径和 workspace exports，源码放在隔离目录，不启动数据库。
function run(files, json = true) {
  const cwd = mkdtempSync(join(tmpdir(), 'verluma-arch-'))
  try {
    const write = (path, content) => {
      const file = join(cwd, path)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, content)
    }
    for (const path of [
      'apps/api/package.json',
      'apps/admin/tsconfig.app.json',
      'libs/db/package.json',
    ]) {
      write(path, readFileSync(path))
    }
    mkdirSync(join(cwd, 'apps/api/node_modules/@verluma'), { recursive: true })
    symlinkSync(join(cwd, 'libs/db'), join(cwd, 'apps/api/node_modules/@verluma/db'), 'junction')
    symlinkSync(
      join(process.cwd(), 'node_modules/effect'),
      join(cwd, 'apps/api/node_modules/effect'),
      'junction',
    )
    for (const [path, content] of Object.entries({
      'apps/admin/src/paraglide/messages.js': 'export {}',
      [schema]: 'export const table = {}',
      [infra]: "export { table as db } from '@verluma/db/schema'; export type Db = string",
      [logic]: 'export const foo = 1',
      ...files,
    })) {
      write(path, content)
    }
    return spawnSync(
      process.execPath,
      [join(import.meta.dirname, 'arch.ts'), ...(json ? ['--json'] : [])],
      {
        cwd,
        encoding: 'utf8',
      },
    )
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

it('允许纯函数、擦除的类型、异步回环、仓储和服务使用数据库端口', () => {
  const result = run({
    [logic]: `import type { Db } from '#infra/db.layer'
      export type { Db } from '#infra/db.layer'
      export { plus } from '#shared/math'`,
    [api + 'shared/math.ts']: 'export const plus = (n: number) => n + 1',
    [features + 'sample/repo.ts']:
      "import { db } from '#infra/db.layer'; export const read = () => db",
    [features + 'sample/service.ts']: "import '#infra/db.layer'; export { read } from './repo.ts'",
    [features + 'sample/router.ts']: "import './service.ts'",
    [features + 'sample/logic.test.ts']: "import './not-a-production-file.ts'",
    [api + 'composition/routers.gen.ts']: "export const load = () => import('../http/plugin.ts')",
    [api + 'http/plugin.ts']: "import '#router'",
    'apps/admin/src/index.ts': "import '@/a'; export type T = string",
    'apps/admin/src/a.ts': "import { type T } from './index'; export type Name = T",
  })
  expect(result.status).toBe(0)
  expect(JSON.parse(result.stdout).findings).toEqual([])
})

const wrapper = {
  [logic]: "import { read as run } from '#shared/wrapper'; export const get = () => run()",
  [api + 'shared/wrapper.ts']: "import { db } from '#infra/db.layer'; export const read = () => db",
}

it('允许共享纯工具、跨域纯计算和服务调用，不把端口内部的依赖算给仓储', () => {
  const result = run({
    [logic]: "export * from '#shared/helpers'",
    [api + 'shared/helpers.ts']: `export { basename } from 'node:path'
      export { Option } from 'effect'
      export { round } from '#features/other/logic'`,
    [features + 'other/logic.ts']: 'export const round = Math.round',
    [features + 'sample/service.ts']: "import './repo.ts'; import '#features/other/service'",
    [features + 'sample/repo.ts']:
      "import '#infra/db.layer'; import '../../composition/scope-strategy.gen.ts'",
    [infra]: "import '#infra/env'",
    [api + 'infra/env.ts']: 'export const env = {}',
    [api + 'composition/scope-strategy.gen.ts']: "import '#features/other/service'",
    [features + 'other/service.ts']: "import './repo.ts'",
    [features + 'other/repo.ts']: "import '#infra/db.layer'",
  })
  expect(JSON.parse(result.stdout).findings).toEqual([])
  expect(result.status).toBe(0)
})

it('追踪别名、重命名、重新导出、函数包装、动态导入以及保留运行时加载的内联类型', () => {
  const result = run({
    ...wrapper,
    [features + 'direct/logic.ts']:
      "import { table as renamed } from '@verluma/db/schema'; export const value = renamed",
    [features + 'one/logic.ts']: "export { db } from '../../shared/first.ts'",
    [features + 'nested/group/ai.logic.ts']: "export * from '#shared/second'",
    [api + 'shared/first.ts']: "export { db } from '#infra/db.layer'",
    [api + 'shared/second.ts']: "export * from './first.ts'",
    [features + 'dynamic/logic.ts']: "export const load = () => import('#infra/db.layer')",
    [features + 'service/logic.ts']: "export * from './service.ts'",
    [features + 'service/service.ts']: "export * from './ai.repo.ts'",
    [features + 'service/ai.repo.ts']: 'export const read = () => 0',
    [features + 'helper/logic.ts']: "export * from '#testing/helper'",
    [api + 'testing/helper.ts']: "export * from '#infra/db.layer'",
    [features + 'inline/logic.ts']:
      "import { type Db } from '#infra/db.layer'; export type Name = Db",
    [features + 'builtin/logic.ts']: "export { readFile } from 'node:fs/promises'",
  })
  expect(result.status).toBe(1)
  const { findings } = JSON.parse(result.stdout)
  expect(findings.every((item) => item.rule === 'logic-no-io' && item.advice)).toBe(true)
  expect(findings.map((item) => item.path)).toEqual(
    expect.arrayContaining([
      [logic, api + 'shared/wrapper.ts', infra, schema],
      [features + 'direct/logic.ts', schema],
      [features + 'one/logic.ts', api + 'shared/first.ts', infra],
      [
        features + 'nested/group/ai.logic.ts',
        api + 'shared/second.ts',
        api + 'shared/first.ts',
        infra,
      ],
      [features + 'dynamic/logic.ts', infra],
      [
        features + 'service/logic.ts',
        features + 'service/service.ts',
        features + 'service/ai.repo.ts',
      ],
      [features + 'helper/logic.ts', api + 'testing/helper.ts', infra],
      [features + 'inline/logic.ts', infra],
      [features + 'builtin/logic.ts', 'fs/promises'],
    ]),
  )
})

it('默认按规则、起点和首跳聚合，保留最短路径、改法和完整报告入口', () => {
  const result = run(wrapper, false)
  expect(result.status).toBe(1)
  expect(result.stderr.match(/\[logic-no-io\]/g)).toHaveLength(1)
  expect(result.stderr).toContain(
    [logic, api + 'shared/wrapper.ts', infra].join(' → ') + '（2 条）',
  )
  expect(result.stderr).toContain('import type')
  expect(result.stderr).toContain('pnpm arch --json')
})

it('拦截跨域仓储转发、共享层反向绑定、路由直连、服务反向依赖及仓储间接副作用', () => {
  const result = run({
    [features + 'sample/router.ts']: "import './repo.ts'",
    [features + 'sample/repo.ts']: "import '#infra/db.layer'; import '#shared/session'",
    [api + 'shared/session.ts']: "export * from '#infra/redis.layer'",
    [api + 'infra/redis.layer.ts']: 'export const redis = {}',
    [features + 'nested/other/service.ts']:
      "export * from '#features/sample/repo'; import './bridge.ts'",
    [features + 'nested/other/bridge.ts']: "import '#features/sample/router'",
    [api + 'shared/bad.ts']: "import '#features/sample/router'",
  })
  expect(result.status).toBe(1)
  const { findings } = JSON.parse(result.stdout)
  expect(findings.map((item) => item.rule).sort()).toEqual([
    'private-repo',
    'repo-no-effects',
    'router-no-storage',
    'service-no-router',
    'shared-no-feature-io',
  ])
  expect(findings.find((item) => item.rule === 'repo-no-effects').path).toEqual([
    features + 'sample/repo.ts',
    api + 'shared/session.ts',
    api + 'infra/redis.layer.ts',
  ])
})

it('同步循环即使经过生成文件也失败，保留闭合路径', () => {
  const result = run({
    'apps/admin/src/routeTree.gen.ts': "import '@/a'",
    'apps/admin/src/a.ts': "import './routeTree.gen'",
  })
  expect(result.status).toBe(1)
  const { findings } = JSON.parse(result.stdout)
  expect(findings).toHaveLength(1)
  const [{ rule, path }] = findings
  expect(rule).toBe('no-static-cycle')
  expect(path).toHaveLength(3)
  expect(path[0]).toBe(path.at(-1))
})

it('无法解析的字面量导入单独使检查失败', () => {
  const result = run({ [logic]: "export const load = () => import('#shared/missing')" })
  expect(result.status).toBe(1)
  expect(JSON.parse(result.stdout).findings).toMatchObject([
    { rule: 'no-unresolved', path: [logic, '#shared/missing'] },
  ])
})
