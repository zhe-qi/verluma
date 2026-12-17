#!/usr/bin/env node
/**
 * Verluma 垂直切片微型脚手架（纯规则切片）。
 *
 * 生成一套可编译、可测试、可挂路由的状态跃迁切片：
 *   contract schema/admin + features logic/service/router + property test + README。
 *
 * 用法：
 *   pnpm slice order-note --label "订单备注"
 *   pnpm slice order-note --wire          # 自动接权限点、契约聚合与 API 路由
 *   pnpm slice order-note --dry-run       # 只打印将创建/修改的文件
 *
 * DB-backed CRUD 不硬生成：按 README 清单从 params / roles / users 黄金切片扩展。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { Effect } from 'effect'

import { isPermission } from '../../libs/contract/src/permissions.ts'
import { validatePlannedSlice } from '../../libs/registry-plugin/src/generate.ts'
import { runScript, tryAsync, trySync } from '../effect-script.ts'

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    group: { type: 'string' },
    label: { type: 'string' },
    permission: { type: 'string' },
    'group-label': { type: 'string' },
    wire: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
})

const NAME_PATTERN = /^[a-z][a-z0-9-]{1,39}$/
const GROUP_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
const PERMISSION_PATTERN = /^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/

if (values.help || positionals.length === 0) {
  console.log(`Verluma 垂直切片脚手架

用法：pnpm slice <name> [选项]

  --group <name>        可选业务分组（默认平铺，如 sales 生成 domains/sales/<name>）
  --label <text>        中文业务名称（默认使用 name）
  --permission <key>    权限点（默认 <name>:transition）
  --group-label <text>  权限分组中文名（默认无分组 -> 系统，有分组 -> <label>管理）
  --wire                自动写入 permissions.ts / contract 聚合 / API 路由
  --dry-run             只打印将创建或修改的文件
  --force               覆盖已存在的生成文件

示例：
  pnpm slice order-note --group sales --label "订单备注" --wire
  pnpm slice feature-flag --label "功能开关" --dry-run`)
  process.exit(0)
}

const name = positionals[0]
if (!name || !NAME_PATTERN.test(name)) {
  console.error('✗ name 必须是 2~40 位小写 kebab-case（a-z / 0-9 / -）。')
  process.exit(1)
}
if (positionals.length > 1) {
  console.error(`✗ 只接受一个 name，收到多余参数：${positionals.slice(1).join(', ')}`)
  process.exit(1)
}

const group = values.group
if (group !== undefined && !GROUP_PATTERN.test(group)) {
  console.error('✗ --group 必须是 1~32 位小写 kebab-case。')
  process.exit(1)
}

const label = values.label ?? name
const groupLabel = values['group-label'] ?? (group ? `${label}管理` : '系统')
const permission = values.permission ?? `${name}:transition`
if (!PERMISSION_PATTERN.test(permission)) {
  console.error('✗ --permission 必须形如 <resource>:<action>（小写 kebab-case）。')
  process.exit(1)
}

function pascalCase(input: string) {
  return input
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
}

function camelCase(input: string) {
  const pascal = pascalCase(input)
  return pascal.charAt(0).toLowerCase() + pascal.slice(1)
}

function upperSnakeCase(input: string) {
  return input.replaceAll('-', '_').toUpperCase()
}

function quote(text: string) {
  return `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
}

const Pascal = pascalCase(name)
const camel = camelCase(name)
const upper = upperSnakeCase(name)
const groupSegments = group ? [group] : []
const contractDir = resolve('libs', 'contract', 'src', 'domains', ...groupSegments, name)
const featureDir = resolve('apps', 'api', 'src', 'features', ...groupSegments, name)
const domainSubpath = group ? `${group}/${name}` : name
const featureSubpath = group ? `${group}/${name}` : name
const sliceCommand = `pnpm slice ${name}${group ? ` --group ${group}` : ''} --label "${label}"`
const actionLabel = `执行${label}状态跃迁`
const permissionEntry = `  ${quote(permission)}: { label: ${quote(actionLabel)}, group: ${quote(groupLabel)}, mutating: true },`

const schemaFileName = join(contractDir, 'schema.ts')
const contractAdminFileName = join(contractDir, 'admin.ts')
const logicFileName = join(featureDir, 'logic.ts')
const serviceFileName = join(featureDir, 'service.ts')
const routerFileName = join(featureDir, 'router.ts')
const testFileName = join(featureDir, 'logic.property.test.ts')
const readmeFileName = join(featureDir, 'README.md')

const generatedFiles = new Map<string, string>()

generatedFiles.set(
  schemaFileName,
  `import { z } from 'zod'

import { CodeKeySchema } from '#core/primitives'

/**
 * ${label}状态机契约（纯 JSON Zod v4）。
 * 生成后按真实业务补充字段；严禁 .transform() 成 Temporal 实例。
 */
