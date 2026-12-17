import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

import { expect, it } from 'vitest'

import { effectReport } from '../dev/effect-diagnostics.ts'

const cli = resolve('scripts/dev/effect-diagnostics.ts')
const file = { file: 'a.ts', detectedEffect: 'v4', supportedEffect: 'v4' }
const summary = {
  filesChecked: 1,
  totalFiles: 1,
  filesWithoutPlugin: 0,
  errors: 0,
  warnings: 0,
  messages: 0,
}
const empty = { files: [file], summary, diagnostics: [] }
const report = (raw, code = 0, expected = ['a.ts']) =>
  effectReport(raw, code, expected, process.cwd())

it('拒绝工具成功退出但零覆盖、部分跳过、清单漏项、重复或未识别 Effect 4 的报告', () => {
  expect(report(empty)).toMatchObject({ status: 'clean', findings: [] })
  const skipped = { ...summary, filesWithoutPlugin: 1 }
  for (const raw of [
    { summary: { ...skipped, filesChecked: 0 }, diagnostics: [] },
    { ...empty, summary: { ...skipped, totalFiles: 2 } },
    { ...empty, files: [{ ...file, file: 'other.ts' }] },
    { ...empty, files: [{ ...file, detectedEffect: 'unknown' }] },
    { ...empty, files: [{ ...file, supportedEffect: 'v3' }] },
    { ...empty, files: [file, file] },
  ]) {
    expect(report(raw).status).toBe('failed')
  }
  expect(report(empty, 0, ['a.ts', 'b.ts'])).toMatchObject({
    status: 'failed',
    coverage: { expected: 2, filesChecked: 1, missing: ['b.ts'] },
  })
})

it('忽略其他规则的正常报错，拒绝无效明细、计数或退出码', () => {
  const noise = {
    ...empty,
    summary: { ...summary, errors: 1 },
    diagnostics: [
      {
        file: 'a.ts',
        name: 'floatingEffect',
        severity: 'error',
        message: 'test',
        line: 1,
        column: 1,
      },
    ],
  }
  expect(report(noise, 1)).toMatchObject({ status: 'clean', findings: [] })
  const hit = { ...noise.diagnostics[0], name: 'missingEffectContext' }
  expect(report({ ...noise, diagnostics: [hit] }, 1)).toMatchObject({
    status: 'findings',
    findings: [hit],
  })
  expect(() => report(noise)).toThrow('退出码')
  expect(() => report(empty, 1)).toThrow('退出码')
  expect(() => report({ ...noise, diagnostics: [] }, 1)).toThrow('计数')
  expect(() => report({ ...empty, diagnostics: [{}] })).toThrow('格式')
})

function run(cwd, bin) {
  const child = spawnSync(process.execPath, [cli, '--json'], {
    cwd,
    env: { ...process.env, EFFECT_TSGO_BIN: bin },
    encoding: 'utf8',
  })
  return { code: child.status, ...JSON.parse(child.stdout) }
}

it('工具缺失时以 2 退出并给出机器可读原因', () => {
  expect(run(process.cwd(), join(cli, 'missing'))).toMatchObject({
    code: 2,
    status: 'failed',
    coverage: null,
    error: expect.stringContaining('EFFECT_TSGO_BIN'),
  })
})

it.skipIf(!process.env.EFFECT_TSGO_BIN)(
  '真实 @effect/tsgo 逐条检出三个误用，修复后全部消失',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'verluma-effect-'))
    try {
      await mkdir(join(dir, 'node_modules/@effect'), { recursive: true })
      await Promise.all(
        ['typescript', 'effect', 'vitest', '@effect/vitest'].map((pkg) =>
          symlink(
            resolve(pkg === '@effect/vitest' ? 'apps/api/node_modules' : 'node_modules', pkg),
            join(dir, 'node_modules', pkg),
            'junction',
          ),
        ),
      )
      await writeFile(join(dir, 'package.json'), '{"type":"module"}')
      await writeFile(
        join(dir, 'tsconfig.json'),
        '{"compilerOptions":{"strict":true,"module":"NodeNext","types":[]},"files":["probe.test.ts"]}',
      )
      const test = join(dir, 'probe.test.ts')
      const bad = `import { Context, Effect } from 'effect'
import { it } from 'vitest'
class Name extends Context.Service<Name, string>()('Name') {}
Effect.runSync(Effect.gen(function* () { return yield* Name }))
it('probe', () => Effect.void)
export const task = Effect.gen(function* () { yield Effect.succeed(1) })
`
      const good = `import { Context, Effect } from 'effect'
import { it } from '@effect/vitest'
class Name extends Context.Service<Name, string>()('Name') {}
Effect.runSync(Effect.gen(function* () { return yield* Name }).pipe(Effect.provideService(Name, 'name')))
it.effect('probe', () => Effect.void)
export const task = Effect.gen(function* () { yield* Effect.succeed(1) })
`
      const bin = process.env.EFFECT_TSGO_BIN
      await writeFile(test, bad)
      const result = run(dir, bin)
      expect(result).toMatchObject({ code: 1, status: 'findings', coverage: { supported: 1 } })
      expect(result.findings.map(({ name, line }) => [name, line])).toEqual([
        ['missingEffectContext', 4],
        ['floatingEffectInVitest', 5],
        ['missingStarInYieldEffectGen', 6],
      ])
      await writeFile(test, good)
      expect(run(dir, bin)).toMatchObject({
        code: 0,
        status: 'clean',
        findings: [],
        coverage: { supported: 1 },
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
)
