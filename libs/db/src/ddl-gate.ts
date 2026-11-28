import { spawn } from 'node:child_process'
import { access, readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

import { type Node } from 'libpg-query'

import { readMigrationDirectives } from './migrate.ts'
import { parseSqlStatements, splitSqlStatements } from './sql-parser.ts'

export type DdlViolationRule = 'TRUNCATE' | 'CONCURRENT_INDEX_NEEDS_NO_TRANSACTION'

export interface DdlViolation {
  readonly file: string
  readonly rule: DdlViolationRule
  readonly statement: string
  readonly reason: string
}

const NO_TRANSACTION_REASON =
  '包含 CONCURRENTLY 索引操作的迁移文件必须声明 `-- migrate:no-transaction`'

interface InspectionState {
  readonly fileName: string
  readonly statement: string
  readonly hasNoTransaction: boolean
  readonly violations: DdlViolation[]
}

function pushViolation(state: InspectionState, rule: DdlViolationRule, reason: string): void {
  state.violations.push({
    file: state.fileName,
    rule,
    statement: state.statement,
    reason,
  })
}

/**
 * 基于 PostgreSQL 18 真实 AST 节点判定项目特有规则，天然排除字符串字面量、注释与
 * `DROP CONSTRAINT` / `DROP DEFAULT` / `DROP NOT NULL` 等非破坏性操作。
 *
 * Squawk 2.74 实测：
 * - `ban-drop-table` / `ban-drop-column` / `changing-column-type` / `renaming-column` /
 *   `require-concurrent-index-creation` / `require-concurrent-index-deletion` /
 *   `constraint-missing-not-valid` / `adding-foreign-key-constraint` 均为原生规则，此处不再重复；
 * - `ban-truncate-cascade` 只拦截带 `CASCADE` 的 TRUNCATE，普通 `TRUNCATE` 无对应规则，
 *   故由本门禁最小化保留；
 * - CONCURRENTLY 必须与 `-- migrate:no-transaction` 成对出现属于本项目迁移执行器约束。
 */
function inspectNode(node: Node, state: InspectionState): void {
  if ('TruncateStmt' in node) {
    pushViolation(
      state,
      'TRUNCATE',
      '禁止在生产迁移中执行 TRUNCATE（Squawk 2.74 仅内置 ban-truncate-cascade，普通 TRUNCATE 由项目门禁兜底）',
    )
    return
  }

  if ('DropStmt' in node) {
    const drop = node.DropStmt
    if (drop.removeType === 'OBJECT_INDEX' && drop.concurrent === true && !state.hasNoTransaction) {
      pushViolation(state, 'CONCURRENT_INDEX_NEEDS_NO_TRANSACTION', NO_TRANSACTION_REASON)
    }
    return
  }

  if ('IndexStmt' in node) {
    const index = node.IndexStmt
    if (index.concurrent === true && !state.hasNoTransaction) {
      pushViolation(state, 'CONCURRENT_INDEX_NEEDS_NO_TRANSACTION', NO_TRANSACTION_REASON)
    }
  }
}

/**
 * 静态分析单份迁移 SQL 的项目特有 DDL 规则：
 * - 普通 `TRUNCATE` 一律拦截（Squawk 2.74 实测未覆盖）；
 * - 使用 `CREATE INDEX CONCURRENTLY` / `DROP INDEX CONCURRENTLY` 时强制要求声明
 *   `-- migrate:no-transaction`。
 *
 * 其余破坏性 DDL 与并发索引约束交由 Squawk 原生规则处理（见 `runSquawkGate`）。
 */
export function inspectMigrationSql(fileName: string, sqlContent: string): readonly DdlViolation[] {
  const violations: DdlViolation[] = []
  const hasNoTransaction = readMigrationDirectives(sqlContent).noTransaction

  for (const rawStatement of splitSqlStatements(sqlContent)) {
    const state: InspectionState = {
      fileName,
      statement: rawStatement,
      hasNoTransaction,
      violations,
    }

    for (const raw of parseSqlStatements(rawStatement)) {
      if (raw.stmt !== undefined) {
        inspectNode(raw.stmt, state)
      }
    }
  }

  return violations
}

/** 递归收集迁移目录下的 `.sql` 文件（兼容平铺与 Drizzle 1.0 RC `<tag>/migration.sql` 布局）。 */
export async function listSqlFiles(dirPath: string): Promise<readonly string[]> {
  const entries = await readdir(dirPath, { withFileTypes: true })
  const files: string[] = []

  for (const entry of entries) {
    const fullPath = join(dirPath, entry.name)
    if (entry.isDirectory()) {
      // oxlint-disable-next-line no-await-in-loop
      const nested = await listSqlFiles(fullPath)
      files.push(...nested)
    } else if (entry.isFile() && entry.name.endsWith('.sql')) {
      files.push(fullPath)
    }
  }

  return files.toSorted()
}

/** 扫描整个迁移目录并返回项目特有 DDL 违规。 */
export async function checkMigrationsDir(dirPath: string): Promise<readonly DdlViolation[]> {
  const files = await listSqlFiles(dirPath)
  const allViolations: DdlViolation[] = []

  for (const filePath of files) {
    // oxlint-disable-next-line no-await-in-loop
    const content = await readFile(filePath, 'utf8')
    allViolations.push(...inspectMigrationSql(filePath, content))
  }

  return allViolations
}

const require = createRequire(import.meta.url)

function resolveSquawkBin(): string | undefined {
  try {
    return require.resolve('squawk-cli/js/bin/squawk')
  } catch {
    return undefined
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

interface SquawkResult {
  readonly exitCode: number
  readonly output: string
}

function runSquawk(binPath: string, args: readonly string[]): Promise<SquawkResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [binPath, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString()
    })
    child.on('error', reject)
    child.on('close', (code) => {
      resolvePromise({ exitCode: code ?? 1, output })
    })
  })
}

