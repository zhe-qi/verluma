import assert from 'node:assert/strict'
import process from 'node:process'

import * as ts from 'typescript/ast'

import { unwrapExpression } from '@verluma/registry-plugin/ast'

import { exportedConstants, withSourceReader } from '../../libs/registry-plugin/src/source.ts'
import { errorMessage } from '../effect-script.ts'

// 只登记现有定义的定位信息。其他领域可能按事件而非按源状态建表，不能按后缀猜测。
const definitions = new Map([
  [
    'notices',
    {
      title: '公告发布',
      prefix: 'NOTICE',
      repos: ['publishNoticeAtomicRepo', 'revokeNoticeAtomicRepo'],
    },
  ],
  [
    'resources',
    { title: '资源上传', prefix: 'RESOURCE_UPLOAD', repos: ['confirmResourceUploadAtomicRepo'] },
  ],
  [
    'imports',
    {
      title: '导入任务（静态写入仅列领取）',
      prefix: 'IMPORT_JOB',
      repos: ['claimImportJobAtomicRepo'],
    },
  ],
  [
    'exports',
    {
      title: '导出任务领取与回写',
      prefix: 'EXPORT_JOB',
      repos: ['claimExportJobAtomicRepo', 'completeExportJobWithResourceRepo', 'stopExportRepo'],
    },
  ],
])
const enums = 'libs/contract/src/enums.ts'

function location(file: string, node: ts.VariableDeclaration) {
  const { line, character } = node
    .getSourceFile()
    .getLineAndCharacterOfPosition(node.name.getStart())
  return { file, symbol: node.name.getText(), line: line + 1, column: character + 1 }
}

function constant(source: ts.SourceFile, name: string) {
  const found = source.statements
    .filter(ts.isVariableStatement)
    .filter((s) => s.declarationList.flags & ts.NodeFlags.Const)
    .flatMap((s) => s.declarationList.declarations)
    .filter((d) => d.name.getText() === name)
  const node = found.at(0)
  assert(node?.initializer && found.length === 1, '无法唯一定位常量 ' + name)
  return { node, value: unwrapExpression(node.initializer) }
}

function strings(expression: ts.Expression) {
  const value = unwrapExpression(expression)
  assert(ts.isArrayLiteralExpression(value), '需要状态字面量数组')
  const items = value.elements.map((item) => {
    assert(ts.isStringLiteral(item), '状态包含动态表达式')
    return item.text
  })
  assert(new Set(items).size === items.length, '状态列表含重复项')
  return items
}

function matrix(value: ts.Expression, states: string[]) {
  assert(ts.isObjectLiteralExpression(value) && states.length, '无法确认跃迁表或状态枚举')
  const table = new Map<string, string[]>()
  for (const prop of value.properties) {
    assert(
      ts.isPropertyAssignment(prop) &&
        (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)),
      '未知的跃迁表属性',
    )
    const from = prop.name.text
    assert(!table.has(from) && states.includes(from), '重复或未知的起点 ' + from)
    const allowed = strings(prop.initializer)
    for (const to of allowed) {
      assert(states.includes(to), '未知的终点 ' + to)
    }
    table.set(from, allowed)
  }
  return states.map((from) => {
    const allowed = table.get(from)
    assert(allowed, '跃迁表缺少状态 ' + from)
    return { from, allowed, denied: states.filter((to) => !allowed.includes(to)) }
  })
}

