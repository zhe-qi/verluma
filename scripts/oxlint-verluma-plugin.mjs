import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SYNC_IO_METHODS = new Set([
  'readFileSync',
  'writeFileSync',
  'appendFileSync',
  'mkdirSync',
  'rmSync',
  'unlinkSync',
  'existsSync',
  'statSync',
  'lstatSync',
  'readdirSync',
  'copyFileSync',
  'renameSync',
  'execSync',
  'spawnSync',
  'execFileSync',
])

/** 匹配硬编码 ISO 8601 时间戳（如 '2026-11-25T00:00:00Z' 或 '1970-01-01 00:00:00+00:00'） */
const HARDCODED_ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/

/** 纯函数核心（logic.ts）的越界依赖：Effect、基础设施、DB Schema、Node 内置副作用 */
const LOGIC_FORBIDDEN_IMPORTS = [
  {
    matches: (specifier) => specifier === 'effect' || specifier.startsWith('effect/'),
    message:
      '纯函数核心（logic.ts）不得依赖 Effect：请返回普通值，由 service.ts 用 Effect.gen 抬升为 Effect。',
  },
  {
    matches: (specifier) => specifier.startsWith('#infra/'),
    message: '纯函数核心（logic.ts）不得依赖基础设施适配器：IO 调用必须留在 service.ts。',
  },
  {
    matches: (specifier) => specifier === '@verluma/db' || specifier.startsWith('@verluma/db/'),
    message: '纯函数核心（logic.ts）不得依赖数据库 Schema：请让 repo.ts 先投影为纯数据入参。',
  },
  {
    matches: (specifier) => specifier.startsWith('node:'),
    message: '纯函数核心（logic.ts）不得依赖 Node 内置模块：纯函数不应含任何副作用。',
  },
]

/** 壳层（service.ts）的越界依赖：裸 Drizzle 与表列对象 */
const SERVICE_FORBIDDEN_IMPORTS = [
  {
    matches: (specifier) => specifier === 'drizzle-orm' || specifier.startsWith('drizzle-orm/'),
    message: '壳层（service.ts）不得直接拼 SQL：查询与条件原子更新只允许写在 repo.ts。',
  },
  {
    matches: (specifier) =>
      specifier === '@verluma/db/schema' || specifier.startsWith('@verluma/db/schema/'),
    message:
      '壳层（service.ts）不得依赖数据库列对象：把 resolveDataScope() 的纯计划交给 repo.ts 投影。',
  },
  {
    matches: (specifier) =>
      specifier === '#shared/scope-sql' || specifier === '#shared/sql-filters',
    message:
      '壳层（service.ts）不得依赖 Drizzle SQL 适配器：纯数据范围请用 #shared/scope-plan，SQL 谓词仅允许出现在 repo.ts。',
  },
]

/** 出站适配器（repo.ts）的越界依赖：除 DbService 之外的副作用端口与鉴权包 */
const REPO_FORBIDDEN_IMPORTS = [
  {
    matches: (specifier) => specifier.startsWith('#infra/') && specifier !== '#infra/db.layer',
    message: 'repo 只允许依赖 DbService；审计/鉴权/存储/队列等副作用端口必须留在 service.ts。',
  },
  {
    matches: (specifier) =>
      specifier === '@verluma/authz' || specifier.startsWith('@verluma/authz/'),
    message: 'repo 不得依赖鉴权包：行级数据范围由 service.ts 产出纯计划后传入。',
  },
]

/**
 * 从契约作用域单一真理源 `libs/contract/src/scopes.ts` 解析 `auth: 'authenticated'` 的 scope，
 * 动态构建受保护契约集合（`<scope>Contract`）；解析失败时回退到 admin/client 保守集合。
 */
function loadAuthenticatedContractNames() {
  const fallback = new Set(['adminContract', 'clientContract'])
  try {
    const scopesPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      'libs',
      'contract',
      'src',
      'scopes.ts',
    )
    const source = readFileSync(scopesPath, 'utf8')
    const body = source.match(/SCOPE_DEFINITIONS\s*=\s*\{([\s\S]*?)\}\s*as const/)?.[1]
    if (!body) {
      return fallback
    }
    const names = new Set()
    const entryRe = /([A-Za-z0-9_]+)\s*:\s*\{([^{}]*)\}/g
    let match = entryRe.exec(body)
    while (match !== null) {
      const [, scopeName, inner] = match
      if (scopeName && inner && /auth\s*:\s*['"]authenticated['"]/.test(inner)) {
        names.add(`${scopeName}Contract`)
      }
      match = entryRe.exec(body)
    }
    return names.size > 0 ? names : fallback
  } catch {
    return fallback
  }
}

const AUTHENTICATED_CONTRACT_NAMES = loadAuthenticatedContractNames()

/** 读取当前文件路径（oxlint 的 ESLint 兼容上下文） */
function currentFilename(context) {
  if (typeof context.filename === 'string' && context.filename.length > 0) {
    return context.filename
  }
  if (typeof context.getFilename === 'function') {
    return context.getFilename()
  }
  return ''
}

/**
 * 生成「按文件名限定」的 import 禁手规则：只有目标文件命中正则时才启用。
 * 纯函数核心 / 壳层 / 适配器的边界因此能被静态工具机械拦截，而不只是写在文档里。
 */
function createImportGuardRule(filePattern, forbiddenImports) {
  return {
    meta: {
      type: 'problem',
      docs: { description: 'Enforce FCIS/hexagonal boundaries on feature slice files.' },
      schema: [],
    },
    create(context) {
      if (!filePattern.test(currentFilename(context))) {
        return {}
      }
      return {
        ImportDeclaration(node) {
          const specifier = node.source.value
          if (typeof specifier !== 'string') {
            return
          }
          const violation = forbiddenImports.find((rule) => rule.matches(specifier))
          if (violation) {
            context.report({ node, message: violation.message })
          }
        },
      }
    },
  }
}

function calledMember(node) {
  return node?.type === 'CallExpression' && node.callee.type === 'MemberExpression'
    ? node.callee
    : undefined
}

function memberName(member) {
  return member?.computed ? member.property.value : member?.property.name
}

const DRIZZLE_WRITE_CHAIN_METHODS = new Set([
  'set',
  'from',
  'innerJoin',
  'leftJoin',
  'rightJoin',
  'fullJoin',
  'returning',
  '$dynamic',
  'where',
])

function hasDrizzleWriteWhere(node) {
  let call = node
  let condition
  while (call.parent?.type === 'MemberExpression' && call.parent.object === call) {
    const member = call.parent
    const next = member.parent
    const method = memberName(member)
    if (calledMember(next) !== member || !DRIZZLE_WRITE_CHAIN_METHODS.has(method)) {
      break
    }
    if (method === 'where') {
      condition = next.arguments[0]
    }
    call = next
  }
  // 动态查询允许重复调用 where，Drizzle 以最后一次调用为准。
  return (
    condition &&
    !(condition.type === 'Identifier' && condition.name === 'undefined') &&
    !(condition.type === 'UnaryExpression' && condition.operator === 'void') &&
    !(condition.type === 'Literal' && condition.value === null)
  )
}