export const ${Pascal}StatusSchema = z.enum(['draft', 'active', 'archived'])
export type ${Pascal}Status = z.infer<typeof ${Pascal}StatusSchema>

export const ${Pascal}TransitionInputSchema = z.object({
  code: CodeKeySchema.meta({ description: ${quote(`${label}业务编码`)} }),
  from: ${Pascal}StatusSchema.meta({ description: '当前状态' }),
  to: ${Pascal}StatusSchema.meta({ description: '目标状态' }),
})
export type ${Pascal}TransitionInput = z.infer<typeof ${Pascal}TransitionInputSchema>

export const ${Pascal}TransitionOutputSchema = z.object({
  code: CodeKeySchema.meta({ description: '规范化后的业务编码' }),
  status: ${Pascal}StatusSchema.meta({ description: '跃迁后的状态' }),
})
export type ${Pascal}TransitionOutput = z.infer<typeof ${Pascal}TransitionOutputSchema>
`,
)

generatedFiles.set(
  contractAdminFileName,
  `import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'

import { ${Pascal}TransitionInputSchema, ${Pascal}TransitionOutputSchema } from './schema.ts'

const ${camel}TransitionErrors = pickOrpcErrors(['STATE_TRANSITION_CONFLICT'])

/**
 * ${label}管理端契约。
 *
 * 骨架示例尚未落库，这里刻意不包裹 audited(...)：libs/db/src/audit-event.ts 会对全部声明的审计资源
 * 做 Drizzle 表名编译断言，无表骨架直接加 audited 会让 --wire 编译失败。
 *
 * 建表并接入审计后，再把会产生审计的写路由用 #core/audit 的 audited(...) 包裹：
 * - 规则复数资源可省略 resource；多表/不规则复数主资源显式传 resource，例如 { resource: 'dict_type' }；
 * - 已发布路由改名时显式固定旧 action，保持历史审计记录可筛选，例如 { action: 'user:assign-roles' }。
 * 随后在 service.ts 调用 AuditService.record(...)，无需再手工登记 DB 层审计动作表。
 */
export const contract = {
  transition: adminProcedure(${quote(permission)})
    .errors(${camel}TransitionErrors)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/${name}/transition',
        summary: ${quote(`${label}状态跃迁`)},
        tags: [${quote(groupLabel)}],
      }),
    )
    .input(${Pascal}TransitionInputSchema)
    .output(${Pascal}TransitionOutputSchema),
}
`,
)

generatedFiles.set(
  logicFileName,
  `import type { ${Pascal}Status } from '@verluma/contract'

export type { ${Pascal}Status }

export interface ${Pascal}Record {
  readonly code: string
  readonly status: ${Pascal}Status
}

/**
 * ${label}状态跃迁唯一真理源：条件原子 SQL 谓词与壳层 409 判定共用此表。
 */
