import process from 'node:process'

import { generate } from 'drizzle-kit/cli'

// explain 只规划 SQL。发现差异和没有差异都可能正常退出，必须区分返回状态。
const result = await generate({ config: 'drizzle.config.ts', explain: true })
if (result.status !== 'no_changes') {
  process.stderr.write(
    result.status === 'ok' || result.status === 'missing_hints'
      ? '数据库结构有尚未生成的变更，请运行 pnpm --filter @verluma/db db:generate 并审查、提交迁移。\n'
      : `检查迁移失败：${JSON.stringify(result.error)}\n`,
  )
  process.exitCode = 1
}
