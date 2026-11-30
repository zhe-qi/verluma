import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

it('项目 lint 拦截静默吞错和原样重抛，允许恢复、诊断和有理由的单行例外', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-catch-'))
  const file = join(dir, 'callbacks.mjs')
  const emptyCatch = 'verluma(no-empty-catch)'
  const examples = [
    ['try { run() } catch {}', emptyCatch],
    ['try { run() } catch { /* 忽略 */ }', emptyCatch],
    ['try { run() } catch { return }', emptyCatch],
    ['promise.catch(() => {})', emptyCatch],
    ['promise.catch(() => undefined)', emptyCatch],
    ["promise['catch'](function () { return undefined })", emptyCatch],
    ['promise?.catch(() => void 0)', emptyCatch],
    ['try { run() } catch (error) { throw error }', 'eslint(no-useless-catch)'],
    ['try { run() } catch { return undefined }'],
    ['try { run() } catch (error) { report(error) }'],
    ['promise.catch(() => fallback)'],
    ['promise.catch((error) => void report(error))'],
    ['promise[method](() => undefined)'],
    ['// oxlint-disable-next-line verluma/no-empty-catch -- 上层另行观察同一个 Promise。'],
    ['promise.catch(() => undefined)'],
  ]
  try {
    await writeFile(
      file,
      [
        'export function probe(run, report, promise, fallback, method) {',
        ...examples.map(([code]) => code),
        '}',
      ].join('\n'),
    )
    const cli = fileURLToPath(new URL('./bin/oxlint', import.meta.resolve('oxlint/package.json')))
    const result = spawnSync(process.execPath, [cli, '-c', '.oxlintrc.json', '-f', 'json', file], {
      cwd: dirname(import.meta.dirname),
      encoding: 'utf8',
    })
    expect(result.status).toBe(1)
    const { diagnostics } = JSON.parse(result.stdout)
    const actual = diagnostics.map(({ labels, code, severity }) => [
      labels[0].span.line,
      code,
      severity,
    ])
    expect(actual.sort(([a], [b]) => a - b)).toEqual(
      examples.flatMap(([, rule], index) => (rule ? [[index + 2, rule, 'error']] : [])),
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