/** @type {import('vite-plus/lint/plugins').Plugin} */
const plugin = {
  meta: {
    name: 'verluma',
  },
  rules: {
    'require-drizzle-write-where': {
      meta: {
        type: 'problem',
        docs: { description: 'Drizzle 的更新和删除必须在调用链内显式限定写入范围。' },
        schema: [],
      },
      create(context) {
        const databaseTypes = new Set([
          'DrizzleDb',
          'SeedDb',
          'PgAsyncDatabase',
          'PgAsyncTransaction',
        ])

        const definition = (identifier) => {
          if (identifier?.type !== 'Identifier') {
            return undefined
          }
          let scope = context.sourceCode.getScope(identifier)
          while (scope) {
            const binding = scope.set.get(identifier.name)
            if (binding) {
              return binding.defs[0]
            }
            scope = scope.upper
          }
          return undefined
        }

        const importedFrom = (identifier, name, source) => {
          const binding = definition(identifier)
          return (
            binding?.node.type === 'ImportSpecifier' &&
            binding.node.imported.name === name &&
            source.test(binding.parent.source.value)
          )
        }

        const isDbService = (receiver) => {
          const binding = definition(receiver)
          const init = binding?.node.init
          return (
            binding?.name.typeAnnotation?.typeAnnotation.typeName?.name === 'DbServiceShape' ||
            (init?.type === 'YieldExpression' &&
              init.delegate &&
              importedFrom(init.argument, 'DbService', /(?:^|\/)db\.layer(?:\.ts)?$/))
          )
        }

        const isDrizzle = (receiver) => {
          const chain = calledMember(receiver)
          if (memberName(chain) === 'with') {
            return isDrizzle(chain.object)
          }

          const binding = definition(receiver)
          if (databaseTypes.has(binding?.name.typeAnnotation?.typeAnnotation.typeName?.name)) {
            return true
          }
          const init = binding?.node.init
          if (init?.type === 'CallExpression') {
            return importedFrom(init.callee, 'drizzle', /^drizzle-orm\//)
          }
          if (binding?.type !== 'Parameter' || binding.node.params[0] !== binding.name) {
            return false
          }

          // DbService.use 和 Drizzle.transaction 的第一个回调参数是实际的数据库对象。
          const callback = binding.node
          const call = callback.parent
          const member = calledMember(call)
          if (!member || call.arguments[0] !== callback) {
            return false
          }
          const method = memberName(member)
          return (
            (method === 'use' && isDbService(member.object)) ||
            (method === 'transaction' && isDrizzle(member.object))
          )
        }

        return {
          CallExpression(node) {
            const member = calledMember(node)
            const method = memberName(member)
            if (
              (method === 'update' || method === 'delete') &&
              isDrizzle(member.object) &&
              !hasDrizzleWriteWhere(node)
            ) {
              context.report({
                node: member.property,
                message: `Drizzle 的 .${method}() 调用链必须包含带查询条件的 .where()，以免误改或误删全表。`,
              })
            }
          },
        }
      },
    },
    'no-unbounded-concurrency': {
      meta: {
        type: 'problem',
        docs: {
          description: 'Disallow concurrency: "unbounded" in Effect.all / Effect.forEach.',
        },
        schema: [],
      },
      create(context) {
        return {
          Property(node) {
            const keyName =
              node.key.type === 'Identifier'
                ? node.key.name
                : node.key.type === 'Literal'
                  ? node.key.value
                  : null
            if (keyName !== 'concurrency') {
              return
            }
            // 无界并发三种等价写法：字符串 "unbounded"、Infinity 标识符、Number.POSITIVE_INFINITY。
            const isUnboundedString =
              node.value.type === 'Literal' && node.value.value === 'unbounded'
            const isInfinityIdent =
              node.value.type === 'Identifier' && node.value.name === 'Infinity'
            const isNumberPositiveInfinity =
              node.value.type === 'MemberExpression' &&
              !node.value.computed &&
              node.value.object.type === 'Identifier' &&
              node.value.object.name === 'Number' &&
              node.value.property.type === 'Identifier' &&
              node.value.property.name === 'POSITIVE_INFINITY'
            if (isUnboundedString || isInfinityIdent || isNumberPositiveInfinity) {
              context.report({
                node,
                message:
                  'Never use concurrency: "unbounded" / Infinity; set an explicit numeric limit to protect DB/Redis pools.',
              })
            }
          },
        }
      },
    },

    'no-bare-date': {
      meta: {
        type: 'problem',
        docs: {
          description: 'Disallow new Date() and Date.now() in backend code.',
        },
        schema: [],
      },
      create(context) {
        return {
          NewExpression(node) {
            if (node.callee.type === 'Identifier' && node.callee.name === 'Date') {
              context.report({
                node,
                message:
                  'Do not use bare new Date() in backend code; use Effect Clock + Temporal instead.',
              })
            }
          },
          CallExpression(node) {
            if (
              node.callee.type === 'MemberExpression' &&
              node.callee.object.type === 'Identifier' &&
              node.callee.object.name === 'Date' &&
              node.callee.property.type === 'Identifier' &&
              node.callee.property.name === 'now'
            ) {
              context.report({
                node,
                message:
                  'Do not call Date.now() in backend code; use Effect Clock so TestClock remains deterministic.',
              })
            }
          },
        }
      },
    },

    'no-temporal-now': {
      meta: {
        type: 'problem',
        docs: {
          description: 'Disallow Temporal.Now in backend code to preserve TestClock determinism.',
        },
        schema: [],
      },
      create(context) {
        return {
          MemberExpression(node) {
            if (
              node.object.type === 'Identifier' &&
              node.object.name === 'Temporal' &&
              node.property.type === 'Identifier' &&
              node.property.name === 'Now'
            ) {
              context.report({
                node,
                message:
                  'Do not call Temporal.Now directly; obtain current epoch from Effect Clock and convert to Temporal.',
              })
            }
          },
        }
      },
    },

    /**
     * 生产代码禁写硬编码 ISO 时间戳：防止在实体缺失或禁用裸 Date 时顺手塞入假时间占位兜底。
     * 测试与夹具文件通过 .oxlintrc.json overrides 放行。
     */
    'no-hardcoded-timestamp': {
      meta: {
        type: 'problem',
        docs: {
          description: 'Disallow hardcoded ISO timestamp literals in production source code.',
        },
        schema: [],
      },
      create(context) {
        const report = (node) => {
          context.report({
            node,
            message:
              '禁止在生产代码中硬编码 ISO 时间戳占位值：缺失记录请通过 Guard Clause 显式抛错（appError），需要当前时间请通过 Effect Clock 获取。',
          })
        }
        return {
          Literal(node) {
            if (typeof node.value === 'string' && HARDCODED_ISO_TIMESTAMP_RE.test(node.value)) {
              report(node)
            }
          },
          TemplateLiteral(node) {
            if (
              node.expressions.length === 0 &&
              node.quasis.length === 1 &&
              typeof node.quasis[0]?.value?.cooked === 'string' &&
              HARDCODED_ISO_TIMESTAMP_RE.test(node.quasis[0].value.cooked)
            ) {
              report(node)
            }
          },
        }
      },
    },

    'no-sync-io': {
      meta: {
        type: 'problem',
        docs: {
          description: 'Disallow blocking *Sync filesystem/process calls in request-path code.',
        },
        schema: [],
      },
      create(context) {
        return {
          CallExpression(node) {
            const name =
              node.callee.type === 'Identifier'
                ? node.callee.name
                : node.callee.type === 'MemberExpression' &&
                    node.callee.property.type === 'Identifier'
                  ? node.callee.property.name
                  : null
            if (name && SYNC_IO_METHODS.has(name)) {
              context.report({
                node,
                message: `Blocking synchronous IO (${name}) is forbidden in runtime code; use async APIs instead.`,
              })
            }
          },
        }
      },
    },

    'no-cross-feature-repo': {
      meta: {
        type: 'problem',
        docs: {
          description: 'Disallow importing another vertical slice repo.ts directly.',
        },
        schema: [],
      },
      create(context) {
        return {
          ImportDeclaration(node) {
            const specifier = node.source.value
            if (
              typeof specifier === 'string' &&
              (/(?:^|\/)\.\.\/[^/]+\/repo(?:\.ts|\.js)?$/.test(specifier) ||
                /^#features\/.+\/repo(?:\.ts|\.js)?$/.test(specifier))
            ) {
              context.report({
                node,
                message:
                  'Cross-feature repo.ts import is forbidden; depend on the target feature public index.ts service instead.',
              })
            }
          },
        }
      },
    },
    /**
     * WHERE 条件累加禁手：repo.ts 只允许把谓词一次性内联给 `and()` / `or()`。
     * drizzle 的 and()/or() 会自行丢弃 undefined 条件，`if + conditions.push` 属于多余脚手架。
     */
    'no-condition-push': {
      meta: {
        type: 'problem',
        docs: {
          description:
            'Disallow if + conditions.push accumulation in repo.ts; inline predicates into and()/or().',
        },
        schema: [],
      },
      create(context) {
        if (!/(?:^|[\\/])repo\.ts$/.test(currentFilename(context))) {
          return {}
        }
        return {
          CallExpression(node) {
            const callee = node.callee
            if (
              callee.type === 'MemberExpression' &&
              !callee.computed &&
              callee.object.type === 'Identifier' &&
              callee.object.name === 'conditions' &&
              callee.property.type === 'Identifier' &&
              callee.property.name === 'push'
            ) {
              context.report({
                node,
                message:
                  'Do not accumulate WHERE conditions with push(): drizzle and()/or() already drop undefined, so inline every predicate into a single and(...) call.',
              })
            }
          },
        }
      },
    },
    'no-io-in-logic': createImportGuardRule(/(?:^|[\\/])logic\.ts$/, LOGIC_FORBIDDEN_IMPORTS),

    'no-sql-in-service': createImportGuardRule(
      /(?:^|[\\/])service\.ts$/,
      SERVICE_FORBIDDEN_IMPORTS,
    ),

    'no-side-effects-in-repo': createImportGuardRule(
      /(?:^|[\\/])repo\.ts$/,
      REPO_FORBIDDEN_IMPORTS,
    ),

    /**
     * 禁止双重类型断言（如 `x as unknown as T`、`x as any as T`）：
     * 双重断言实质等同于 `as any`，会绕过编译器检查。
     * 请优先修复源/目标类型签名或改用运行时类型守卫；若确属上游三方库类型缺口，仅允许在单一 infra 边界使用 `oxlint-disable-next-line` 并写明原因。
     */
    'no-double-assertion': {
      meta: {
        type: 'problem',
        docs: {
          description:
            'Disallow double type assertions such as `as unknown as T` or `as any as T`.',
        },
        schema: [],
      },
      create(context) {
        const unwrapParens = (expr) => {
          let current = expr
          while (current && current.type === 'ParenthesizedExpression') {
            current = current.expression
          }
          return current
        }
        const check = (node) => {
          const inner = unwrapParens(node.expression)
          if (inner && (inner.type === 'TSAsExpression' || inner.type === 'TSTypeAssertion')) {
            context.report({
              node,
              message:
                '禁止双重类型断言（如 `as unknown as T`）：这等同于 `as any` 绕过类型检查。请修复接口签名或使用运行时类型守卫；若确属三方库类型缺口，请仅在单一 infra 边界加 `oxlint-disable-next-line` 并附原因。',
            })
          }
        }
        return {
          TSAsExpression: check,
          TSTypeAssertion: check,
        }
      },
    },

    /**
     * 禁止 `Effect.promise(...).pipe(..., Effect.ignore)` 与 `Effect.ignore(Effect.promise(...))`：
     * `Effect.promise` 会把 Promise rejection 转为 Defect（Die），而 `Effect.ignore` 只吞类型错误 E，
     * 对 Defect 完全无效，极易在资源释放 finalizer 中引发未捕获崩溃。
     */
    'no-empty-catch': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          ignored: '捕获异常后应恢复、隔离故障或提供诊断；确需忽略时用单行豁免说明原因。',
        },
      },
      create(context) {
        function isUndefinedValue(node) {
          if (node?.type === 'Identifier' && node.name === 'undefined') {
            return context.sourceCode.isGlobalReference(node)
          }
          return (
            node?.type === 'UnaryExpression' &&
            node.operator === 'void' &&
            node.argument.type === 'Literal' &&
            node.argument.value === 0
          )
        }

        function checkBody(body, promiseHandler) {
          if (body.type !== 'BlockStatement') {
            if (isUndefinedValue(body)) {
              context.report({ node: body, messageId: 'ignored' })
            }
            return
          }
          const statements = body.body.filter((statement) => statement.type !== 'EmptyStatement')
          if (statements.length === 0) {
            context.report({ node: body, messageId: 'ignored' })
            return
          }
          const [first] = statements
          if (
            statements.length === 1 &&
            first.type === 'ReturnStatement' &&
            (!first.argument || (promiseHandler && isUndefinedValue(first.argument)))
          ) {
            context.report({ node: first, messageId: 'ignored' })
          }
        }

        return {
          CatchClause(node) {
            checkBody(node.body, false)
          },
          CallExpression(node) {
            const {
              callee,
              arguments: [handler],
            } = node
            if (
              callee.type !== 'MemberExpression' ||
              (callee.computed ? callee.property.value : callee.property.name) !== 'catch'
            ) {
              return
            }
            if (
              handler?.type === 'ArrowFunctionExpression' ||
              handler?.type === 'FunctionExpression'
            ) {
              checkBody(handler.body, true)
            }
          },
        }
      },
    },
    'no-promise-ignore': {
      meta: {
        type: 'problem',
        docs: {
          description:
            'Disallow Effect.ignore on Effect.promise (which turns rejections into uncaught Defects).',
        },
        schema: [],
      },
      create(context) {
        const isEffectMemberCall = (node, method) =>
          node &&
          node.type === 'CallExpression' &&
          node.callee.type === 'MemberExpression' &&
          !node.callee.computed &&
          node.callee.object.type === 'Identifier' &&
          node.callee.object.name === 'Effect' &&
          node.callee.property.type === 'Identifier' &&
          node.callee.property.name === method

        const isEffectIgnoreRef = (node) =>
          node &&
          ((node.type === 'MemberExpression' &&
            !node.computed &&
            node.object.type === 'Identifier' &&
            node.object.name === 'Effect' &&
            node.property.type === 'Identifier' &&
            node.property.name === 'ignore') ||
            isEffectMemberCall(node, 'ignore'))

        const message =
          'Effect.promise 拒绝时会产生 Defect（Die），Effect.ignore 只吞类型错误 E、不会吞掉 Defect！请改用 `Effect.tryPromise(...).pipe(Effect.ignore)` 或 `Effect.ignoreCause`。'

        return {
          CallExpression(node) {
            // 形态 1：Effect.promise(...).pipe(..., Effect.ignore)
            if (
              node.callee.type === 'MemberExpression' &&
              !node.callee.computed &&
              node.callee.property.type === 'Identifier' &&
              node.callee.property.name === 'pipe' &&
              isEffectMemberCall(node.callee.object, 'promise') &&
              node.arguments.some(isEffectIgnoreRef)
            ) {
              context.report({ node, message })
              return
            }
            // 形态 2：Effect.ignore(Effect.promise(...))
            if (
              isEffectMemberCall(node, 'ignore') &&
              isEffectMemberCall(node.arguments[0], 'promise')
            ) {
              context.report({ node, message })
            }
          },
        }
      },
    },

    /**
     * 禁止在 `Effect.gen` / `Effect.fn` / `Effect.fnUntraced` 生成器函数体内直接使用 JS `try/catch/finally`：
     * `yield*` 失败或被中断时走 Effect 纤维短路，JS `catch` 与 `finally` 块根本不会执行。
     */
    'no-try-in-effect-gen': {
      meta: {
        type: 'problem',
        docs: {
          description:
            'Disallow JS try/catch/finally directly inside Effect.gen / Effect.fn generator bodies.',
        },
        schema: [],
      },
      create(context) {
        const isEffectGenParent = (fnNode) => {
          if (!fnNode.generator) {
            return false
          }
          const parent = fnNode.parent
          if (!parent || parent.type !== 'CallExpression') {
            return false
          }
          const callee = parent.callee
          // Effect.gen(function* () {}) / Effect.fnUntraced(function* () {})
          if (
            callee.type === 'MemberExpression' &&
            !callee.computed &&
            callee.object.type === 'Identifier' &&
            callee.object.name === 'Effect' &&
            callee.property.type === 'Identifier' &&
            (callee.property.name === 'gen' || callee.property.name === 'fnUntraced')
          ) {
            return true
          }
          // Effect.fn('name')(function* () {})
          if (
            callee.type === 'CallExpression' &&
            callee.callee.type === 'MemberExpression' &&
            !callee.callee.computed &&
            callee.callee.object.type === 'Identifier' &&
            callee.callee.object.name === 'Effect' &&
            callee.callee.property.type === 'Identifier' &&
            callee.callee.property.name === 'fn'
          ) {
            return true
          }
          return false
        }

        const fnStack = []
        const enterFn = (node) => {
          fnStack.push(isEffectGenParent(node))
        }
        const exitFn = () => {
          fnStack.pop()
        }

        return {
          FunctionExpression: enterFn,
          'FunctionExpression:exit': exitFn,
          ArrowFunctionExpression: enterFn,
          'ArrowFunctionExpression:exit': exitFn,
          FunctionDeclaration: enterFn,
          'FunctionDeclaration:exit': exitFn,
          TryStatement(node) {
            if (fnStack.length > 0 && fnStack[fnStack.length - 1] === true) {
              context.report({
                node,
                message:
                  '禁止在 Effect.gen / Effect.fn 生成器体内使用 JS try/catch/finally：yield* 失败或中断时不会进入 catch/finally。请改用 Effect.exit / Effect.catch / Effect.ensuring / Effect.acquireUseRelease。',
              })
            }
          },
        }
      },
    },

    /**
     * 禁止把 Effect `Cause` 直接传给 `String(...)`（如 `String(exit.cause)` 或 `Effect.catchCause((cause) => String(cause))`）：
     * `String(cause)` 会输出原始内部结构 `Cause([Fail(...)])`，请统一使用 `Cause.pretty(cause)`。
     */
    'no-string-cause': {
      meta: {
        type: 'problem',
        docs: {
          description: 'Disallow String(cause) on Effect Cause values; use Cause.pretty(cause).',
        },
        schema: [],
      },
      create(context) {
        let importsEffect = false
        const causeParamStack = []

        const isCatchCauseCallback = (fnNode) => {
          const parent = fnNode.parent
          return (
            parent &&
            parent.type === 'CallExpression' &&
            parent.callee.type === 'MemberExpression' &&
            !parent.callee.computed &&
            parent.callee.object.type === 'Identifier' &&
            parent.callee.object.name === 'Effect' &&
            parent.callee.property.type === 'Identifier' &&
            parent.callee.property.name === 'catchCause' &&
            parent.arguments[0] === fnNode
          )
        }

        const enterFn = (node) => {
          const names = new Set()
          if (isCatchCauseCallback(node) && node.params[0]?.type === 'Identifier') {
            names.add(node.params[0].name)
          }
          causeParamStack.push(names)
        }
        const exitFn = () => {
          causeParamStack.pop()
        }
        const isTrackedCauseIdent = (name) => causeParamStack.some((paramSet) => paramSet.has(name))

        return {
          ImportDeclaration(node) {
            if (node.source.value === 'effect' || String(node.source.value).startsWith('effect/')) {
              importsEffect = true
            }
          },
          FunctionExpression: enterFn,
          'FunctionExpression:exit': exitFn,
          ArrowFunctionExpression: enterFn,
          'ArrowFunctionExpression:exit': exitFn,
          CallExpression(node) {
            if (
              !importsEffect ||
              node.callee.type !== 'Identifier' ||
              node.callee.name !== 'String' ||
              node.arguments.length !== 1
            ) {
              return
            }
            const arg = node.arguments[0]
            const isMemberCause =
              arg.type === 'MemberExpression' &&
              !arg.computed &&
              arg.property.type === 'Identifier' &&
              arg.property.name === 'cause'
            // 区分 Effect `Cause` 与原生 JS `Error.cause`：`err.cause` / `error.cause` /
            // `e.cause` / `ex.cause` / `exception.cause` 或以 `Error` 结尾的标识符属于标准
            // Error 对象，`String(err.cause)` 是合法用法，必须放行，避免误报。
            const isObviousErrorObject = (object) => {
              if (object.type !== 'Identifier') {
                return false
              }
              const name = object.name
              return (
                name === 'err' ||
                name === 'error' ||
                name === 'e' ||
                name === 'ex' ||
                name === 'exception' ||
                name.endsWith('Error')
              )
            }
            // 仅当成员访问对象不是明显原生 Error 命名时，才当作 Effect Exit 类
            // （如 `exit.cause` / `result.cause`）拦截。
            const isEffectCauseMember = isMemberCause && !isObviousErrorObject(arg.object)
            const isCatchCauseIdent = arg.type === 'Identifier' && isTrackedCauseIdent(arg.name)
            if (isEffectCauseMember || isCatchCauseIdent) {
              context.report({
                node,
                message:
                  '禁止用 String(cause) 序列化 Effect Cause：请改用 Cause.pretty(cause) 输出可读错误摘要。',
              })
            }
          },
        }
      },
    },

    /**
     * 禁止在 Effect 内部嵌套调用 `Effect.runPromise*` / `runtime.runPromise*`：
     * 在 Effect.gen / Effect.tryPromise / Effect.promise 内部重新桥接回 Promise 会切断 Fiber 中断传播与上下文；
     * 请直接 `yield*` 组合或使用 `runtime.contextEffect`。
     */
    'no-nested-run-promise': {
      meta: {
        type: 'problem',
        docs: {
          description:
            'Disallow calling runPromise/runPromiseExit inside Effect.gen or Effect.tryPromise/Effect.promise callbacks.',
        },
        schema: [],
      },
      create(context) {
        const RUN_METHODS = new Set([
          'runPromise',
          'runPromiseExit',
          'runPromiseWith',
          'runPromiseExitWith',
          'runSync',
        ])

        const isDirectEffectBody = (fnNode) => {
          const parent = fnNode.parent
          if (!parent) {
            return false
          }
          // Effect.gen(function* () {}) / Effect.fnUntraced(function* () {}) / Effect.promise(() => ...) / Effect.tryPromise(() => ...)
          if (parent.type === 'CallExpression') {
            const callee = parent.callee
            if (
              callee.type === 'MemberExpression' &&
              !callee.computed &&
              callee.object.type === 'Identifier' &&
              callee.object.name === 'Effect' &&
              callee.property.type === 'Identifier' &&
              (callee.property.name === 'gen' ||
                callee.property.name === 'fnUntraced' ||
                callee.property.name === 'promise' ||
                callee.property.name === 'tryPromise')
            ) {
              return true
            }
            if (
              callee.type === 'CallExpression' &&
              callee.callee.type === 'MemberExpression' &&
              !callee.callee.computed &&
              callee.callee.object.type === 'Identifier' &&
              callee.callee.object.name === 'Effect' &&
              callee.callee.property.type === 'Identifier' &&
              callee.callee.property.name === 'fn'
            ) {
              return true
            }
          }
          // Effect.tryPromise({ try: () => ... })
          if (
            parent.type === 'Property' &&
            parent.key.type === 'Identifier' &&
            parent.key.name === 'try' &&
            parent.parent?.type === 'ObjectExpression' &&
            parent.parent.parent?.type === 'CallExpression'
          ) {
            const callee = parent.parent.parent.callee
            if (
              callee.type === 'MemberExpression' &&
              !callee.computed &&
              callee.object.type === 'Identifier' &&
              callee.object.name === 'Effect' &&
              callee.property.type === 'Identifier' &&
              callee.property.name === 'tryPromise'
            ) {
              return true
            }
          }
          return false
        }

        const fnStack = []
        const enterFn = (node) => {
          fnStack.push(isDirectEffectBody(node))
        }
        const exitFn = () => {
          fnStack.pop()
        }

        return {
          FunctionExpression: enterFn,
          'FunctionExpression:exit': exitFn,
          ArrowFunctionExpression: enterFn,
          'ArrowFunctionExpression:exit': exitFn,
          FunctionDeclaration: enterFn,
          'FunctionDeclaration:exit': exitFn,
          CallExpression(node) {
            if (fnStack.length === 0 || fnStack[fnStack.length - 1] !== true) {
              return
            }
            const callee = node.callee
            if (
              callee.type === 'MemberExpression' &&
              !callee.computed &&
              callee.property.type === 'Identifier' &&
              RUN_METHODS.has(callee.property.name)
            ) {
              context.report({
                node,
                message:
                  '禁止在 Effect.gen / Effect.fn / Effect.tryPromise 内部嵌套调用 runPromise*：请直接 yield* 组合 Effect 或使用 runtime.contextEffect，避免切断中断信号与上下文。',
              })
            }
          },
        }
      },
    },

    /**
     * 禁止业务切片（`apps/api/src/features/**`）直接导入或调用 `requireAuthenticatedUser`：
     * 已认证路由已统一由 `requireAuthMiddleware` 校验并注入 `CurrentActor`，
     * 防止 AI 后续新增切片时回归到每个 service 手写 `yield* requireAuthenticatedUser` 的旧样板。
     */
    'no-require-auth-in-feature': {
      meta: {
        type: 'problem',
        docs: {
          description:
            'Disallow importing or referencing requireAuthenticatedUser inside apps/api/src/features/**; use CurrentActor via requireAuthMiddleware.',
        },
        schema: [],
      },
      create(context) {
        if (
          !/(?:^|[\\/])apps[\\/]api[\\/]src[\\/]features[\\/].+\.ts$/.test(currentFilename(context))
        ) {
          return {}
        }
        const message =
          '业务切片严禁直接调用 requireAuthenticatedUser：请在 admin/client 的 router.ts 挂 .use(requireAuthMiddleware)，service.ts 需要认证主体时改用 yield* CurrentActor。'
        return {
          ImportDeclaration(node) {
            for (const specifier of node.specifiers) {
              if (
                specifier.type === 'ImportSpecifier' &&
                specifier.imported.type === 'Identifier' &&
                specifier.imported.name === 'requireAuthenticatedUser'
              ) {
                context.report({ node: specifier, message })
              }
            }
          },
          MemberExpression(node) {
            if (
              !node.computed &&
              node.property.type === 'Identifier' &&
              node.property.name === 'requireAuthenticatedUser'
            ) {
              context.report({ node, message })
            }
          },
        }
      },
    },

    /**
     * 强制业务切片 `router.ts` 中所有 `auth: 'authenticated'` 作用域的契约实现器挂载 `.use(requireAuthMiddleware)`：
     * 受保护作用域集合动态从 `libs/contract/src/scopes.ts` 同步，防止不需要 `actor` 的接口遗漏认证中间件导致写法漂移；
     * 公开作用域（如 `publicContract`）不受约束。
     */
    'require-auth-middleware-on-router': {
      meta: {
        type: 'problem',
        docs: {
          description:
            'Require authenticated contract implementers in features/**/router.ts to attach .use(requireAuthMiddleware).',
        },
        schema: [],
      },
      create(context) {
        if (
          !/(?:^|[\\/])apps[\\/]api[\\/]src[\\/]features[\\/].+[\\/]router\.ts$/.test(
            currentFilename(context),
          )
        ) {
          return {}
        }

        const isAuthenticatedContractExpr = (expr) => {
          if (!expr) {
            return false
          }
          if (expr.type === 'Identifier') {
            return AUTHENTICATED_CONTRACT_NAMES.has(expr.name)
          }
          if (expr.type === 'MemberExpression') {
            return isAuthenticatedContractExpr(expr.object)
          }
          return false
        }

        const hasRequireAuthMiddlewareInChain = (callNode) => {
          let current = callNode
          while (current.parent) {
            const parent = current.parent
            if (
              parent.type === 'MemberExpression' &&
              parent.object === current &&
              parent.parent?.type === 'CallExpression' &&
              parent.parent.callee === parent
            ) {
              const outerCall = parent.parent
              if (
                !parent.computed &&
                parent.property.type === 'Identifier' &&
                parent.property.name === 'use' &&
                outerCall.arguments.some(
                  (arg) => arg.type === 'Identifier' && arg.name === 'requireAuthMiddleware',
                )
              ) {
                return true
              }
              current = outerCall
              continue
            }
            break
          }
          return false
        }

        return {
          CallExpression(node) {
            if (node.callee.type !== 'Identifier' || node.callee.name !== 'implement') {
              return
            }
            const firstArg = node.arguments[0]
            if (!isAuthenticatedContractExpr(firstArg)) {
              return
            }
            if (!hasRequireAuthMiddlewareInChain(node)) {
              context.report({
                node,
                message:
                  '受保护的契约路由必须挂载 .use(requireAuthMiddleware) 以注入 CurrentActor，避免写法漂移与认证上下文缺失。',
              })
            }
          },
        }
      },
    },

    /**
     * 禁止业务切片 `service.ts` 用同一判别字段（status/kind/state）的连续 if 瀑布映射错误：
     * if 缺省即落到成功分支，repo 新增状态会被静默吞掉；
     * 统一改用 `match(x).with(...).exhaustive()`，让漏处理的状态在编译期报错。
     */
    'no-discriminant-if-chain': {
      meta: {
        type: 'problem',
        docs: {
          description:
            'Prefer match().exhaustive() over non-exhaustive if / else-if chains or switch on status / kind / state in features/**/service.ts.',
        },
        schema: [],
      },
      create(context) {
        if (
          !/(?:^|[\\/])apps[\\/]api[\\/]src[\\/]features[\\/](?:.+[\\/])?service\.ts$/.test(
            currentFilename(context),
          )
        ) {
          return {}
        }

        const DISCRIMINANTS = new Set(['status', 'kind', 'state'])

        const subjectKey = (node) => {
          if (!node) {
            return null
          }
          if (node.type === 'Identifier') {
            return node.name
          }
          if (node.type === 'ThisExpression') {
            return 'this'
          }
          if (
            node.type === 'MemberExpression' &&
            !node.computed &&
            node.object.type === 'Identifier' &&
            node.property.type === 'Identifier'
          ) {
            return `${node.object.name}.${node.property.name}`
          }
          return null
        }

        // 命中 `x.status/kind/state === '字面量'`（或 !==）时返回判别主体与字段名
        const discriminantTest = (stmt) => {
          if (!stmt || stmt.type !== 'IfStatement') {
            return null
          }
          const test = stmt.test
          if (test.type !== 'BinaryExpression') {
            return null
          }
          if (test.operator !== '===' && test.operator !== '!==') {
            return null
          }
          for (const [member, literal] of [
            [test.left, test.right],
            [test.right, test.left],
          ]) {
            if (
              member.type === 'MemberExpression' &&
              !member.computed &&
              member.property.type === 'Identifier' &&
              DISCRIMINANTS.has(member.property.name) &&
              literal.type === 'Literal' &&
              typeof literal.value === 'string'
            ) {
              const key = subjectKey(member.object)
              if (key) {
                return { key, prop: member.property.name }
              }
            }
          }
          return null
        }

        const sameDiscriminant = (stmt, info) => {
          const other = discriminantTest(stmt)
          return other !== null && other.key === info.key && other.prop === info.prop
        }

        const isAlternateChild = (node) =>
          node.parent && node.parent.type === 'IfStatement' && node.parent.alternate === node

        // 同一语句块内「连续」的同判别 if 瀑布（首节点才命中，避免一处报多条）
        const hasSiblingChain = (node) => {
          const info = discriminantTest(node)
          if (!info) {
            return false
          }
          const parent = node.parent
          if (!parent || !Array.isArray(parent.body)) {
            return false
          }
          const index = parent.body.indexOf(node)
          if (index < 0) {
            return false
          }
          if (index > 0 && sameDiscriminant(parent.body[index - 1], info)) {
            return false
          }
          let runLength = 0
          for (let i = index; i < parent.body.length; i += 1) {
            if (!sameDiscriminant(parent.body[i], info)) {
              break
            }
            runLength += 1
          }
          return runLength >= 2
        }

        // `if ... else if ... else if ...` 链上相邻节点是否复用同一判别字段
        const hasAlternateChain = (root) => {
          let current = root
          let prev = null
          while (current && current.type === 'IfStatement') {
            const info = discriminantTest(current)
            if (info && prev && info.key === prev.key && info.prop === prev.prop) {
              return true
            }
            prev = info
            current = current.alternate
          }
          return false
        }

        const isDiscriminantSwitch = (node) => {
          const disc = node.discriminant
          if (disc.type === 'MemberExpression') {
            return (
              !disc.computed &&
              disc.property.type === 'Identifier' &&
              DISCRIMINANTS.has(disc.property.name)
            )
          }
          return disc.type === 'Identifier' && DISCRIMINANTS.has(disc.name)
        }

        return {
          IfStatement(node) {
            // else-if 是嵌套在 alternate 上的，交由链头的根 if 统一判定
            if (isAlternateChild(node)) {
              return
            }
            if (!hasSiblingChain(node) && !hasAlternateChain(node)) {
              return
            }
            context.report({
              node,
              message:
                '同一判别字段的连续 if / else-if 分支请改用 match(x).with(...).exhaustive() 收口：if 缺省即落到成功分支，repo 新增状态会被静默吞掉；exhaustive 可让漏处理在编译期暴露。',
            })
          },
          SwitchStatement(node) {
            if (!isDiscriminantSwitch(node)) {
              return
            }
            if (node.cases.some((c) => c.test === null)) {
              return
            }
            context.report({
              node,
              message:
                '对判别字段（status/kind/state）的 switch 缺少 default 分支：非穷举 switch 会静默吞掉新状态；请改用 match(x).exhaustive()，或补 default: assertNever(x)。',
            })
          },
        }
      },
    },

    /**
     * 纯函数核心（logic.ts）的读模型映射防回归：
     * 读模型行 → DTO 统一走 `#shared/row-types` 的 `createRowMapper(XxxSchema, [...])`（含联表/拼装字段时用 `XxxSchema.omit({ ... })` + `Parameters<>` 派生），
     * 按契约 `.shape` 零校验派生出白名单投影。
     * 拦截两类回退：
     * ① `{ ...row }` / `{ ...row.session }` / `{ ...user }` 展开原始入参透传（会泄漏库内部列）；
     * ② 逐字段手抄同名直拷 + `Instant.toString()`（纯 1:1 ≥ 2 字段含时间列，或任意同源同名直拷 ≥ 4 字段，即便夹杂拼装字段或位于 `.map()` 回调内）。
     */
    'prefer-row-mapper': {
      meta: {
        type: 'problem',
        docs: {
          description:
            'Prefer #shared/row-types createRowMapper (or Schema.omit) over hand-written row->DTO mappers or raw { ...row } passthrough in logic.ts.',
        },
        schema: [],
      },
      create(context) {
        if (!/(?:^|[\\/])logic\.ts$/.test(currentFilename(context))) {
          return {}
        }

        const SPREAD_MESSAGE =
          'logic.ts 的映射函数禁止展开原始入参（如 { ...row } / { ...user }），会泄漏 createdBy / updatedBy / deletedAt 等数据库内部列；请改用 #shared/row-types 的 createRowMapper(XxxSchema, [...])（含拼装字段时用 XxxSchema.omit({...})）。'
        const HANDCOPY_MESSAGE =
          '检测到逐字段手抄读模型映射，请改用 #shared/row-types 的 createRowMapper(XxxSchema, [...])（含额外拼装字段时用 XxxSchema.omit({...}) + Parameters<> 派生），避免与契约 Schema 重复维护字段清单。'

        const unwrapParen = (node) => {
          let current = node
          while (current && current.type === 'ParenthesizedExpression') {
            current = current.expression
          }
          return current
        }

        const unwrapChain = (node) => {
          const current = unwrapParen(node)
          if (current && current.type === 'ChainExpression') {
            return unwrapParen(current.expression)
          }
          return current
        }

        const isNullLiteral = (node) => {
          const current = unwrapParen(node)
          return current !== null && current.type === 'Literal' && current.value === null
        }

        // 提取纯标识符或非计算成员链的路径（如 `row`、`row.session`、`source.user`）
        const extractSourceKey = (node) => {
          const current = unwrapChain(node)
          if (!current) {
            return null
          }
          if (current.type === 'Identifier') {
            return current.name
          }
          if (
            current.type === 'MemberExpression' &&
            !current.computed &&
            current.property.type === 'Identifier'
          ) {
            const parentKey = extractSourceKey(current.object)
            return parentKey ? `${parentKey}.${current.property.name}` : null
          }
          return null
        }

        // 命中 `<src>.<propName>`，返回 `src` 路径（如 `row`、`row.session`、`user`）
        const extractDirectPropSource = (node, propName) => {
          const current = unwrapChain(node)
          if (
            !current ||
            current.type !== 'MemberExpression' ||
            current.computed ||
            current.property.type !== 'Identifier' ||
            current.property.name !== propName
          ) {
            return null
          }
          return extractSourceKey(current.object)
        }

        // 命中 `<src>.<propName>.toString()`（兼容可选链 `<src>.<propName>?.toString()`）
        const extractPropToStringSource = (node, propName) => {
          const current = unwrapChain(node)
          if (
            !current ||
            current.type !== 'CallExpression' ||
            current.arguments.length !== 0 ||
            current.callee.type !== 'MemberExpression' ||
            current.callee.computed ||
            current.callee.property.type !== 'Identifier' ||
            current.callee.property.name !== 'toString'
          ) {
            return null
          }
          return extractDirectPropSource(current.callee.object, propName)
        }

        // 判定条件表达式测试部是否引用同一 `<src>.<propName>`
        const testReferencesPropSource = (test, srcKey, propName) => {
          const current = unwrapParen(test)
          if (!current) {
            return false
          }
          if (extractDirectPropSource(current, propName) === srcKey) {
            return true
          }
          return (
            current.type === 'BinaryExpression' &&
            (extractDirectPropSource(current.left, propName) === srcKey ||
              extractDirectPropSource(current.right, propName) === srcKey)
          )
        }

        // 命中可空时间三元：`<src>.<prop> ? ... : null`、`!== null`、`=== null` 等
        const extractNullableTimeTernarySource = (node, propName) => {
          const current = unwrapParen(node)
          if (!current || current.type !== 'ConditionalExpression') {
            return null
          }
          const consequent = unwrapParen(current.consequent)
          const alternate = unwrapParen(current.alternate)
          let srcKey = null
          if (isNullLiteral(consequent)) {
            srcKey = extractPropToStringSource(alternate, propName)
          } else if (isNullLiteral(alternate)) {
            srcKey = extractPropToStringSource(consequent, propName)
          }
          if (!srcKey) {
            return null
          }
          return testReferencesPropSource(current.test, srcKey, propName) ? srcKey : null
        }

        // 命中可选链空合并：`<src>.<prop>?.toString() ?? null`
        const extractNullishTimeCoalesceSource = (node, propName) => {
          const current = unwrapParen(node)
          if (!current || current.type !== 'LogicalExpression' || current.operator !== '??') {
            return null
          }
          if (!isNullLiteral(current.right)) {
            return null
          }
          return extractPropToStringSource(current.left, propName)
        }

        // 命中空值归一：`<src>.<prop> ?? null`（例如 `item.extra ?? null`）
        const extractNullishPropCoalesceSource = (node, propName) => {
          const current = unwrapParen(node)
          if (!current || current.type !== 'LogicalExpression' || current.operator !== '??') {
            return null
          }
          if (!isNullLiteral(current.right)) {
            return null
          }
          return extractDirectPropSource(current.left, propName)
        }

        const extractTimeSerializedSource = (valueNode, propName) =>
          extractPropToStringSource(valueNode, propName) ??
          extractNullableTimeTernarySource(valueNode, propName) ??
          extractNullishTimeCoalesceSource(valueNode, propName)

        const isRootInSet = (sourceKey, sourceRoots) => {
          if (!sourceKey) {
            return false
          }
          const root = sourceKey.split('.')[0]
          return sourceRoots.has(root)
        }

        // 取函数体直接返回的对象字面量（允许前置解构/局部声明，取块内顶层 return）
        const getReturnedObjects = (bodyNode) => {
          const body = unwrapParen(bodyNode)
          if (!body) {
            return []
          }
          if (body.type === 'ObjectExpression') {
            return [body]
          }
          if (body.type !== 'BlockStatement') {
            return []
          }
          const objects = []
          for (const stmt of body.body) {
            if (stmt.type === 'ReturnStatement' && stmt.argument) {
              const returned = unwrapParen(stmt.argument)
              if (returned && returned.type === 'ObjectExpression') {
                objects.push(returned)
              }
            }
          }
          return objects
        }

        // 收集参数名及函数体顶层从入参解构/别名的变量（例如 `const { user } = source`）
        const collectSourceRoots = (params, bodyNode) => {
          const roots = new Set()
          for (const param of params) {
            if (param.type === 'Identifier') {
              roots.add(param.name)
            } else if (param.type === 'ObjectPattern') {
              for (const prop of param.properties) {
                if (prop.type === 'Property' && prop.value.type === 'Identifier') {
                  roots.add(prop.value.name)
                } else if (prop.type === 'RestElement' && prop.argument.type === 'Identifier') {
                  roots.add(prop.argument.name)
                }
              }
            }
          }
          if (bodyNode && bodyNode.type === 'BlockStatement') {
            for (const stmt of bodyNode.body) {
              if (stmt.type !== 'VariableDeclaration') {
                continue
              }
              for (const decl of stmt.declarations) {
                const initKey = extractSourceKey(decl.init)
                if (!isRootInSet(initKey, roots)) {
                  continue
                }
                if (decl.id.type === 'Identifier') {
                  roots.add(decl.id.name)
                } else if (decl.id.type === 'ObjectPattern') {
                  for (const prop of decl.id.properties) {
                    if (prop.type === 'Property' && prop.value.type === 'Identifier') {
                      roots.add(prop.value.name)
                    } else if (prop.type === 'RestElement' && prop.argument.type === 'Identifier') {
                      roots.add(prop.argument.name)
                    }
                  }
                }
              }
            }
          }
          return roots
        }

        const checkObject = (objectNode, sourceRoots) => {
          const properties = objectNode.properties

          // ① 拦 `{ ...row }` / `{ ...row.session }` / `{ ...user }` 展开原始入参透传
          //    注意：`{ ...mapXxxBase(row), dictCode }` 中参数为 CallExpression，extractSourceKey 返回 null，天然放行
          for (const property of properties) {
            if (property.type === 'SpreadElement') {
              const spreadKey = extractSourceKey(property.argument)
              if (isRootInSet(spreadKey, sourceRoots)) {
                context.report({ node: property, message: SPREAD_MESSAGE })
                return
              }
            }
          }

          // ② 统计各同源路径的同名直拷数量（兼容纯 1:1 与含拼装字段的混合投影）
          const statsBySource = new Map()
          let nonCopyCount = 0

          for (const property of properties) {
            if (
              property.type !== 'Property' ||
              property.computed ||
              property.key.type !== 'Identifier'
            ) {
              nonCopyCount += 1
              continue
            }

            const propName = property.key.name
            const timeSrc = extractTimeSerializedSource(property.value, propName)
            if (timeSrc && isRootInSet(timeSrc, sourceRoots)) {
              const entry = statsBySource.get(timeSrc) ?? { count: 0, hasTime: false }
              entry.count += 1
              entry.hasTime = true
              statsBySource.set(timeSrc, entry)
              continue
            }

            const directSrc =
              extractDirectPropSource(property.value, propName) ??
              extractNullishPropCoalesceSource(property.value, propName)
            if (directSrc && isRootInSet(directSrc, sourceRoots)) {
              const entry = statsBySource.get(directSrc) ?? { count: 0, hasTime: false }
              entry.count += 1
              statsBySource.set(directSrc, entry)
              continue
            }

            nonCopyCount += 1

            // 递归检查属性里的 `.map((item) => ({ ... }))` 嵌套手抄（例如 `toPublicDict` 的 `items.map(...)`）
            const val = unwrapChain(property.value)
            if (
              val &&
              val.type === 'CallExpression' &&
              val.callee.type === 'MemberExpression' &&
              !val.callee.computed &&
              val.callee.property.type === 'Identifier' &&
              val.callee.property.name === 'map' &&
              val.arguments.length >= 1
            ) {
              const cb = unwrapParen(val.arguments[0])
              if (
                cb &&
                (cb.type === 'ArrowFunctionExpression' || cb.type === 'FunctionExpression')
              ) {
                const cbRoots = collectSourceRoots(cb.params, cb.body)
                for (const nestedObj of getReturnedObjects(cb.body)) {
                  checkObject(nestedObj, cbRoots)
                }
              }
            }
          }

          for (const { count, hasTime } of statsBySource.values()) {
            // 条件 A：纯 1:1 且含时间序列化（≥ 2 字段）；条件 B：同源同名直拷 ≥ 4 字段（即使混有拼装字段或无时间列）
            const isPureTimeHandcopy = nonCopyCount === 0 && count >= 2 && hasTime
            const isBulkSameSourceHandcopy = count >= 4
            if (isPureTimeHandcopy || isBulkSameSourceHandcopy) {
              context.report({ node: objectNode, message: HANDCOPY_MESSAGE })
              return
            }
          }
        }

        const checkMapper = (name, params, bodyNode) => {
          if (typeof name !== 'string' || !/^to[A-Z]/.test(name)) {
            return
          }
          if (params.length === 0) {
            return
          }
          const sourceRoots = collectSourceRoots(params, bodyNode)
          if (sourceRoots.size === 0) {
            return
          }
          for (const objectNode of getReturnedObjects(bodyNode)) {
            checkObject(objectNode, sourceRoots)
          }
        }

        return {
          FunctionDeclaration(node) {
            if (!node.id) {
              return
            }
            checkMapper(node.id.name, node.params, node.body)
          },
          VariableDeclarator(node) {
            if (node.id.type !== 'Identifier') {
              return
            }
            const init = node.init
            if (
              !init ||
              (init.type !== 'ArrowFunctionExpression' && init.type !== 'FunctionExpression')
            ) {
              return
            }
            checkMapper(node.id.name, init.params, init.body)
          },
        }
      },
    },

    'no-default-focus': {
      meta: {
        type: 'problem',
        docs: {
          description: '禁止浮层默认聚焦：不得使用 autoFocus，initialFocus 仅允许显式 false。',
        },
        schema: [],
      },
      create(context) {
        // 仅放行字面量 false（`initialFocus={false}`），其余取值一律视为默认聚焦
        const isExplicitFalse = (value) => {
          if (!value) {
            return false
          }
          const expression = value.type === 'JSXExpressionContainer' ? value.expression : value
          return expression.type === 'Literal' && expression.value === false
        }

        return {
          JSXAttribute(node) {
            if (node.name.type !== 'JSXIdentifier') {
              return
            }
            const attributeName = node.name.name
            if (attributeName === 'autoFocus') {
              context.report({
                node,
                message:
                  '禁止 autoFocus：浮层（弹窗/抽屉/对话框）打开时不得默认聚焦，聚焦须由用户主动操作触发。',
              })
              return
            }
            if (attributeName === 'initialFocus' && !isExplicitFalse(node.value)) {
              context.report({
                node,
                message: '浮层必须显式设置 initialFocus={false}，不得默认聚焦首个可交互元素。',
              })
            }
          },
        }
      },
    },

    'no-broad-error-status-assert': {
      meta: {
        type: 'problem',
        docs: {
          description:
            '禁止在测试中用 >= 400 / > 399 宽泛断言 HTTP 错误状态码，防止把 500 服务端崩溃当成合法 4xx 拒绝放行。',
        },
        schema: [],
      },
      create(context) {
        const isStatusExpr = (expr) => {
          if (!expr) {
            return false
          }
          if (expr.type === 'Identifier') {
            return /^(?:status|statusCode|httpStatus)$/i.test(expr.name)
          }
          if (
            expr.type === 'MemberExpression' &&
            !expr.computed &&
            expr.property.type === 'Identifier'
          ) {
            return /^(?:status|statusCode|httpStatus)$/i.test(expr.property.name)
          }
          return false
        }

        const numericLiteral = (expr) =>
          expr && expr.type === 'Literal' && typeof expr.value === 'number' ? expr.value : null

        return {
          CallExpression(node) {
            if (
              node.callee.type !== 'MemberExpression' ||
              node.callee.computed ||
              node.callee.property.type !== 'Identifier'
            ) {
              return
            }
            const matcher = node.callee.property.name
            const expectCall = node.callee.object
            if (
              expectCall.type !== 'CallExpression' ||
              expectCall.callee.type !== 'Identifier' ||
              expectCall.callee.name !== 'expect' ||
              expectCall.arguments.length !== 1
            ) {
              return
            }
            const subject = expectCall.arguments[0]
            const expectedVal = numericLiteral(node.arguments[0])

            if (
              isStatusExpr(subject) &&
              ((matcher === 'toBeGreaterThanOrEqual' && expectedVal === 400) ||
                (matcher === 'toBeGreaterThan' && expectedVal === 399))
            ) {
              context.report({
                node,
                message:
                  '禁止用 >= 400 / > 399 宽泛断言 HTTP 错误状态码：会把 500 服务端崩溃当成合法 4xx 拒绝放行，请断言精确状态码（如 400/401/403/409/422）。',
              })
              return
            }

            if (
              subject.type === 'BinaryExpression' &&
              isStatusExpr(subject.left) &&
              ((subject.operator === '>=' && numericLiteral(subject.right) === 400) ||
                (subject.operator === '>' && numericLiteral(subject.right) === 399))
            ) {
              context.report({
                node,
                message:
                  '禁止用 >= 400 / > 399 宽泛断言 HTTP 错误状态码：会把 500 服务端崩溃当成合法 4xx 拒绝放行，请断言精确状态码（如 400/401/403/409/422）。',
              })
            }
          },
        }
      },
    },

    'require-s3-checksum-policy': {
      meta: {
        type: 'problem',
        docs: {
          description:
            '构造 AWS SDK v3 S3Client 时必须显式配置 requestChecksumCalculation，防止无 Body 预签名 PUT 签入空文件 CRC32。',
        },
        schema: [],
      },
      create(context) {
        const hasProperty = (obj, name) =>
          obj &&
          obj.type === 'ObjectExpression' &&
          obj.properties.some(
            (prop) =>
              prop.type === 'Property' &&
              !prop.computed &&
              ((prop.key.type === 'Identifier' && prop.key.name === name) ||
                (prop.key.type === 'Literal' && prop.key.value === name)),
          )

        return {
          NewExpression(node) {
            if (node.callee.type !== 'Identifier' || node.callee.name !== 'S3Client') {
              return
            }
            if (node.arguments.length === 0) {
              context.report({
                node,
                message:
                  "构造 S3Client 必须显式配置 requestChecksumCalculation（如 'WHEN_REQUIRED'），避免 AWS SDK v3 对无 Body 预签名 PUT 签入空文件 CRC32 导致真实存储拒收上传。",
              })
              return
            }
            const firstArg = node.arguments[0]
            if (firstArg.type === 'ObjectExpression') {
              if (!hasProperty(firstArg, 'requestChecksumCalculation')) {
                context.report({
                  node,
                  message:
                    "构造 S3Client 必须显式配置 requestChecksumCalculation（如 'WHEN_REQUIRED'），避免 AWS SDK v3 对无 Body 预签名 PUT 签入空文件 CRC32 导致真实存储拒收上传。",
                })
              }
            }
          },
        }
      },
    },

    'require-spreadsheet-limits': {
      meta: {
        type: 'problem',
        docs: {
          description:
            '生产代码调用 parseSpreadsheetBuffer 时必须显式传入领域 maxRows 上限，避免继承 50,000 行默认值导致内存放大。',
        },
        schema: [],
      },
      create(context) {
        return {
          CallExpression(node) {
            if (
              node.callee.type !== 'Identifier' ||
              node.callee.name !== 'parseSpreadsheetBuffer'
            ) {
              return
            }
            if (node.arguments.length === 0) {
              return
            }
            const firstArg = node.arguments[0]
            if (firstArg.type !== 'ObjectExpression') {
              return
            }
            const hasMaxRows = firstArg.properties.some(
              (prop) =>
                prop.type === 'SpreadElement' ||
                (!prop.computed && prop.key.type === 'Identifier' && prop.key.name === 'maxRows'),
            )
            if (!hasMaxRows) {
              context.report({
                node,
                message:
                  '调用 parseSpreadsheetBuffer 必须显式传入领域 maxRows 上限，禁止静默继承解析器 50,000 行默认值造成内存放大。',
              })
            }
          },
        }
      },
    },

    'no-raw-cors-origin': {
      meta: {
        type: 'problem',
        docs: {
          description:
            '注册 fastifyCors 时禁止直接传入未规范化的 ADMIN_ORIGIN / APP_PUBLIC_URL，避免末尾斜杠导致浏览器跨域失败。',
        },
        schema: [],
      },
      create(context) {
        const RAW_ORIGIN_ENV_KEYS = new Set(['ADMIN_ORIGIN', 'APP_PUBLIC_URL'])

        const isRawOriginMember = (expr) =>
          expr &&
          expr.type === 'MemberExpression' &&
          !expr.computed &&
          expr.property.type === 'Identifier' &&
          RAW_ORIGIN_ENV_KEYS.has(expr.property.name)

        const checkOriginValue = (expr) => {
          if (!expr) {
            return
          }
          if (isRawOriginMember(expr)) {
            context.report({
              node: expr,
              message:
                '注册 CORS origin 时必须先通过 normalizeOrigin(...) 规范化，禁止直接透传原始 ADMIN_ORIGIN / APP_PUBLIC_URL（带末尾斜杠会导致浏览器跨域匹配失败）。',
            })
            return
          }
          if (expr.type === 'ArrayExpression') {
            for (const element of expr.elements) {
              if (element && isRawOriginMember(element)) {
                context.report({
                  node: element,
                  message:
                    '注册 CORS origin 时必须先通过 normalizeOrigin(...) 规范化，禁止直接透传原始 ADMIN_ORIGIN / APP_PUBLIC_URL（带末尾斜杠会导致浏览器跨域匹配失败）。',
                })
              }
            }
          }
        }

        return {
          CallExpression(node) {
            if (
              node.callee.type !== 'MemberExpression' ||
              node.callee.computed ||
              node.callee.property.type !== 'Identifier' ||
              node.callee.property.name !== 'register' ||
              node.arguments.length < 2
            ) {
              return
            }
            const pluginArg = node.arguments[0]
            if (pluginArg.type !== 'Identifier' || pluginArg.name !== 'fastifyCors') {
              return
            }
            const optionsArg = node.arguments[1]
            if (optionsArg.type !== 'ObjectExpression') {
              return
            }
            const originProp = optionsArg.properties.find(
              (prop) =>
                prop.type === 'Property' &&
                !prop.computed &&
                prop.key.type === 'Identifier' &&
                prop.key.name === 'origin',
            )
            if (originProp && originProp.type === 'Property') {
              checkOriginValue(originProp.value)
            }
          },
        }
      },
    },
  },
}

export default plugin
