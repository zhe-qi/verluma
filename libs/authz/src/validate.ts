import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

import { CONTRACT_SCOPE_ENTRIES, getAccessMeta } from '@verluma/contract'

import { buildCedarSchemaJson, isPermission } from './actions.ts'
import {
  CEDAR_SCHEMA_PATH,
  loadDefaultAuthzBundle,
  validatePolicySetWithSchema,
} from './evaluator.ts'

export interface AuthzSensorReport {
  readonly ok: boolean
  readonly errors: readonly string[]
  readonly checkedContractRoutes: number
}

/**
 * 按 `ACTIONS` 单一真理源重写 `cedar.schema.json`（保持与 `buildCedarSchemaJson()` 逐字一致）。
 * `scaffold-slice --wire` 与 `pnpm --filter @verluma/authz authz:sync` 都会调用，避免新增权限点后 schema 漂移。
 */
export async function writeCedarSchema(): Promise<string> {
  const schema = buildCedarSchemaJson()
  await writeFile(CEDAR_SCHEMA_PATH, `${JSON.stringify(schema, null, 2)}\n`, 'utf8')
  return CEDAR_SCHEMA_PATH
}

interface ProcedureLike {
  readonly '~orpc': {
    readonly meta: Record<PropertyKey, unknown>
  }
}

function isProcedureLike(value: unknown): value is ProcedureLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    '~orpc' in value &&
    typeof (value as { '~orpc'?: unknown })['~orpc'] === 'object' &&
    (value as { '~orpc'?: unknown })['~orpc'] !== null
  )
}

function collectProcedures(
  router: Record<string, unknown>,
  prefix: readonly string[] = [],
): Array<{ readonly key: string; readonly procedure: ProcedureLike }> {
  const results: Array<{ readonly key: string; readonly procedure: ProcedureLike }> = []
  for (const [name, value] of Object.entries(router)) {
    const nextPath = [...prefix, name]
    if (isProcedureLike(value)) {
      results.push({ key: nextPath.join('.'), procedure: value })
    } else if (typeof value === 'object' && value !== null) {
      results.push(...collectProcedures(value as Record<string, unknown>, nextPath))
    }
  }
  return results
}

/**
 * Feedback Sensor #3（`cedar validate` + 权限点唯一真理源校验）：
 * 1. 校验磁盘 `cedar.schema.json` 与 `actions.ts` 生成结果逐字一致（零漂移）；
 * 2. 使用 `cedar-wasm` 严格模式校验静态 `.cedar` 底线策略与 Policy Templates；
 * 3. 遍历 `@verluma/contract` 中所有 `auth === 'authenticated'` 作用域的路由，校验每条非 `self` 权限均登记在 `ACTIONS` 中。
 */
export async function runAuthzValidationSensor(
  schemaPath = CEDAR_SCHEMA_PATH,
): Promise<AuthzSensorReport> {
  const errors: string[] = []

  // 1. 校验 cedar.schema.json 与 actions.ts 语义结构完全一致（忽略格式化空白差异）
  const expectedCanonical = JSON.stringify(buildCedarSchemaJson())
  let diskSchemaJson: string | undefined
  try {
    diskSchemaJson = await readFile(schemaPath, 'utf8')
  } catch {
    errors.push(`缺少 ${schemaPath}，请由 actions.ts 同步生成`)
  }

  if (diskSchemaJson !== undefined) {
    try {
      const parsedDisk: unknown = JSON.parse(diskSchemaJson)
      if (JSON.stringify(parsedDisk) !== expectedCanonical) {
        errors.push(
          'cedar.schema.json 与 src/actions.ts 生成结果不一致，请同步更新 cedar.schema.json',
        )
      }
    } catch {
      errors.push('cedar.schema.json 不是合法的 JSON 文件')
    }
  }

  // 2. 使用 cedar-wasm strict 模式校验全部静态策略与模板
  const bundle = await loadDefaultAuthzBundle()
  const cedarResult = validatePolicySetWithSchema(bundle.schema, {
    staticPolicies: { ...bundle.staticPolicies },
    templates: { ...bundle.templates },
  })
  if (!cedarResult.valid) {
    errors.push(...cedarResult.errors)
  }

  // 3. 校验 @verluma/contract 声明的每一条权限动作均存在于 ACTIONS SSOT 中
  let checkedContractRoutes = 0
  const authenticatedEntries = CONTRACT_SCOPE_ENTRIES.filter(
    (entry) => entry.auth === 'authenticated',
  )

  for (const entry of authenticatedEntries) {
    for (const { key, procedure } of collectProcedures(entry.router)) {
      checkedContractRoutes += 1
      const access = getAccessMeta(procedure)
      if (!access || access.auth !== 'authenticated') {
        errors.push(`路由 ${entry.scope}.${key} 缺少 authenticated 访问元数据`)
        continue
      }
      const permission: string = access.permission
      if (permission !== 'self' && !isPermission(permission)) {
        errors.push(
          `路由 ${entry.scope}.${key} 引用了未在 actions.ts 登记的权限点："${permission}"`,
        )
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    checkedContractRoutes,
  }
}

const isDirectExecution =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isDirectExecution) {
  const shouldWrite = process.argv.includes('--write') || process.argv.includes('--sync')

  const run = async (): Promise<AuthzSensorReport> => {
    if (shouldWrite) {
      const schemaPath = await writeCedarSchema()
      process.stdout.write(`✓ 已按 actions.ts 同步 Cedar Schema：${schemaPath}\n`)
    }
    return runAuthzValidationSensor()
  }

  run()
    .then((report) => {
      if (report.ok) {
        process.stdout.write(
          `✓ Cedar 策略与权限点 SSOT 校验通过（已核查 ${report.checkedContractRoutes} 条受保护契约路由）。\n`,
        )
        return
      }
      process.stderr.write(`✗ Cedar 鉴权传感器校验失败（共 ${report.errors.length} 项错误）：\n`)
      for (const err of report.errors) {
        process.stderr.write(`  - ${err}\n`)
      }
      process.exitCode = 1
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      process.stderr.write(`✗ Cedar 校验脚本异常：${message}\n`)
      process.exitCode = 1
    })
}