const ${upper}_TRANSITIONS = {
  draft: ['active'],
  active: ['archived'],
  archived: [],
} as const satisfies Record<${Pascal}Status, readonly ${Pascal}Status[]>

export type ${Pascal}TransitionDecision =
  | { readonly kind: 'allowed'; readonly next: ${Pascal}Record }
  | { readonly kind: 'empty_code' }
  | {
      readonly kind: 'invalid_transition'
      readonly from: ${Pascal}Status
      readonly to: ${Pascal}Status
    }

/** 纯函数核心：规范化业务编码，保证小写、安全字符集且无首尾连字符。 */
export function normalize${Pascal}Code(raw: string): string {
  return raw
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
}

/** 纯函数核心：判定状态跃迁，返回语义化 DU，由 service 壳层穷尽映射错误码。 */
export function evaluate${Pascal}Transition(
  record: ${Pascal}Record,
  nextStatus: ${Pascal}Status,
): ${Pascal}TransitionDecision {
  const normalizedCode = normalize${Pascal}Code(record.code)
  if (normalizedCode.length === 0) {
    return { kind: 'empty_code' }
  }

  const allowedTransitions: readonly ${Pascal}Status[] = ${upper}_TRANSITIONS[record.status]
  if (allowedTransitions.includes(nextStatus)) {
    return { kind: 'allowed', next: { code: normalizedCode, status: nextStatus } }
  }

  return { kind: 'invalid_transition', from: record.status, to: nextStatus }
}
`,
)

generatedFiles.set(
  serviceFileName,
  `import { Effect } from 'effect'
import { match } from 'ts-pattern'

import { appError, type AppError } from '#shared/errors'
import {
  type ${Pascal}TransitionInput,
  type ${Pascal}TransitionOutput,
} from '@verluma/contract'

import { evaluate${Pascal}Transition } from './logic.ts'

/** Effect 壳：纯核心 DU -> ERROR_CATALOG 错误码，线性编排且穷尽收口。 */
export const transition${Pascal} = Effect.fn('${camel}.transition')(function* (
  input: ${Pascal}TransitionInput,
): Effect.fn.Return<${Pascal}TransitionOutput, AppError> {
  const decision = evaluate${Pascal}Transition(
    { code: input.code, status: input.from },
    input.to,
  )

  return yield* match(decision)
    .with({ kind: 'allowed' }, ({ next }) => Effect.succeed(next))
    .with({ kind: 'empty_code' }, () =>
      appError('BAD_REQUEST', undefined, { message: ${quote(`${label}编码不能为空`)} }),
    )
    .with({ kind: 'invalid_transition' }, ({ from, to }) =>
      appError('STATE_TRANSITION_CONFLICT', { resource: ${quote(label)}, from, to }),
    )
    .exhaustive()
})
`,
)

generatedFiles.set(
  routerFileName,
  `import { handlerGen } from '#shared/orpc'
import { implement } from '@orpc/server'

import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import { transition${Pascal} } from './service.ts'

const adm${Pascal} = implement(adminContract.${camel})
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const adminRouter = adm${Pascal}.router({
  transition: adm${Pascal}.transition.handler(
    handlerGen(function* ({ input }) {
      return yield* transition${Pascal}(input)
    }),
  ),
})
`,
)

generatedFiles.set(
  testFileName,
  `import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  evaluate${Pascal}Transition,
  normalize${Pascal}Code,
  type ${Pascal}Status,
} from './logic.ts'

const STATUSES = ['draft', 'active', 'archived'] as const
const ALLOWED_TRANSITIONS = new Set<string>(['draft>active', 'active>archived'])

