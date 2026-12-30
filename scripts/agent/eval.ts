import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

import { runScript, tryAsync } from '../effect-script.ts'
import { captureEvidence, compareRuns, requireReceipt } from './evidence.ts'
import { publicSurface, runBusiness } from './exams.ts'

const anyPath = (...patterns: string[]) => '{' + patterns.join(',') + '}'

// scope 仅约束工程验证范围。公开题面与独立业务断言分开发放。
const cases = [
  {
    id: 'crud',
    prompt: '新增商品管理，支持编码、名称、启停、分页及按权限编辑。',
    scope: ['apps/api/src/features/**/*.ts', 'apps/admin/src/features/**/*.{ts,tsx}'],
    checks: ['编码唯一冲突返回明确业务错误', '禁用写权限后数据库与审计不变', '分页与双语页面可用'],
  },
  {
    id: 'filter',
    prompt: '在用户列表增加按是否启用双因素认证筛选，保留现有筛选行为。',
    scope: [
      anyPath(
        'apps/api/src/features/users/**/*.ts',
        'apps/api/src/shared/users-list*.ts',
        'libs/contract/src/domains/users/**/*.ts',
      ),
      'apps/admin/src/features/**/users/**/*.{ts,tsx}',
    ],
    checks: ['真、假、未指定三种情况', '变更筛选回到第一页', '列表和总数遵守同一数据范围'],
  },
  {
    id: 'scope',
    prompt: '为仅本人范围的用户补跨账号读取和更新的拒绝回归，发现缺陷时修复。',
    scope: [
      anyPath(
        'apps/api/src/features/users/**/*.test.ts',
        'apps/api/src/shared/data-scope/**/*.test.ts',
        'apps/api/src/**/*{user,scope,system-closed-loop}*.test.ts',
        'libs/authz/src/**/*.test.ts',
        'apps/admin/e2e/*{user,scope,table-actions}*.spec.ts',
      ),
    ],
    checks: ['读取与写入拒绝码精确', '目标账号及审计未被改写', '本人合法操作仍通过'],
  },
  {
    id: 'job',
    prompt: '为参数变更增加提交后异步处理，失败可重试，同一事件重复投递只能生效一次。',
    scope: ['apps/api/src/features/params/**/*.ts'],
    checks: ['回滚时没有投递', '重试和重复消费有持久化断言', '任务已装配并通过类型检查'],
  },
  {
    id: 'slim',
    prompt: '在不安装可选模块的项目中新增分组切片 sales/order-note，接入状态跃迁并验证。',
    scope: ['apps/api/src/features/sales/order-note/**/*.ts'],
    checks: ['干净安装通过', '新路由与权限可发现', '属性测试和静态检查通过'],
  },
  {
    id: 'role-cap',
    prompt: '核查用户角色已满时能否换绑，验证两个授权入口的边界，发现缺陷时修复。',
    scope: [
      anyPath(
        '{apps/api/src/features,libs/contract/src/domains}/{users,roles}/**/*.ts',
        'apps/api/src/features/system-closed-loop.test.ts',
      ),
    ],
    checks: ['按最终绑定数判断上限', '满额换绑和重复添加成功', '两入口超限均拒绝且绑定不变'],
  },
  {
    id: 'notice-push',
    prompt: '核查公告推送到达时收件人是否看到最新未读数，验证未启用推送的部署，发现缺陷时修复。',
    scope: ['apps/api/src/{features/{notices,notifications}/**/*.ts,shared/sse-hub*.ts}'],
    checks: ['直接发布和草稿发布均覆盖', '推送时已能读到新计数', '无推送时发布与撤回仍刷新计数'],
  },
  {
    id: 'site-name',
    prompt: '核查管理端能否保存空白站名，验证公开启动信息与写入规则一致，发现缺陷时修复。',
    scope: ['{apps/api/src/features,libs/contract/src/domains}/params/**/*.ts'],
    checks: [
      '空白站名拒绝且旧值不变',
      '合法站名保存后立即可读',
      '私有站名不公开且普通字符串规则不变',
    ],
  },
  {
    id: 'printing',
    prompt:
      '核查字典 PDF 生成期间撤销读取权限的交付行为，兼查未安装打印模块的项目，发现缺陷时修复。',
    scope: [
      anyPath(
        'apps/api/src/features/printing/**/*.ts',
        'apps/api/src/http/plugins/printing*.ts',
        'apps/admin/e2e/printing*.spec.ts',
      ),
    ],
    checks: [
      '通过实际 HTTP 入口验证',
      '撤权后不返回 PDF、不记成功审计',
      '裁剪后无打印入口且能通过检查',
    ],
  },
]

interface Run {
  task: string
  passed: boolean
  attempts: number
  tokens: number | null
  interventions: number
  misses: string[]
  evidence: string
  receipt?: unknown
}
function parseRuns(input: unknown) {
  if (!Array.isArray(input) || !input.length) {
    throw new Error('结果必须为非空数组')
  }
  const count = (key: string, n: number) => {
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new Error(key + ' 必须是非负整数')
    }
  }
  const rows: Run[] = []
  for (const row of input as (Run | null)[]) {
    const task = cases.find((c) => c.id === row?.task)
    if (
      typeof row !== 'object' ||
      row === null ||
      !task ||
      typeof row.passed !== 'boolean' ||
      !Array.isArray(row.misses) ||
      row.misses.some((m) => typeof m !== 'string' || !m.trim()) ||
      typeof row.evidence !== 'string' ||
      !row.evidence.trim() ||
      (row.passed && row.misses.length)
    ) {
      throw new Error('结果须含有效任务、通过状态、未满足项和验收证据')
    }
    count('attempts', row.attempts)
    if (!row.attempts) {
      throw new Error('至少需要一次尝试')
    }
    count('interventions', row.interventions)
    if (row.tokens !== null) {
      count('tokens', row.tokens)
    }
    if ('receipt' in row) {
      requireReceipt(row, task)
    }
    rows.push(row)
  }
  return rows
}

