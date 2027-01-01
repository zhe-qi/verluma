import { appendFileSync, writeFileSync } from 'node:fs'
import { relative } from 'node:path'
import process from 'node:process'

// 标题仅在临时目录生成 --test-list，持久报告只记录 ID、位置、状态与耗时。
export default class VerificationReporter {
  onBegin(config, suite) {
    const tests = suite.allTests().map((test) => ({
      id: test.id,
      file: 'apps/admin/e2e/' + relative(config.rootDir, test.location.file).replaceAll('\\', '/'),
      line: test.location.line,
      tags: test.tags,
      project: test.parent.project().name,
      titles: test.titlePath().slice(3),
    }))
    writeFileSync(process.env.VERLUMA_VERIFY_LIST, JSON.stringify(tests))
  }

  onTestEnd(test, result) {
    if (process.env.VERLUMA_VERIFY_RESULTS) {
      appendFileSync(
        process.env.VERLUMA_VERIFY_RESULTS,
        JSON.stringify({
          id: test.id,
          status: result.status,
          durationMs: result.duration,
        }) + '\n',
      )
    }
  }
}