describe('${name} logic（property-based）', () => {
  it('normalize${Pascal}Code 幂等且只产出安全字符集', async () => {
    await fc.assert(
      fc.property(fc.string(), (raw) => {
        const normalized = normalize${Pascal}Code(raw)
        expect(normalized).toMatch(/^[a-z0-9._-]*$/)
        expect(normalized).not.toMatch(/^-|-$/)
        expect(normalize${Pascal}Code(normalized)).toBe(normalized)
      }),
    )
  })

  it('规范化折叠连续非法字符，并剥离任意长度的首尾连字符', async () => {
    await fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Z ]{1,12}$/),
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 1, max: 5 }),
        (core, leadingHyphens, trailingHyphens) => {
          const raw = \`\${'-'.repeat(leadingHyphens)} \${core} \${'-'.repeat(trailingHyphens)}\`
          const normalized = normalize${Pascal}Code(raw)

          expect(normalized).not.toMatch(/^-|-$/)
          expect(normalized).not.toContain('--')
        },
      ),
    )
  })

  it('evaluate${Pascal}Transition 与状态跃迁真理表逐对一致', async () => {
    expect(evaluate${Pascal}Transition({ code: 'Order Note', status: 'draft' }, 'active')).toEqual({
      kind: 'allowed',
      next: { code: 'order-note', status: 'active' },
    })
    await fc.assert(
      fc.property(
        fc.string({ maxLength: 40 }),
        fc.constantFrom<${Pascal}Status>(...STATUSES),
        fc.constantFrom<${Pascal}Status>(...STATUSES),
        (rawCode, from, to) => {
          const normalizedCode = normalize${Pascal}Code(rawCode)
          const expected =
            normalizedCode.length === 0
              ? ({ kind: 'empty_code' } as const)
              : ALLOWED_TRANSITIONS.has(\`\${from}>\${to}\`)
                ? ({
                    kind: 'allowed',
                    next: { code: normalizedCode, status: to },
                  } as const)
                : ({ kind: 'invalid_transition', from, to } as const)

          expect(evaluate${Pascal}Transition({ code: rawCode, status: from }, to)).toEqual(expected)
        },
      ),
    )
  })
})
`,
)

const permissionFile = join(contractDir, 'permissions.ts')
const permissionSource = `import { type ActionMetadata } from '#permissions'

export const permissions = {
${permissionEntry}
} as const satisfies Record<string, ActionMetadata>
`
if (values.wire && !isPermission(permission) && !existsSync(permissionFile)) {
  generatedFiles.set(permissionFile, permissionSource)
}

generatedFiles.set(
  readmeFileName,
  `# \`${name}\` — ${label}垂直切片

由 \`${sliceCommand}\` 生成。当前是**纯规则切片**；使用 \`--wire\` 后可直接编译、测试与挂路由，未接线时按下方清单完成聚合。

## 已生成

- \`libs/contract/src/domains/${domainSubpath}/\`：状态跃迁契约与 admin 路由（禁止新建胶水 \`index.ts\`）
- \`apps/api/src/features/${featureSubpath}/\`：FCIS 纯核心 / Effect 壳 / 薄路由 / property test（禁止新建胶水 \`index.ts\`）
- 认证主体：\`router.ts\` 已挂 \`requireAuthMiddleware\` 注入 \`CurrentActor\`；\`service.ts\` 需要主体时用 \`yield* CurrentActor\`（\`public\` 路由不挂中间件）

## 手动接线清单（未使用 \`--wire\` 时）

### 1. 注册权限点

在 \`libs/contract/src/domains/${domainSubpath}/permissions.ts\` 声明本域权限（已有权限可直接复用）：

\`\`\`ts
${permissionSource.trimEnd()}
\`\`\`

### 2. 自动刷新契约与路由注册表

执行 \`pnpm gen\`（开发态启动 \`pnpm dev:api\` 时 Vite 插件也会自动同步），将自动更新：

- \`libs/contract/src/domains.gen.ts\`
- \`apps/api/src/composition/routers.gen.ts\`
- \`apps/api/src/composition/modules.gen.ts\`
- \`libs/contract/src/permissions.gen.ts\`

### 3. 同步 Cedar 策略 Schema

执行 \`pnpm --filter @verluma/authz authz:sync\`。

### 4. 查看接口文档

启动 API 后打开 \`/doc\`，在 Scalar 中选择「管理端（admin）」。

## 扩展为 DB-backed CRUD

当前切片不落库。需要持久化时，按黄金参考切片扩展：

| 场景 | 契约 | 后端 |
| :--- | :--- | :--- |
| 基础单表 + Offset / Cursor 分页 | \`libs/contract/src/domains/params/\` | \`apps/api/src/features/params/\` |
| 软删除 + 依赖检查 + 缓存失效 | \`libs/contract/src/domains/roles/\` | \`apps/api/src/features/roles/\` |
| 行级数据范围 + 薄事务审计 | \`libs/contract/src/domains/users/\` | \`apps/api/src/features/users/\` |

新增表时：

1. 在 \`libs/db/src/schema/\` 用 \`baseColumns\` 定义表并导出；
2. 执行 \`pnpm --filter @verluma/db db:generate\` 生成迁移；
3. 为 \`repo.ts\` 补充 Drizzle 查询；状态跃迁用条件原子 SQL；
4. 建表并接入审计后：在契约 \`admin.ts\` 用 \`#core/audit\` 的 \`audited(...)\` 包裹会产生审计的写路由（不规则复数或跨表主资源显式传 \`resource\`，已发布路由改名时显式固定旧 \`action\`），再在 \`service.ts\` 调用 \`AuditService.record(...)\`，无需再手工登记 DB 层审计动作表；
5. 运行 \`pnpm check\` 与 \`pnpm --filter @verluma/db db:check-ddl\`。
`,
)

