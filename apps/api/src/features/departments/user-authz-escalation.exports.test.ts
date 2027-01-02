import { assert, it } from '@effect/vitest'
import { Effect, Exit } from 'effect'

import { createExportJob } from '#features/exports/service'
import { extractErrorCode, useDepartmentAuthzFixture } from '#testing/department-authz-fixture'

const { runAsDeptAdmin } = useDepartmentAuthzFixture()

it.effect('禁止部门管理员缺少读取权限时发起参数导出', () =>
  Effect.gen(function* () {
    // 部门管理员仅持有用户和角色等管理权限，不含 param:read。
    const exit = yield* runAsDeptAdmin(
      Effect.exit(createExportJob({ jobType: 'params', format: 'csv' })),
    )
    assert(Exit.isSuccess(exit))
    assert.strictEqual(extractErrorCode(exit.value), 'FORBIDDEN')
  }),
)
