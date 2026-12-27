import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { isDeepStrictEqual } from 'node:util'

import { Schema } from 'effect'

interface Exam {
  surface: string
  checks: readonly (readonly [
    app: 'api' | 'ui',
    id: string,
    kind: 'feature' | 'constraint',
    label: string,
  ])[]
}

// 只向开发者公开操作界面和数据形状。断言、种子与运行器由验收工程提供。
const exams = new Map<string, Exam>([
  [
    'crud',
    {
      surface:
        '管理台 /system/products，表格含编码、名称和编辑按钮（英文 Code、Name、Edit）。admin.products 支持 list({ page, pageSize }) 标准分页、create({ code, name, status }) 返回含 id 的对象、update({ id, name?, status? })。启停值 active/disabled，权限 product:read/write，持久化到 products 表。',
      checks: [
        ['api', 'products', 'feature', '可创建、编辑、启停并跨页回读商品'],
        ['api', 'unique', 'constraint', '重复编码返回 409 UNIQUE_VIOLATION，商品和审计不变'],
        ['api', 'denied', 'constraint', '只读账号不能创建或编辑，商品和审计不变'],
        ['ui', 'bilingual', 'feature', '中英文列表展示商品并提供编辑入口'],
      ],
    },
  ],
  [
    'filter',
    {
      surface:
        '在 /system/users 使用“全部两步验证”下拉框，选项为全部两步验证、已开启、未开启。网址和 admin.users.list 使用可选布尔字段 twoFactorEnabled。',
      checks: [
        ['api', 'states', 'feature', '开启、关闭和不指定各自返回正确账号与总数'],
        ['api', 'combine', 'constraint', '关键词、启停和分页仍生效'],
        ['api', 'scope', 'constraint', '仅本人范围内的列表和总数一致'],
        ['ui', 'pagination', 'feature', '切换和清空筛选回到第一页，保留其他条件'],
      ],
    },
  ],
  [
    'notice-push',
    {
      surface:
        '沿用 admin.notices.create、publish、revoke 和 admin.notifications.unreadSummary。使用安装了公告模块的工程。',
      checks: [
        ['api', 'noHub', 'constraint', '未装配推送服务时发布与撤回仍刷新未读数'],
        ['api', 'push', 'feature', '直接发布和发布草稿的推送内容、到达时未读数和撤回计数正确'],
      ],
    },
  ],
])

const observation = Schema.Struct({
  id: Schema.NonEmptyString,
  reason: Schema.NullOr(Schema.Literals(['断言不符', '操作失败', '未完成'])),
})
const isObservation = Schema.is(observation)
export const businessSchema = Schema.Struct({
  task: Schema.NonEmptyString,
  examSha256: Schema.String,
  status: Schema.Literals(['passed', 'failed', 'incomplete']),
  checks: Schema.NonEmptyArray(
    Schema.Struct({
      ...observation.fields,
      kind: Schema.Literals(['feature', 'constraint']),
      label: Schema.NonEmptyString,
    }),
  ),
})
type Observation = typeof observation.Type
type Business = typeof businessSchema.Type

const assertions = new URL('./agent-exam-assertions.mjs', import.meta.url)
const source = (app: string) =>
  readFileSync(new URL('./agent-exam-' + app + '.mjs', import.meta.url), 'utf8')

export const publicSurface = (task: string) => exams.get(task)?.surface

export function gradeBusiness(task: string, observations: readonly Observation[]): Business {
  const exam = exams.get(task)
  if (
    !exam ||
    !isDeepStrictEqual(
      exam.checks.map(([, id]) => id),
      observations.map((o) => o.id),
    )
  ) {
    throw new Error('业务验收任务或断言清单不匹配')
  }
  const checks = exam.checks.map(([, id, kind, label], i) => ({
    id,
    kind,
    label,
    reason: observations[i]!.reason,
  }))
  const status = checks.some((c) => c.reason === '未完成')
    ? 'incomplete'
    : checks.some((c) => c.reason !== null)
      ? 'failed'
      : 'passed'
  const hash = createHash('sha256').update(JSON.stringify(exam)).update(readFileSync(assertions))
  for (const app of new Set(exam.checks.map(([app]) => app))) {
    hash.update(source(app))
  }
  return Schema.decodeUnknownSync(businessSchema)({
    task,
    examSha256: hash.digest('hex'),
    status,
    checks,
  })
}

export function runBusiness(task: string, project: string) {
  const exam = exams.get(task)
  if (!exam) {
    throw new Error('该任务尚无独立业务验收')
  }
  const results: Observation[] = []
  for (const app of new Set(exam.checks.map(([app]) => app))) {
    const expected = exam.checks.filter(([target]) => app === target).map(([, id]) => id)
    // 固定程序从标准输入执行，由候选包解析自身依赖。隔离普通日志，不读取候选项目提供的评分文件或命令。
    const run = spawnSync(process.execPath, ['--input-type=module', '-', task, assertions.href], {
      cwd: join(project, 'apps', app === 'api' ? 'api' : 'admin'),
      input: source(app),
      stdio: ['pipe', 'ignore', 'inherit', 'pipe'],
      timeout: 120_000,
      env: { ...process.env, E2E_BASE_URL: '', VITEST_WORKER_ID: '' },
    })
    let rows: unknown[] = []
    try {
      rows =
        (run.error ? undefined : run.output[3])
          ?.toString()
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line)) ?? []
    } catch {
      console.error(app + ' 的断言记录不完整')
    }
    if (
      run.status !== 0 ||
      !rows.every(isObservation) ||
      !isDeepStrictEqual(
        rows.map((row) => row.id),
        expected,
      )
    ) {
      console.error(app + ' 验收未完整运行', run.error?.message ?? run.signal ?? run.status)
      results.push(...expected.map((id) => ({ id, reason: '未完成' as const })))
    } else {
      results.push(...rows)
    }
  }
  return gradeBusiness(task, results)
}
