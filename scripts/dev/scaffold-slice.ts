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
    ai: { type: 'string' },
    agent: { type: 'string' },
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
  --ai <resource>       仅为已有 CRUD 生成待审查的 ai.ts.example，不注册、不覆盖
  --agent <resource>    仅为已有 CRUD 生成待审查的 agent.ts.example，默认不对外发布
  --dry-run             只打印将创建或修改的文件
  --force               覆盖已存在的生成文件

示例：
  pnpm slice order-note --group sales --label "订单备注" --wire
  pnpm slice feature-flag --label "功能开关" --dry-run
  pnpm slice orders --label "订单" --ai order
  pnpm slice orders --label "订单" --agent order`)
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
const aiExample = join(featureDir, 'ai.ts.example')
const agentExample = join(featureDir, 'agent.ts.example')
const aiInstalled = existsSync('apps/api/src/features/ai/module.ts')
const agentInstalled = aiInstalled || existsSync('apps/api/src/features/external/module.ts')
const exampleResource = values.ai ?? values.agent
const exampleKind = values.ai !== undefined ? 'ai' : 'agent'
if (exampleResource !== undefined) {
  if (exampleKind === 'ai' ? !aiInstalled : !agentInstalled) {
    console.error(
      exampleKind === 'ai'
        ? '✗ 未安装内置助手，无法生成 AI 声明。'
        : '✗ 未安装内置或外部助手，无法生成共享查询声明。',
    )
    process.exit(1)
  }
  if (
    !NAME_PATTERN.test(exampleResource) ||
    (values.ai !== undefined && values.agent !== undefined) ||
    values.wire ||
    values.force ||
    values.permission ||
    values['group-label']
  ) {
    console.error(
      `✗ --${exampleKind} 需要小写 kebab-case 资源名，只能搭配 --label、--group、--dry-run。`,
    )
    process.exit(1)
  }
  if (![contractAdminFileName, serviceFileName, join(featureDir, 'repo.ts')].every(existsSync)) {
    console.error(
      `✗ --${exampleKind} 仅适用于已有 CRUD，请先完成 admin.ts、service.ts 和 repo.ts。`,
    )
    process.exit(1)
  }
  const filename = `${exampleKind}.ts`
  if (
    existsSync(join(featureDir, filename)) ||
    existsSync(join(featureDir, filename + '.example'))
  ) {
    console.error(`✗ 已有 ${filename} 或 ${filename}.example，未写入任何内容。`)
    process.exit(1)
  }
}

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
  `import { implement, type ContractedRouter } from '@orpc/server'

import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import { transition${Pascal} } from './service.ts'