// 导入领取会按阶段展开额外字段。只有两支都能证明不覆盖 status 才接受。
function excludesStatus(expression: ts.Expression): boolean {
  const value = unwrapExpression(expression)
  if (ts.isConditionalExpression(value)) {
    return excludesStatus(value.whenTrue) && excludesStatus(value.whenFalse)
  }
  return (
    ts.isObjectLiteralExpression(value) &&
    value.properties.every(
      (p) =>
        !ts.isSpreadAssignment(p) &&
        (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
        p.name.text !== 'status',
    )
  )
}

// 只取同一次 update().set().where(and(...)) 的静态写入和旧状态谓词，不展开其他条件。
function statusWrite(declaration: ts.VariableDeclaration, table: string) {
  const writes: { to: string; guard: ts.Expression; predicate: string }[] = []
  function visit(node: ts.Node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'where'
    ) {
      const set = node.expression.expression
      const where = node.arguments.at(0)
      if (
        !ts.isCallExpression(set) ||
        !ts.isPropertyAccessExpression(set.expression) ||
        set.expression.name.text !== 'set'
      ) {
        return
      }
      const update = set.expression.expression
      const patch = set.arguments.at(0)
      if (
        !ts.isCallExpression(update) ||
        !ts.isPropertyAccessExpression(update.expression) ||
        update.expression.name.text !== 'update' ||
        update.arguments.at(0)?.getText() !== table ||
        !patch ||
        !ts.isObjectLiteralExpression(patch) ||
        !where ||
        !ts.isCallExpression(where) ||
        where.expression.getText() !== 'and'
      ) {
        return
      }
      const fields = patch.properties.filter(
        (p) =>
          !ts.isSpreadAssignment(p) &&
          (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
          p.name.text === 'status',
      )
      const field = fields.at(0)
      assert(
        !patch.properties.some((p) =>
          ts.isSpreadAssignment(p)
            ? !excludesStatus(p.expression)
            : ts.isComputedPropertyName(p.name),
        ) &&
          fields.length === 1 &&
          field &&
          ts.isPropertyAssignment(field) &&
          ts.isStringLiteral(field.initializer),
        '无法唯一确定状态写入值',
      )
      for (const term of where.arguments) {
        if (
          ts.isCallExpression(term) &&
          term.expression.getText() === 'inArray' &&
          term.arguments.at(0)?.getText() === table + '.status' &&
          term.arguments.length === 2
        ) {
          writes.push({
            to: field.initializer.text,
            guard: term.arguments[1]!,
            predicate: term.getText(),
          })
        }
      }
    }
    node.forEachChild(visit)
  }
  visit(declaration)
  const write = writes.at(0)
  assert(write && writes.length === 1, '无法唯一定位状态写入条件')
  return write
}

function targets(call: ts.CallExpression, to: string) {
  const arg = call.arguments.at(0)
  return call.arguments.length === 1 && arg && ts.isStringLiteral(arg) && arg.text === to
}

function repoWrite(
  domain: string,
  file: string,
  source: ts.SourceFile,
  name: string,
  rows: ReturnType<typeof matrix>,
) {
  const declaration = exportedConstants(source).find((d) => d.name.getText() === name)
  assert(declaration, '缺少仓储声明 ' + name)
  const { to, guard, predicate } = statusWrite(
    declaration,
    domain === 'exports' ? 'exportJobs' : domain === 'imports' ? 'importJobs' : domain,
  )
  const repo = location(file, declaration)
  assert(
    rows.some((r) => r.from === to),
    '仓储写入未知状态 ' + to,
  )
  // 终止导出的谓词独立于 Worker 领取与失败回写表，不能合并或互相放宽。
  if (name === 'stopExportRepo') {
    const from = strings(guard)
    assert(from.length && from.every((s) => rows.some((r) => r.from === s)), '无法确认终止前置状态')
    return { repo, predicate, from, to, basis: 'predicate' }
  }
  if (domain === 'notices') {
    assert(ts.isIdentifier(guard), '无法确认公告前置状态')
    const { value } = constant(source, guard.text)
    assert(
      ts.isCallExpression(value) &&
        value.expression.getText() === 'NoticeStatusSchema.options.filter',
      '无法确认公告前置状态',
    )
    const filter = value.arguments.at(0)
    assert(
      filter &&
        ts.isArrowFunction(filter) &&
        ts.isCallExpression(filter.body) &&
        filter.body.expression.getText() ===
          'NOTICE_TRANSITIONS[' + filter.parameters.at(0)?.name.getText() + '].includes' &&
        targets(filter.body, to),
      '公告前置状态与写入目标不一致',
    )
  } else {
    const spread =
      ts.isArrayLiteralExpression(guard) && guard.elements.length === 1 && guard.elements[0]
    const call = spread && ts.isSpreadElement(spread) && spread.expression
    const helper =
      domain === 'exports'
        ? 'exportJobSourcesFor'
        : domain === 'imports'
          ? 'importJobSourcesFor'
          : 'resourceUploadSourcesFor'
    assert(
      call &&
        ts.isCallExpression(call) &&
        call.expression.getText() === helper &&
        targets(call, to),
      name + ' 前置状态与写入目标不一致',
    )
  }
  const from = rows.filter((r) => r.allowed.includes(to)).map((r) => r.from)
  assert(from.length, '跃迁表中无可达路径 ' + to)
  return { repo, predicate, from, to, basis: 'table' }
}

export async function readTransitions(
  domain: { domain: string; backend: string },
  root = process.cwd(),
) {
  const definition = definitions.get(domain.domain)
  if (!definition) {
    return
  }
  const { title, prefix, repos } = definition
  const logic = domain.backend + '/logic.ts'
  const repo = domain.backend + '/repo.ts'
  const base = { domain: domain.domain, title, file: logic, symbol: prefix + '_TRANSITIONS' }
  try {
    return await withSourceReader(root, async (read) => {
      const problems: string[] = []
      const files = await read([enums, logic, repo], problems)
      assert(!problems.length, problems.join('\n'))
      const statuses = constant(files.get(enums)!, prefix + '_STATUSES')
      const table = constant(files.get(logic)!, base.symbol)
      const rows = matrix(table.value, strings(statuses.value))
      const facts = {
        ...base,
        source: location(logic, table.node),
        enumeration: location(enums, statuses.node),
        rows,
      }
      try {
        const writes = repos.map((name) =>
          repoWrite(domain.domain, repo, files.get(repo)!, name, rows),
        )
        return { ...facts, status: 'resolved' as const, writes }
      } catch (error) {
        return { ...facts, status: 'partial' as const, reason: repo + '：' + errorMessage(error) }
      }
    })
  } catch (error) {
    return { ...base, status: 'partial' as const, reason: errorMessage(error) }
  }
}

export type Transitions = NonNullable<Awaited<ReturnType<typeof readTransitions>>>

export function transitionMarkdown(groups: Transitions[]) {
  const lines = [
    '# 状态跃迁',
    '',
    '按当前工程的状态表生成。表内禁止的组合仅限该表，独立写入条件另列。权限、审批、幂等和运行时校验仍需核对服务实现。',
  ]
  for (const group of groups) {
    lines.push('', '## ' + group.title + '（' + group.domain + '）', '')
    if (group.status === 'partial') {
      lines.push('无法完整解析 ' + group.file + '，' + group.reason)
      continue
    }
    lines.push(
      `来源 \`${group.source.file}:${group.source.line}\` · \`${group.symbol}\``,
      '',
      '| 当前状态 | 表内允许到达 | 表内禁止到达 |',
      '| --- | --- | --- |',
    )
    for (const { from, allowed, denied } of group.rows) {
      lines.push(
        `| ${from} | ${allowed.join('、') || '无（终态）'} | ${denied.join('、') || '无'} |`,
      )
    }
    lines.push('')
    for (const { repo, basis, from, to } of group.writes) {
      lines.push(
        `- \`${repo.symbol}\`（${basis === 'predicate' ? '独立写入条件' : '按表写入'}） ${from.join('、')} → ${to} · \`${repo.file}:${repo.line}\``,
      )
    }
  }
  return lines.join('\n')
}