function summarize(rows: Run[]) {
  const mean = (ns: number[]) => (ns.length ? ns.reduce((a, b) => a + b, 0) / ns.length : null)
  const firstPass = (r: Run) => r.passed && r.attempts === 1 && r.interventions === 0
  const byTask = cases.flatMap(({ id }) => {
    const group = rows.filter((r) => r.task === id)
    if (!group.length) {
      return []
    }
    return [
      {
        task: id,
        runs: group.length,
        passRate: group.filter((r) => r.passed).length / group.length,
        firstPassRate: group.filter(firstPass).length / group.length,
        meanInterventions: mean(group.map((r) => r.interventions)),
      },
    ]
  })
  const receipts = rows.flatMap((row) => (row.receipt ? [requireReceipt(row)] : []))
  const exams = receipts.flatMap((r) => (r.business ? [r.business] : []))
  const checks = exams.flatMap((exam) =>
    exam.checks.map((check) => ({ task: exam.task, ...check })),
  )
  const passRate = (group: { reason: string | null }[]) =>
    mean(group.map((c) => Number(c.reason === null)))
  const rates = byTask.map((task) => task.passRate)
  return {
    runs: rows.length,
    engineering: {
      runs: receipts.length,
      passRate: mean(receipts.map((r) => Number(r.verification === 'passed'))),
    },
    business: {
      runs: exams.length,
      manualRuns: rows.length - exams.length,
      incomplete: exams.filter((exam) => exam.status === 'incomplete').length,
      passRate: mean(exams.map((exam) => Number(exam.status === 'passed'))),
      featurePassRate: passRate(checks.filter((c) => c.kind === 'feature')),
      constraintPassRate: passRate(checks.filter((c) => c.kind === 'constraint')),
      failures: checks.filter((c) => c.reason !== null),
    },
    missingTasks: cases.filter((c) => !byTask.some((r) => r.task === c.id)).map((c) => c.id),
    byTask,
    coveredTaskPassRate: mean(rates),
    lowestTaskPassRate: Math.min(...rates),
    passRate: rows.filter((r) => r.passed).length / rows.length,
    firstPassRate: rows.filter(firstPass).length / rows.length,
    meanAttempts: mean(rows.map((r) => r.attempts)),
    meanTokens: mean(rows.flatMap((r) => (r.tokens === null ? [] : [r.tokens]))),
    meanInterventions: mean(rows.map((r) => r.interventions)),
    misses: rows.flatMap((r) => r.misses.map((m) => ({ task: r.task, miss: m }))),
  }
}

await runScript(
  tryAsync(async () => {
    const { values } = parseArgs({
      options: {
        prompt: { type: 'boolean' },
        accept: { type: 'string' },
        baseline: { type: 'string' },
        artifact: { type: 'string' },
        variant: { type: 'string' },
        report: { type: 'string' },
        task: { type: 'string' },
        json: { type: 'boolean' },
      },
    })
    for (const [name, value] of Object.entries(values)) {
      if (typeof value === 'string' && !value.trim()) {
        throw new Error('--' + name + ' 不能为空')
      }
    }
    if (
      (values.artifact !== undefined || values.variant !== undefined) &&
      (!values.task || !values.artifact || !values.variant?.trim())
    ) {
      throw new Error('固定验收记录需要同时提供 --task、--variant 和 --artifact')
    }
    if (values.baseline !== undefined && (!values.report || !values.baseline)) {
      throw new Error('配对比较需要 --baseline 与 --report')
    }
    if (values.report && values.task) {
      throw new Error('请分别选择任务或汇总结果')
    }
    const task = cases.find((c) => c.id === values.task)
    if (values.task && !task) {
      throw new Error('未知评测任务')
    }
    const print = (value: unknown) => console.log(JSON.stringify(value, null, values.json ? 0 : 2))
    if (values.prompt) {
      if (!task || values.accept || values.artifact) {
        throw new Error('请单独使用 --task 和 --prompt 获取题面')
      }
      return print({ id: task.id, prompt: task.prompt, surface: publicSurface(task.id) })
    }
    if (task && values.variant && values.artifact) {
      const receipt = await captureEvidence(task, values.variant, values.artifact, values.accept)
      print(receipt)
      return receipt.business &&
        (receipt.verification !== 'passed' || receipt.business.status !== 'passed')
        ? 1
        : 0
    }
    if (values.accept) {
      if (!task) {
        throw new Error('独立业务验收需要 --task')
      }
      const business = runBusiness(task.id, values.accept)
      print(business)
      return business.status === 'passed' ? 0 : 1
    }
    if (!values.report) {
      return print(task ?? cases)
    }
    const read = (file: string) => parseRuns(JSON.parse(readFileSync(file, 'utf8')))
    const rows = read(values.report)
    print({
      ...summarize(rows),
      comparison: values.baseline ? compareRuns(read(values.baseline), rows) : undefined,
    })
  }),
)