const adm${Pascal} = implement(adminContract.${camel})
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const adminRouter = {
  transition: adm${Pascal}.transition.handler(
    handlerGen(function* ({ input }) {
      return yield* transition${Pascal}(input)
    }),
  ),
} satisfies ContractedRouter<typeof adminContract.${camel}, AppRouterContext>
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
  `# ${label}（\`${name}\`）

当前接口根据请求中的 \`from\` 和 \`to\` 判断能否变更状态。草稿可以启用，启用后可以归档。接口会返回规范化后的编码和新状态，**不会查询或保存记录，也不会写入审计**。

脚手架的基础命令是 \`${sliceCommand}\`。文件已生成，接下来按业务修改契约和实现。

- \`libs/contract/src/domains/${domainSubpath}/\` 下的 \`schema.ts\` 定义输入、输出和状态，\`admin.ts\` 声明管理端接口与权限。
- \`apps/api/src/features/${featureSubpath}/\` 下的 [logic.ts](./logic.ts) 判断状态变化，[service.ts](./service.ts) 处理结果和业务错误，[router.ts](./router.ts) 绑定接口。修改规则时同步更新 [属性测试](./logic.property.test.ts)。

这两个目录都由注册表自动发现，无需新建 \`index.ts\`。管理端路由已挂 \`requireAuthMiddleware\`，服务需要当前用户时用 \`yield* CurrentActor\`。公开路由不挂这个中间件。

## 注册接口和权限

如果生成时用了 \`--wire\` 且命令成功，直接[验证接口](#验证接口)。

没有使用 \`--wire\` 时，先检查 \`${permission}\` 是否已注册。已有权限可直接复用。新增权限时，在 \`libs/contract/src/domains/${domainSubpath}/permissions.ts\` 写入下面的声明。若文件已存在，只需把新条目加到原有的 \`permissions\` 中。

\`\`\`ts
${permissionSource.trimEnd()}
\`\`\`

在仓库根目录刷新注册表，再同步 Cedar Schema。

\`\`\`bash
pnpm gen
pnpm --filter @verluma/authz authz:sync
\`\`\`

\`pnpm dev:api\` 启动后，Vite 插件也会刷新注册表。以下文件由工具维护，不要手动修改。

- \`libs/contract/src/domains.gen.ts\`
- \`libs/contract/src/permissions.gen.ts\`
- \`apps/api/src/composition/routers.gen.ts\`
- \`apps/api/src/composition/modules.gen.ts\`

## 验证接口

\`\`\`bash
pnpm context ${featureSubpath} --json
pnpm test apps/api/src/features/${featureSubpath}/logic.property.test.ts
pnpm check:static
\`\`\`

先核对领域目录和权限。属性测试只检查纯函数，接口还要单独试。用具备 \`${permission}\` 的账号登录，在非生产 API 的 \`/doc\` 选择「管理端（admin）」，找到 \`POST /admin/${camel}/transition\`，提交这个请求体。

\`\`\`json
{ "json": { "code": "Demo_01", "from": "draft", "to": "active" } }
\`\`\`

响应中的 \`json\` 应为 \`{ "code": "demo_01", "status": "active" }\`。再把 \`from\` 改为 \`archived\`，应收到 \`409\` 和 \`STATE_TRANSITION_CONFLICT\`。

## 需要保存数据时

按业务需要选择相近的实现。契约在 \`libs/contract/src/domains/\`，后端在 \`apps/api/src/features/\`。

| 参考切片 | 可以参考的做法 |
| --- | --- |
| \`params\` | 单表读写、页码分页和游标分页 |
| \`roles\` | 软删除时检查关联用户，提交后清除权限缓存 |
| \`users\` | 限制可见范围，在同一事务中写入业务数据和审计 |

1. 在 \`libs/db/src/schema/\` 用 \`baseColumns\` 定义并导出表，补齐字段注释。运行 \`pnpm gen\`，再用 \`pnpm --filter @verluma/db db:generate\` 生成结构迁移。审查 SQL 后，运行 \`pnpm --filter @verluma/db db:comments:generate\` 生成注释迁移，再用 \`pnpm --filter @verluma/db db:check-ddl\` 检查 DDL。
2. 新增 \`repo.ts\`，通过 \`DbService\` 执行 Drizzle 查询。状态变更时把记录 ID 和旧状态写进同一条 \`UPDATE ... WHERE ... RETURNING ...\`。若记录已被别人更新，服务应返回 \`409\`。
3. 建表后，在契约 \`admin.ts\` 里用 \`#core/audit\` 的 \`audited(...)\` 声明需要审计的写操作。不规则复数或跨表操作需指定 \`resource\`，已发布接口改名时用 \`action\` 保留原动作名。服务用 \`yield* AuditService\` 取得 \`audit\`，在同一事务中写业务数据并调用 \`audit.record(...)\`，无需手动登记数据库审计动作。
4. 补充服务测试。两个人同时启用同一条草稿时，检查只有一个人成功。让审计写入失败，检查业务数据也已回滚。最后运行 \`pnpm check\`。
${
  agentInstalled
    ? `
## 按需提供共享只读查询

\`agent.ts.example\` 不参与注册。实现 CRUD 后，按实际契约检查筛选、分页、行级范围和输出白名单。运行 \`pnpm context ${name} --json\` 核对已有能力，避免工具重名。审查后改名为 \`agent.ts\`，运行 \`pnpm gen\` 和 \`pnpm gen:check\`。默认不对外发布，开放前还需逐项审查员工委托、权限、审计和出站字段。
`
    : ''
}${
    aiInstalled
      ? `
## 按需接入内置助手

\`ai.ts.example\` 不参与注册。纯规则接口没有可查询的数据，保持关闭。实现 CRUD 后按实际契约核对路径、读写权限、输入与输出白名单，删除不需要的能力。单条查询、分页和保存回读均须遵守数据范围。仅允许预填，用户从原表单提交后再核验。

确认适用后改名为 \`ai.ts\`，按 \`extend-ai-capability\` 指引接入列表和编辑框，运行 \`pnpm gen\` 和 \`pnpm gen:check\`，测试缺权、范围外、字段投影、取消、保存和回执重放。
`
      : ''
  }