interface SquawkGroup {
  readonly files: readonly string[]
  readonly assumeInTransaction: boolean
}

/**
 * 按迁移文件是否声明 `-- migrate:no-transaction` 分组：
 * - 事务迁移按 migrate.ts 的真实语义传入 `--assume-in-transaction`，Squawk 2.74 会据此识别
 *   同事务新建表上的内联索引/外键，避免对初始建表迁移产生噪声；
 * - 非事务迁移传入 `--no-assume-in-transaction`，避免把合法的 CONCURRENTLY 误判为事务内操作。
 */
async function partitionSquawkGroups(files: readonly string[]): Promise<readonly SquawkGroup[]> {
  const transactional: string[] = []
  const nonTransactional: string[] = []

  for (const filePath of files) {
    // oxlint-disable-next-line no-await-in-loop
    const content = await readFile(filePath, 'utf8')
    if (readMigrationDirectives(content).noTransaction) {
      nonTransactional.push(filePath)
    } else {
      transactional.push(filePath)
    }
  }

  const groups: SquawkGroup[] = []
  if (transactional.length > 0) {
    groups.push({ files: transactional, assumeInTransaction: true })
  }
  if (nonTransactional.length > 0) {
    groups.push({ files: nonTransactional, assumeInTransaction: false })
  }
  return groups
}

/**
 * 联动 squawk-cli：由 Node 直接收集 `.sql` 文件列表后传参，规避 Windows cmd / PowerShell 的 glob 展开差异。
 * 破坏性 DDL、类型变更、对已有表非并发建索引等原生规则全部交由 Squawk 2.74 判定；
 * `.squawk.toml` 仅保留运行时注入与初始建模相关的不可避免豁免。
 */
export async function runSquawkGate(files: readonly string[]): Promise<boolean> {
  if (files.length === 0) {
    return true
  }
  const binPath = resolveSquawkBin()
  if (binPath === undefined) {
    process.stderr.write('✗ 未找到 squawk-cli，请先安装工作区依赖\n')
    return false
  }

  const configPath = resolve(dirname(import.meta.filename), '..', '..', '..', '.squawk.toml')
  const hasConfig = await fileExists(configPath)
  const groups = await partitionSquawkGroups(files)
  let passed = true

  for (const group of groups) {
    const transactionFlag = group.assumeInTransaction
      ? '--assume-in-transaction'
      : '--no-assume-in-transaction'
    const args = [
      'check',
      '--pg-version',
      '18.0',
      '--reporter',
      'gcc',
      transactionFlag,
      ...group.files,
    ]
    if (hasConfig) {
      args.push('--config', configPath)
    }

    // oxlint-disable-next-line no-await-in-loop
    const result = await runSquawk(binPath, args)
    const output = result.output.trim()
    if (output.length > 0) {
      process.stderr.write(`${output}\n`)
    }
    if (result.exitCode !== 0 || output.length > 0) {
      process.stderr.write('✗ Squawk 迁移 SQL 检查未通过\n')
      passed = false
    }
  }

  return passed
}

const isDirectExecution =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isDirectExecution) {
  const migrationsDir = resolve(process.argv[2] ?? 'migrations')
  checkMigrationsDir(migrationsDir)
    .then(async (violations) => {
      if (violations.length > 0) {
        process.stderr.write(`✗ 迁移静态 DDL 门禁拦截到 ${violations.length} 处高危变更：\n`)
        for (const violation of violations) {
          process.stderr.write(
            `  - [${violation.rule}] ${violation.file}\n    原因：${violation.reason}\n`,
          )
        }
        process.exitCode = 1
        return
      }
      const squawkPassed = await runSquawkGate(await listSqlFiles(migrationsDir))
      if (!squawkPassed) {
        process.exitCode = 1
        return
      }
      process.stdout.write(`✓ 迁移静态 DDL 门禁检查通过：${migrationsDir}\n`)
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      process.stderr.write(`✗ 迁移门禁执行失败：${message}\n`)
      process.exitCode = 1
    })
}
