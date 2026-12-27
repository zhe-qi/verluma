import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

import { createVitest } from 'vitest/node'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { baseline: { type: 'boolean' }, 'lazy-messages': { type: 'boolean' } },
})
if (positionals.length === 0) {
  throw new Error(
    '用法：node scripts/experiments/pglite-trial.ts [--baseline] [--lazy-messages] <测试路径...>',
  )
}

async function prepareMessages() {
  const { prepareAdminMessages } = await import('../../apps/admin/vitest.setup.ts')
  await prepareAdminMessages()
  console.log('已按需编译管理台消息')
}

const lazy = values['lazy-messages']
let messages: Promise<void> | undefined
const vitest = await createVitest(
  { watch: false, run: true },
  {
    plugins: [
      lazy && {
        name: 'verluma-trial-messages',
        enforce: 'pre',
        async resolveId(id) {
          if (id.includes('/paraglide/')) {
            await (messages ??= prepareMessages())
          }
        },
      },
    ],
  },
)
try {
  const files = await vitest.getRelevantTestSpecifications(positionals)
  // 保守识别直接使用标准夹具的文件。间接使用者未命中时仍可走原初始化路径。
  const uses = await Promise.all(
    files.map(async ({ moduleId }) =>
      (await readFile(moduleId, 'utf8')).includes('createPgliteTestHarness('),
    ),
  )
  const count = uses.filter(Boolean).length
  console.log(`workers=${vitest.config.maxWorkers} 直接使用 PGlite 的文件数=${count}`)
  if (lazy) {
    vitest.provide('lazyAdminMessagesTrial', true)
  }
  await using dir =
    !values.baseline && count > 1
      ? await mkdtempDisposable(join(tmpdir(), 'verluma-pglite-'))
      : undefined
  if (dir) {
    const { createPgliteTemplate } =
      await import('../../apps/api/src/testing/pglite-harness-template.ts')
    const path = join(dir.path, 'template.tar')
    const template = await createPgliteTemplate()
    await writeFile(path, template.stream(), { flag: 'wx', mode: 0o400 })
    vitest.provide('pgliteTrialSnapshot', path)
    console.log(`已共享本次空库快照，${template.size} 字节`)
  }
  await vitest.start(positionals)
} finally {
  await vitest.close()
}