await runScript(
  Effect.gen(function* () {
    const existingFiles = [...generatedFiles.keys()].filter((file) => existsSync(file))
    if (existingFiles.length > 0 && !values.force) {
      console.error('✗ 以下文件已存在，未写入任何内容（使用 --force 覆盖）：')
      for (const file of existingFiles) {
        console.error(`  - ${file}`)
      }
      return 1
    }

    const layoutViolations = yield* tryAsync(() =>
      validatePlannedSlice({
        rootDir: process.cwd(),
        name,
        ...(group !== undefined ? { group } : {}),
      }),
    )
    if (layoutViolations.length > 0) {
      console.error('✗ 切片目录或路由键与现有工作区冲突，未写入任何内容：')
      for (const violation of layoutViolations) {
        console.error(`  - ${violation}`)
      }
      return 1
    }

    function insertBeforeAnchor(content: string, anchor: string, line: string) {
      const index = content.indexOf(anchor)
      if (index < 0) {
        throw new Error(`找不到锚点：${anchor}`)
      }
      return `${content.slice(0, index)}${line}\n${content.slice(index)}`
    }

    const wiredFiles: { file: string; absolute: string; updated: string }[] = []

    function wireFile(file: string, transform: (content: string) => string) {
      const absolute = resolve(file)
      const original = readFileSync(absolute, 'utf8')
      const updated = transform(original)
      if (updated !== original) {
        wiredFiles.push({ file, absolute, updated })
      }
    }

    if (values.wire && !isPermission(permission) && existsSync(permissionFile)) {
      const result = yield* Effect.result(
        trySync(() =>
          wireFile(permissionFile, (content) => {
            if (content.includes(`${quote(permission)}:`)) {
              return content
            }
            return insertBeforeAnchor(
              content,
              '} as const satisfies Record<string, ActionMetadata>',
              permissionEntry,
            )
          }),
        ),
      )
      if (result._tag === 'Failure') {
        const error = result.failure
        console.error(`✗ 自动接线失败：${error instanceof Error ? error.message : String(error)}`)
        return 1
      }
    }

    const cedarSchemaFile = values.wire ? 'libs/authz/cedar.schema.json' : undefined

    if (values['dry-run']) {
      console.log('▸ 切片文件：')
      for (const file of generatedFiles.keys()) {
        console.log(`  ${existingFiles.includes(file) ? '~' : '+'} ${file}`)
      }
      if (values.wire) {
        if (generatedFiles.has(permissionFile) || wiredFiles.length) {
          console.log('  ~ libs/contract/src/permissions.gen.ts（自动生成）')
        }
        console.log('  ~ libs/contract/src/domains.gen.ts（自动生成）')
        console.log('  ~ apps/api/src/composition/routers.gen.ts（自动生成）')
        console.log('  ~ apps/api/src/composition/modules.gen.ts（自动生成）')
      }
      if (cedarSchemaFile) {
        console.log(`  ~ ${cedarSchemaFile}（重新生成）`)
      }
      if (wiredFiles.length > 0) {
        console.log('▸ 将修改：')
        for (const entry of wiredFiles) {
          console.log(`  ~ ${entry.file}`)
        }
      }
      console.log('✓ dry-run：未写入任何文件。')
      return 0
    }

    yield* trySync(() => {
      for (const [file, content] of generatedFiles) {
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, content, 'utf8')
      }
      for (const entry of wiredFiles) {
        writeFileSync(entry.absolute, entry.updated, 'utf8')
      }
    })

    console.log(`✓ 已生成 ${generatedFiles.size} 个切片文件：`)
    for (const file of generatedFiles.keys()) {
      console.log(`  + ${file}`)
    }
    if (wiredFiles.length > 0) {
      console.log(`✓ 已自动接线 ${wiredFiles.length} 个文件：`)
      for (const entry of wiredFiles) {
        console.log(`  ~ ${entry.file}`)
      }
    }

    const formatTargets = [...generatedFiles.keys(), ...wiredFiles.map((entry) => entry.file)]

    if (values.wire) {
      const registryResult = yield* Effect.sync(() =>
        spawnSync(process.execPath, ['libs/registry-plugin/src/cli.ts'], {
          cwd: process.cwd(),
          stdio: 'inherit',
        }),
      )
      if (registryResult.status !== 0) {
        console.error('! 同步契约/路由/任务注册表失败，请手动运行 `pnpm gen`。')
        process.exitCode = 1
      }
    }

    if (cedarSchemaFile) {
      // 新增权限点后必须同步 cedar.schema.json，否则 authz 零漂移测试会立即失败。
      const cedarResult = yield* Effect.sync(() =>
        spawnSync(process.execPath, ['libs/authz/src/validate.ts', '--write'], {
          cwd: process.cwd(),
          stdio: 'inherit',
        }),
      )
      if (cedarResult.status !== 0) {
        console.error(
          '! 同步 cedar.schema.json 失败，请手动运行 `pnpm --filter @verluma/authz authz:sync`。',
        )
        process.exitCode = 1
      }
      // 同步写出的是标准 2 空格 JSON，需交给 oxfmt 收敛为仓库既有格式（短数组内联）。
      formatTargets.push(cedarSchemaFile)
    }

    const vp = fileURLToPath(import.meta.resolve('vite-plus/bin'))
    const formatResult = yield* Effect.sync(() =>
      spawnSync(process.execPath, [vp, 'fmt', '-c', '.oxfmtrc.json', '--write', ...formatTargets], {
        cwd: process.cwd(),
        stdio: 'inherit',
      }),
    )
    if (formatResult.status !== 0) {
      console.error('! oxfmt 格式化失败，请手动运行 `pnpm format`。')
      process.exitCode = 1
    }

    console.log('')
    console.log('下一步：')
    console.log(`  1. 按真实业务修改 ${name} 的 schema.ts / logic.ts 与 README 清单`)
    console.log(
      `  2. pnpm test apps/api/src/features/${featureSubpath}/logic.property.test.ts && pnpm check:static`,
    )
    console.log('  3. 需要持久化时按生成 README 从 params / roles / users 黄金切片扩展')
  }),
)
