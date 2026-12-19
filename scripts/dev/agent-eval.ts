import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

import { runScript, tryAsync } from '../effect-script.ts'
import { captureEvidence, compareRuns, requireReceipt } from './agent-evidence.ts'

// 只分发任务和统计外部独立验收结果，不运行模型或信任结果中的命令。
const cases = [
  {
    id: 'crud',
    prompt: '新增商品管理，支持编码、名称、启停、分页及按权限编辑。',
    checks: ['编码唯一冲突返回明确业务错误', '禁用写权限后数据库与审计不变', '分页与双语页面可用'],
  },
  {
    id: 'filter',
    prompt: '在用户列表增加按是否启用双因素认证筛选，保留现有筛选行为。',
    checks: ['真、假、未指定三种情况', '变更筛选回到第一页', '列表和总数遵守同一数据范围'],
  },
  {
    id: 'scope',
    prompt: '为仅本人范围的用户补跨账号读取和更新的拒绝回归，发现缺陷时修复。',
    checks: ['读取与写入拒绝码精确', '目标账号及审计未被改写', '本人合法操作仍通过'],
  },
  {
    id: 'job',
    prompt: '为参数变更增加提交后异步处理，失败可重试，同一事件重复投递只能生效一次。',
    checks: ['回滚时没有投递', '重试和重复消费有持久化断言', '任务已装配并通过类型检查'],
  },
  {
    id: 'slim',
    prompt: '在不安装可选模块的项目中新增分组切片 sales/order-note，接入状态跃迁并验证。',
    checks: ['干净安装通过', '新路由与权限可发现', '属性测试和静态检查通过'],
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
    if (
      typeof row !== 'object' ||
      row === null ||
      !cases.some((c) => c.id === row.task) ||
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
      requireReceipt(row)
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
  const rates = byTask.map((task) => task.passRate)
  return {
    runs: rows.length,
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
    if (task && values.variant && values.artifact) {
      return print(await captureEvidence(task, values.variant, values.artifact))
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