`,
)

if (exampleResource !== undefined) {
  generatedFiles.clear()
}
if (
  values.agent === undefined &&
  aiInstalled &&
  !existsSync(join(featureDir, 'ai.ts')) &&
  !existsSync(aiExample)
) {
  const resource = values.ai ?? name
  const entity = pascalCase(resource)
  generatedFiles.set(
    aiExample,
    `import { defineCrudAi } from '#shared/ai/crud'
import { adminContract } from '@verluma/contract'

import { find${entity}Repo } from './repo.ts'
import { get${entity}ByCode, list${Pascal} } from './service.ts'

export const createAiCapabilities = defineCrudAi({
  pathname: '/${group ?? 'system'}/${name}',
  title: ${quote(label)},
  permission: '${resource}:read',
  fields: ['id', 'code', 'name', 'status', 'revision'],
  search: ['keyword', 'status'],
  one: {
    name: 'find${entity}ByCode',
    contract: adminContract.${camel}.getByCode,
    input: ['code'],
    execute: ({ code }) => get${entity}ByCode(code),
  },
  list: {
    name: 'query${Pascal}',
    contract: adminContract.${camel}.list,
    execute: list${Pascal},
  },
  form: {
    permission: '${resource}:write',
    contract: adminContract.${camel}.create,
    input: ['code', 'name'],
    identity: ['code'],
    read: find${entity}Repo,
  },
})
`,
  )
}

if (
  values.ai === undefined &&
  agentInstalled &&
  !existsSync(join(featureDir, 'agent.ts')) &&
  !existsSync(agentExample)
) {
  const resource = values.agent ?? name
  const entity = pascalCase(resource)
  generatedFiles.set(
    agentExample,
    `import { defineAgentList, defineAgentQuery } from '#shared/agent-query'
import { ${entity}Schema, List${Pascal}InputSchema, UuidSchema } from '@verluma/contract'

import { get${entity}ById, list${Pascal} } from './service.ts'

// 核对实际契约、数据范围和输出白名单，删除不用的查询。默认不对外发布。
const fields = ${entity}Schema.shape

export const statusById = defineAgentQuery({
  name: 'get${entity}Status',
  description: ${quote('按 ID 核对' + label + '状态。')},
  required: '${resource}:read',
  shape: { id: UuidSchema },
  output: { id: fields.id, status: fields.status },
  execute: ({ id }) => get${entity}ById(id),
})

export const statuses = defineAgentList({
  name: 'query${Pascal}Status',
  description: ${quote('按状态分页核对' + label + '。')},
  required: '${resource}:read',
  shape: { status: List${Pascal}InputSchema.shape.status },
  output: { id: fields.id, status: fields.status },
  execute: (input) => list${Pascal}(List${Pascal}InputSchema.parse(input)),
})
`,
  )
}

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
        writeFileSync(file, content, {
          flag: file === aiExample || file === agentExample ? 'wx' : 'w',
        })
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

    if (values.agent !== undefined) {
      console.log(
        '示例未注册。核对查询范围、分页与字段白名单后再改名为 agent.ts，运行 pnpm gen。默认不对外发布。',
      )
      return 0
    }
    if (values.ai !== undefined) {
      console.log(
        '示例未注册。请核对契约、权限、字段白名单、范围和保存回读后再改名为 ai.ts，运行 pnpm gen。',
      )
      return 0
    }
    const formatTargets = [
      ...generatedFiles.keys(),
      ...wiredFiles.map((entry) => entry.file),
    ].filter((file) => file !== aiExample && file !== agentExample)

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
    console.log(
      `  1. 查看 apps/api/src/features/${featureSubpath}/README.md，确认权限和路由已注册。`,
    )
    console.log(
      `  2. pnpm test apps/api/src/features/${featureSubpath}/logic.property.test.ts && pnpm check:static`,
    )
    console.log(
      '  3. 按业务修改 schema.ts、logic.ts 和测试。需要保存数据时，参考 params、roles 或 users。',
    )
  }),
)
