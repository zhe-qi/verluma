import type { SupportedLang } from './highlight';

/* ============================================================================
 * 1. Hero 首屏交互式契约工作台数据（全部取自 Verluma 真实架构与 notices 切片）
 * ============================================================================ */

export type WorkbenchStageId = 'contract' | 'effect' | 'cedar' | 'admin';

export interface WorkbenchCheck {
  readonly label: string;
  readonly detail: string;
  readonly status: 'pass' | 'blocked';
}

export interface CodeTypeHint {
  /** 在 Shiki Token 中精确匹配的标识符文本 */
  readonly symbol: string;
  /** TypeScript 7 / Cedar 推导类型签名 */
  readonly signature: string;
  /** 一句话中文说明 */
  readonly doc: string;
}

export interface WorkbenchStage {
  readonly id: WorkbenchStageId;
  readonly step: string;
  readonly title: string;
  readonly shortLabel: string;
  readonly filePath: string;
  readonly lang: SupportedLang;
  readonly layerBadge: string;
  readonly summary: string;
  readonly code: string;
  readonly focusLines: readonly number[];
  readonly typeHints: readonly CodeTypeHint[];
  readonly violationCode: string;
  readonly violationLines: readonly number[];
  readonly violationRule: string;
  readonly violationMessage: string;
  readonly derivedTitle: string;
  readonly derivedMeta: ReadonlyArray<{ readonly key: string; readonly value: string }>;
  readonly checks: readonly WorkbenchCheck[];
  readonly violationChecks: readonly WorkbenchCheck[];
}

export const WORKBENCH_STAGES: readonly WorkbenchStage[] = [
  {
    id: 'contract',
    step: '01',
    title: '共享 Zod v4 契约',
    shortLabel: 'Zod 契约',
    filePath: 'libs/contract/src/domains/notices/admin.ts',
    lang: 'typescript',
    layerBadge: '@verluma/contract · SSOT',
    summary:
      '一份纯 JSON Zod v4 过程定义，同时声明权限点、审计标记、路由元信息与结构化错误码，自动派生 RPC、OpenAPI 3.1 与 MCP。',
    focusLines: [4, 5, 8, 14, 15],
    typeHints: [
      {
        symbol: 'audited',
        signature: 'function audited<P extends AdminProcedure>(proc: P): AuditedProcedure<P>',
        doc: '声明写操作自动采集审计前后快照、操作人与 traceId，无需在业务内重复记录。',
      },
      {
        symbol: 'adminProcedure',
        signature: "function adminProcedure<K extends Permission>(permission: K): ContractProcedure<K>",
        doc: '编译期强校验权限键必须存在于 ACTIONS 联合，拼写错误直接触发 TS2345。',
      },
      {
        symbol: 'contractRoute',
        signature: 'function contractRoute(spec: RelativeRouteMeta): OpenApiRouteMeta',
        doc: '仅接受相对路径（严禁 /api 或 /v1），自动同步至 oRPC 与 Scalar OpenAPI 3.1。',
      },
      {
        symbol: 'PublishNoticeInputSchema',
        signature: 'const PublishNoticeInputSchema: z.ZodObject<{ id: z.ZodUUID; expectedVersion: z.ZodString }>',
        doc: '提交公告 ID 和预览版本，过期的确认请求会被拒绝。',
      },
      {
        symbol: 'NoticeSchema',
        signature: 'type Notice = { id: string; title: string; status: "draft" | "published" | "revoked"; publishedAt: string | null }',
        doc: '纯 JSON DTO Schema，自动推导出前端 TanStack Query 返回值类型。',
      },
    ],
    code: `import { audited } from '#core/audit'
import { adminProcedure, contractRoute } from '#core/meta'

export const publish = audited(
  adminProcedure('notice:write')
    .errors(pickOrpcErrors(['STATE_TRANSITION_CONFLICT', 'OPTIMISTIC_LOCK_CONFLICT', 'UNPROCESSABLE_ENTITY']))
    .meta(
      contractRoute({
        method: 'POST',
        path: '/notices/{id}/publish',
        summary: '发布草稿公告（draft -> published 原子跃迁）',
      }),
    )
    .input(PublishNoticeInputSchema)
    .output(NoticeSchema),
)`,
    violationLines: [2, 5, 8],
    violationRule: 'Contract Purity + Permission SSOT',
    violationMessage:
      '编译期与规范红线拦截：契约严禁硬编码 /api/v1 前缀、严禁使用未在 ACTIONS 注册的裸字符串权限点，且禁止 .transform() 为 Temporal 实例。',
    violationCode: `// 违规示例：硬编码协议前缀 + 未登记权限点 + 非 JSON 转换
export const publish = adminProcedure('notice:pubish') // TS2345
  .meta(contractRoute({
    method: 'POST',
    path: '/api/v1/notices/{id}/publish', // 严禁硬编码协议前缀
  }))
  .output(
    NoticeSchema.transform((n) => Temporal.Instant.from(n.publishedAt)),
  )`,
    derivedTitle: '单源同步派生协议',
    derivedMeta: [
      { key: 'Admin RPC', value: 'POST /api/rpc/admin/notices/publish' },
      { key: 'Permission', value: "ACTIONS['notice:write'] (mutating)" },
      { key: 'Error Spec', value: '409 STATE_TRANSITION_CONFLICT / OPTIMISTIC_LOCK_CONFLICT' },
      { key: 'Registry', value: 'domains.gen.ts 自动聚合' },
    ],
    checks: [
      { label: 'Zod v4 纯 JSON 校验', detail: '可安全序列化至 OpenAPI 3.1 / Scalar', status: 'pass' },
      { label: 'Permission 类型收敛', detail: 'notice:write 已在 ACTIONS 登记', status: 'pass' },
      { label: 'audited() 审计包装', detail: '自动采集前后快照与 traceId', status: 'pass' },
    ],
    violationChecks: [
      { label: 'TS 7 权限联合校验', detail: "'notice:pubish' 不属于 Permission", status: 'blocked' },
      { label: '契约路径纯度门禁', detail: '禁止在契约硬编码 /api 或 /v1', status: 'blocked' },
      { label: '纯 JSON 输出红线', detail: '禁止 transform 为 Temporal 实例', status: 'blocked' },
    ],
  },
  {
    id: 'effect',
    step: '02',
    title: 'Effect 4 + FCIS 后端切片',
    shortLabel: 'Effect 切片',
    filePath: 'apps/api/src/features/notices/service.ts',
    lang: 'typescript',
    layerBadge: 'apps/api · FCIS Shell',
    summary:
      'logic.ts 保持零副作用纯核心，service.ts 用 Effect.gen 线性编排并通过 ts-pattern .exhaustive() 穷尽映射条件原子 SQL 结果。',
    focusLines: [1, 2, 5, 9, 10, 15],
    typeHints: [
      {
        symbol: 'CurrentActor',
        signature: 'const CurrentActor: Context.Service<CurrentActor, AuthenticatedActor>',
        doc: '由 router.ts 的 requireAuthMiddleware 注入，服务层直接 yield* 获取已认证主体。',
      },
      {
        symbol: 'DbService',
        signature: 'const DbService: Context.Service<DbService, { withTransaction, onAfterCommit }>',
        doc: '数据库端口服务：维护 Fiber 级 CurrentTx，严禁跨并发 Fiber 共享同一事务。',
      },
      {
        symbol: 'publishNoticeAtomicRepo',
        signature: 'function publishNoticeAtomicRepo(id: string, actorId: string): Effect<PublishResult, never, DbService>',
        doc: '条件原子 SQL 适配器：执行 WHERE status = "draft" RETURNING *，返回语义化 DU。',
      },
      {
        symbol: 'match',
        signature: 'match<PublishResult>(result): PatternMatch<"published" | "missing" | "conflict">',
        doc: '配合 .exhaustive() 穷尽校验所有状态分支，防 AI 遗漏异常分支静默放行。',
      },
      {
        symbol: 'toNotice',
        signature: 'function toNotice(row: NoticeRow): Notice',
        doc: 'logic.ts 纯函数映射器：白名单投影字段，绝不泄漏 deletedAt / createdBy 内部列。',
      },
    ],
    code: `export const publishNotice = Effect.fn('notices.publish')(function* (id: string, expectedVersion: string) {
  const actor = yield* CurrentActor
  const db = yield* DbService

  const result = yield* db.withTransaction(
    Effect.gen(function* () {
      const draft = yield* findNoticeByIdRepo(id, true)
      if (!draft) return yield* appError('NOT_FOUND', { resource: '公告' })
      if (noticeVersion(draft) !== expectedVersion) {
        return yield* appError('OPTIMISTIC_LOCK_CONFLICT', { resource: '公告草稿' })
      }
      // 示例省略审批要求和受众复核。
      return yield* publishNoticeAtomicRepo(id, actor.id)
    }),
  )

  return yield* match(result)
    .with({ kind: 'published' }, ({ row }) => Effect.succeed(toNotice(row)))
    .with({ kind: 'missing' }, () => appError('NOT_FOUND', { resource: '公告' }))
    .with({ kind: 'conflict' }, ({ from }) =>
      appError('STATE_TRANSITION_CONFLICT', { from, to: 'published' }),
    )
    .exhaustive()
})`,
    violationLines: [2, 5],
    violationRule: 'oxlint verluma/* 防幻觉门禁',
    violationMessage:
      '机械规则当场阻断：service.ts 严禁导入 drizzle-orm 直拼 SQL；Effect.gen 内严禁用 JS try/catch 包裹 yield*。',
    violationCode: `// 违规示例：跨层直写 SQL + Effect.gen 内滥用 try/catch
import { eq } from 'drizzle-orm' // verluma/no-sql-in-service

export const publishNotice = (id: string) => Effect.gen(function* () {
  try { // verluma/no-try-in-effect-gen
    const row = yield* db.query.notices.findFirst({ where: eq(notices.id, id) })
    if (row?.status === 'draft') { /* 先查后改存在并发竞态 */ }
  } catch (err) { return null } // 静默吞错
})`,
    derivedTitle: 'Effect 类型与运行时保障',
    derivedMeta: [
      { key: 'Effect<A,E,R>', value: 'Effect<Notice, AppError, CurrentActor | DbService>' },
      { key: '状态跃迁', value: '条件原子 UPDATE ... RETURNING *' },
      { key: '事务后钩子', value: 'db.onAfterCommit() 推送 SSE' },
      { key: '可观测性', value: 'WideEventCollector 单条宽事件' },
    ],
    checks: [
      { label: 'FCIS 分层边界', detail: 'service.ts 零 drizzle-orm 导入', status: 'pass' },
      { label: 'ts-pattern 穷尽校验', detail: 'published / missing / conflict 全覆盖', status: 'pass' },
      { label: '无竞态原子 SQL', detail: '0 行命中直接映射 409 Conflict', status: 'pass' },
    ],
    violationChecks: [
      { label: 'verluma/no-sql-in-service', detail: '禁止在 Service 层直接操作 Schema', status: 'blocked' },
      { label: 'verluma/no-try-in-effect-gen', detail: '改用 Effect.exit 或 TaggedError', status: 'blocked' },
      { label: '非原子先查后改', detail: '并发发布将导致重复推送与脏状态', status: 'blocked' },
    ],
  },
  {
    id: 'cedar',
    step: '03',
    title: 'AWS Cedar 鉴权与数据范围',
    shortLabel: 'Cedar 鉴权',
    filePath: 'libs/authz/policies/baseline.cedar',
    lang: 'typescript',
    layerBadge: '@verluma/authz · WASM',
    summary:
      'ACTIONS 自动编译为 cedar.schema.json，由 Rust WASM 在进程内亚毫秒求值；forbid 绝对优先，行级可见性由 resolveDataScope() 投影为 SQL。',
    focusLines: [3, 4, 8, 14, 15],
    typeHints: [
      {
        symbol: 'forbid',
        signature: 'policy forbid_disabled_user: Effect = Forbid (最高优先级)',
        doc: 'Cedar 语义中任意 forbid 命中即立刻拒绝，超管标记或角色权限均不可绕过。',
      },
      {
        symbol: 'isDisabled',
        signature: 'principal.isDisabled: Bool (from cedar.schema.json)',
        doc: '由 Better Auth 会话实体实时注入，保障封禁账号零延迟生效。',
      },
      {
        symbol: 'permit',
        signature: 'policy permit_action_global: Effect = Permit',
        doc: '动作级 RBAC 授权锚定在合成资源 global 上，实例级共享交由 templates.cedar。',
      },
      {
        symbol: 'permissions',
        signature: 'principal.permissions: Set<String> (subset of Permission)',
        doc: '当前角色切片聚合后的强类型权限集合，与 Redis 版本号缓存联动失效。',
      },
      {
        symbol: 'actionKey',
        signature: 'context.actionKey: "notice:write" | Permission',
        doc: '来自契约 adminProcedure() 声明，在 CI 阶段由 cedar validate 静态核验。',
      },
    ],
    code: `// 1. forbid 绝对优先：已禁用账号拦截全部动作
@id("forbid_disabled_user")
forbid (principal, action, resource)
when { principal.isDisabled == true };

// 2. 动态 RBAC：角色权限切片命中动作键即放行
@id("permit_action_global")
permit (
  principal,
  action,
  resource == Verluma::Resource::"global"
) when {
  resource.resourceType == "system" &&
  principal.permissions.contains(context.actionKey)
};`,
    violationLines: [3, 6],
    violationRule: 'cedar validate + 策略边界红线',
    violationMessage:
      'CI 阶段执行 pnpm authz:validate：严禁在 Cedar 策略中用未声明属性或表达行级数据不变量（应由 repo 条件 SQL 保证），防止调用方漏传导致静默失效。',
    violationCode: `// 违规示例：在策略层假设资源行属性 + 使用未登记 Action
@id("unsafe_inline_check")
forbid (principal, action == Verluma::Action::"notice:drop", resource)
when {
  // 鉴权发生在查库前，策略拿不到真实行级只读标记
  resource.isReadonly == true
};`,
    derivedTitle: 'WASM 本地求值上下文',
    derivedMeta: [
      { key: 'Engine', value: '@cedar-policy/cedar-wasm (Rust)' },
      { key: 'Principal', value: 'User::"0195..." (isDisabled: false)' },
      { key: 'Action Key', value: 'context.actionKey = "notice:write"' },
      { key: 'Data Scope', value: 'resolveDataScope() -> toScopeSql()' },
    ],
    checks: [
      { label: 'forbid_disabled_user', detail: '账号启用状态核验通过', status: 'pass' },
      { label: 'permit_action_global', detail: '权限切片包含 notice:write', status: 'pass' },
      { label: 'cedar validate 门禁', detail: '策略与 cedar.schema.json 零漂移', status: 'pass' },
    ],
    violationChecks: [
      { label: 'cedar validate 失败', detail: 'Action "notice:drop" 未在 Schema 定义', status: 'blocked' },
      { label: '安全边界违背', detail: '行级不变量必须下沉至条件原子 SQL', status: 'blocked' },
      { label: '底线策略保护', detail: 'baseline.cedar 为受保护文件需人工审查', status: 'blocked' },
    ],
  },
  {
    id: 'admin',
    step: '04',
    title: 'React 19 管理台端到端推理',
    shortLabel: 'React 管理台',
    filePath: 'apps/admin/src/features/system/notices/index.tsx',
    lang: 'tsx',
    layerBadge: 'apps/admin · oRPC + Base UI',
    summary:
      '零手工类型声明、零数据库菜单耦合：直接消费契约推导出的 oRPC TanStack Query 钩子与 <Can /> 权限裁切，表单自动精准回填后端 422 校验错误。',
    focusLines: [2, 4, 8, 11],
    typeHints: [
      {
        symbol: 'orpc',
        signature: 'orpc.notices.publish.mutationOptions(): MutationOptions<Notice, OrpcError, { id: string; expectedVersion: string }>',
        doc: '直接从 @verluma/contract 推导的强类型 TanStack Query 选项，零代码生成步骤。',
      },
      {
        symbol: 'applyServerError',
        signature: 'function applyServerError(err: unknown, form?: AnyFormApi): void',
        doc: '自动将后端 400/422 字段错误精准回填至 TanStack Form，并在 Toast 提供一键复制 traceId。',
      },
      {
        symbol: 'Can',
        signature: 'function Can(props: { permission: Permission; children: ReactNode }): JSX.Element | null',
        doc: '与后端 Cedar 共用同一 Permission 类型联合，按当前会话权限声明式裁切操作按钮。',
      },
      {
        symbol: 'mutate',
        signature: '(variables: { id: string; expectedVersion: string }) => void',
        doc: '入参结构与契约 PublishNoticeInputSchema 实时绑定，任意字段改名编译期立即标红。',
      },
    ],
    code: `const publishMutation = useMutation({
  ...orpc.notices.publish.mutationOptions(),
  onSuccess: () => queryClient.invalidateQueries({ queryKey: orpc.notices.key() }),
  onError: (err) => applyServerError(err, form), // 422 字段回填 + Toast traceId
})

return (
  <Can permission="notice:write">
    <Button
      disabled={publishMutation.isPending}
      onClick={() => publishMutation.mutate({ id: notice.id, expectedVersion: notice.version })}
    >
      发布公告
    </Button>
  </Can>
)`,
    violationLines: [5, 6],
    violationRule: 'TypeScript 7 全栈类型闭环',
    violationMessage:
      '一旦后端契约调整字段名或权限点，apps/admin 编译即刻报错，杜绝前后端接口脱节与手写 fetch URL 漂移。',
    violationCode: `// 违规示例：裸字符串权限 + 缺少契约入参校验
const publishMutation = useMutation(orpc.notices.publish.mutationOptions())

return (
  <Can permission="notice:publish_now"> {/* TS2322: 非合法 Permission */}
    <Button onClick={() => publishMutation.mutate({ noticeId: 123 })}>
      {/* TS2353: 入参必须匹配 { id: string; expectedVersion: string } */}
      发布公告
    </Button>
  </Can>
)`,
    derivedTitle: '前端零代码生成直推类型',
    derivedMeta: [
      { key: 'Input Type', value: '{ id: string; expectedVersion: string }' },
      { key: 'Output Type', value: 'Notice (publishedAt: string | null)' },
      { key: 'UI Guard', value: '<Can permission="notice:write" />' },
      { key: 'Error UX', value: 'applyServerError() + 一键复制 traceId' },
    ],
    checks: [
      { label: '@orpc/tanstack-query', detail: '入参/出参/缓存键全自动推导', status: 'pass' },
      { label: '<Can /> 声明式裁切', detail: '复用 @verluma/contract Permission 联合', status: 'pass' },
      { label: 'React Compiler 就绪', detail: 'Vite 8 + Base UI 无黑盒样式', status: 'pass' },
    ],
    violationChecks: [
      { label: 'TS2322 权限拼写错误', detail: '"notice:publish_now" 不在 ACTIONS 联合内', status: 'blocked' },
      { label: 'TS2353 载荷字段不匹配', detail: '期望 { id: string }，收到 { noticeId }', status: 'blocked' },
      { label: '全仓 pnpm check 拦截', detail: '提交前即刻阻断契约漂移', status: 'blocked' },
    ],
  },
];

/* ============================================================================
 * 2. 交互式 Monorepo 架构全景拓扑数据（全部取自 AGENTS.md 架构地图）
 * ============================================================================ */

export type ArchNodeId =
  | 'contract'
  | 'authz'
  | 'db'
  | 'runtime'
  | 'registry'
  | 'api'
  | 'admin';

export interface ArchNode {
  readonly id: ArchNodeId;
  readonly name: string;
  readonly pkgName: string;
  readonly tier: 'foundation' | 'governance' | 'application';
  readonly role: string;
  readonly tagline: string;
  readonly description: string;
  readonly coreFiles: readonly string[];
  readonly rules: readonly string[];
  readonly upstream: readonly ArchNodeId[];
  readonly downstream: readonly ArchNodeId[];
  /** SVG 逻辑坐标系中的节点中心位置 (0..820 x 0..380) */
  readonly x: number;
  readonly y: number;
}

export const ARCH_NODES: readonly ArchNode[] = [
  {
    id: 'contract',
    name: 'libs/contract',
    pkgName: '@verluma/contract',
    tier: 'foundation',
    role: '唯一真理源',
    tagline: '纯 JSON Zod v4 契约与权限点中心',
    description:
      '零 Node / WASM 依赖的全仓契约底座。集中声明 core 原语、ERROR_CATALOG、ACTIONS 权限点与各业务域接口，自动聚合为 domains.gen.ts 供前后端与鉴权三端共享。',
    coreFiles: [
      'libs/contract/src/permissions.ts',
      'libs/contract/src/core/{primitives,pagination,errors,meta}.ts',
      'libs/contract/src/domains/<domain>/{admin,client,public,schema}.ts',
      'libs/contract/src/domains.gen.ts',
    ],
    rules: [
      '只写相对路径与纯 JSON Zod v4 Schema，严禁硬编码 /api 或 /v1',
      '严禁 .transform() 为 Temporal 实例，保持 OpenAPI / JSON 序列化纯度',
      'ACTIONS 是前后端与 Cedar 鉴权共享的唯一权限点真理源',
    ],
    upstream: ['registry'],
    downstream: ['authz', 'api', 'admin'],
    x: 135,
    y: 78,
  },
  {
    id: 'db',
    name: 'libs/db',
    pkgName: '@verluma/db',
    tier: 'foundation',
    role: '数据与迁移底座',
    tagline: 'PostgreSQL 18 + Drizzle 1.0 RC',
    description:
      '提供原生 DEFAULT uuidv7() 与 pgInstant（映射 Temporal.Instant）列原语、Drizzle 官方迁移封装（带会话锁与超时护栏）、Squawk DDL 检查与幂等中文演示种子。',
    coreFiles: [
      'libs/db/src/columns.ts',
      'libs/db/src/migrate.ts',
      'libs/db/src/seed.ts',
      'libs/db-comments/src/{define,cli}.ts',
    ],
    rules: [
      '双账号隔离：迁移用 DATABASE_MIGRATE_URL，运行态用受限角色 verluma_app',
      '个人库可 db:push 迭代；共享环境须 db:generate + Squawk db:check-ddl',
      '配套 @verluma/db-comments 增量同步 PostgreSQL 中文表/列注释',
    ],
    upstream: [],
    downstream: ['api'],
    x: 135,
    y: 192,
  },
  {
    id: 'runtime',
    name: 'libs/runtime',
    pkgName: '@verluma/runtime',
    tier: 'foundation',
    role: '运行态底座',
    tagline: 'Effect v4 优雅停机与宽事件收集',
    description:
      '封装 Effect v4 bootstrap(Layer) 拓扑逆序优雅停机、/healthz 与 /readyz 探针注册中心（感知 draining 态返回 503）以及自带硬凭证脱敏的 WideEventCollector。',
    coreFiles: [
      'libs/runtime/src/bootstrap.ts',
      'libs/runtime/src/health.ts',
      'libs/runtime/src/wide-event.ts',
    ],
    rules: [
      '关闭 Fastify 默认请求日志，统一由 WideEventCollector 输出单条宽事件',
      'HTTP 与 Worker 边界执行 Effect 必须透传完整 Context 与 AbortSignal',
      '停机按 Layer 依赖逆序释放连接池、Redis、Hatchet 与 HTTP 监听',
    ],
    upstream: [],
    downstream: ['api'],
    x: 135,
    y: 306,
  },
  {
    id: 'registry',
    name: 'libs/registry-plugin',
    pkgName: '@verluma/registry-plugin',
    tier: 'governance',
    role: '约定代码生成',
    tagline: '消除手写胶水 index.ts 的自动注册表',
    description:
      '基于 knitwork 扫描 domains/ 与 features/ 目录约定，自动生成 domains.gen.ts、routers.gen.ts、tasks.gen.ts 与 ai-capabilities.gen.ts，并提供 Vite 8 插件与目录白名单门禁。',
    coreFiles: [
      'libs/registry-plugin/src/generate.ts',
      'libs/registry-plugin/src/vite-plugin.ts',
      'libs/registry-plugin/src/cli.ts',
    ],
    rules: [
      '禁止手写聚合胶水 index.ts，所有注册表由 pnpm gen 生成',
      'CI 强制执行 pnpm gen:check，注册表漂移即失败',
      '配合 pnpm slice --wire 一键生成垂直切片并完成契约/路由接线',
    ],
    upstream: [],
    downstream: ['contract', 'api'],
    x: 410,
    y: 78,
  },
  {
    id: 'authz',
    name: 'libs/authz',
    pkgName: '@verluma/authz',
    tier: 'governance',
    role: '策略求值引擎',
    tagline: 'AWS Cedar WASM 本地求值与静态校验',
    description:
      '从 @verluma/contract/permissions 生成 cedar.schema.json，管理受保护的 baseline.cedar 底线策略与 ReBAC Policy Templates，通过 Rust WASM 本地零网络开销求值。',
    coreFiles: [
      'libs/authz/src/actions.ts',
      'libs/authz/src/evaluator.ts',
      'libs/authz/src/validate.ts',
      'libs/authz/policies/{baseline,templates}.cedar',
    ],
    rules: [
      'forbid 绝对优先：禁用账号拦截一切操作，不受超管标记绕过',
      'CI 运行 pnpm authz:validate（cedar validate）拦截语法与权限点漂移',
      '静态底线策略为受保护文件，变更必须经过人工审查',
    ],
    upstream: ['contract'],
    downstream: ['api'],
    x: 410,
    y: 235,
  },
  {
    id: 'api',
    name: 'apps/api',
    pkgName: '@verluma/api',
    tier: 'application',
    role: '服务端运行时',
    tagline: 'Fastify 5 + Effect 4 垂直切片 + Hatchet v1',
    description:
      '8 个职责隔离的 Fastify 5 插件壳（health/auth/rpc/openapi/docs/mcp/sse/webhook）承载 16 大 FCIS 垂直业务域，内建 Better Auth、条件原子 SQL、SSE 推送与 Hatchet 异步任务。',
    coreFiles: [
      'apps/api/src/http/plugins/*.plugin.ts',
      'apps/api/src/features/<slice>/{logic,service,repo,router}.ts',
      'apps/api/src/composition/layers.ts',
      'apps/api/src/worker.ts',
    ],
    rules: [
      'logic.ts 严禁导入 effect / drizzle / node:*；service.ts 严禁导入 drizzle-orm',
      '严禁跨切片导入其他 repo.ts；db.withTransaction 内仅放纯 DB 读写',
      'admin/client 路由统一挂 requireAuthMiddleware 注入 CurrentActor',
    ],
    upstream: ['contract', 'authz', 'db', 'runtime', 'registry'],
    downstream: ['admin'],
    x: 685,
    y: 192,
  },
  {
    id: 'admin',
    name: 'apps/admin',
    pkgName: '@verluma/admin',
    tier: 'application',
    role: '管理控制台',
    tagline: 'React 19 + Vite 8 + Base UI + <Can />',
    description:
      '全局启用 React Compiler，静态声明 TanStack Router 路由彻底告别 sys_menu 数据库菜单耦合。消费 oRPC TanStack Query 强类型钩子、Base UI 无黑盒组件与 AI 助手治理工作台。',
    coreFiles: [
      'apps/admin/src/lib/orpc.ts',
      'apps/admin/src/components/can.tsx',
      'apps/admin/src/components/shells/{list-page,detail-drawer,dashboard}-shell.tsx',
      'apps/admin/src/lib/error-handler.ts',
    ],
    rules: [
      '路由与菜单随代码静态维护，写操作统一由 <Can permission="..." /> 裁切',
      'applyServerError() 将后端 400/422 错误回填至 TanStack Form 并附带 traceId',
      '配套 Vitest Browser Mode 视觉回归与 Playwright Smoke E2E',
    ],
    upstream: ['contract', 'api'],
    downstream: [],
    x: 685,
    y: 78,
  },
];

export interface ArchEdge {
  readonly from: ArchNodeId;
  readonly to: ArchNodeId;
  readonly label: string;
}

export const ARCH_EDGES: readonly ArchEdge[] = [
  { from: 'registry', to: 'contract', label: 'domains.gen.ts' },
  { from: 'registry', to: 'api', label: 'routers / tasks.gen.ts' },
  { from: 'contract', to: 'authz', label: 'ACTIONS -> schema' },
  { from: 'contract', to: 'api', label: 'oRPC Contract' },
  { from: 'contract', to: 'admin', label: 'Type + Permission' },
  { from: 'authz', to: 'api', label: 'Cedar WASM' },
  { from: 'db', to: 'api', label: 'Drizzle + PG 18' },
  { from: 'runtime', to: 'api', label: 'Bootstrap + WideEvent' },
  { from: 'api', to: 'admin', label: 'RPC / SSE' },
];

export const FCIS_LAYERS = [
  {
    file: 'logic.ts',
    role: '纯函数核心',
    allow: '@verluma/contract · ts-pattern',
    forbid: '禁 effect / #infra/* / drizzle / node:*',
    accent: 'cyan',
  },
  {
    file: 'service.ts',
    role: 'Effect 命令壳',
    allow: 'effect · #infra/*.layer · logic · repo',
    forbid: '禁 drizzle-orm / 直接拼装 SQL',
    accent: 'teal',
  },
  {
    file: 'repo.ts',
    role: '出站适配器',
    allow: 'drizzle-orm · DbService · toScopeSql()',
    forbid: '禁跨切片导入其他 repo.ts',
    accent: 'sky',
  },
  {
    file: 'router.ts / tasks.ts',
    role: '入站适配器',
    allow: '@orpc/effect · requireAuthMiddleware',
    forbid: '禁绕过 Service 直连 repo.ts',
    accent: 'emerald',
  },
] as const;

/* ============================================================================
 * 3. Bento 特性区交互微组件数据
 * ============================================================================ */

export interface LintRuleDemo {
  readonly id: string;
  readonly rule: string;
  readonly label: string;
  readonly bad: string;
  readonly good: string;
  readonly why: string;
}

export const EFFECT_LINT_RULES: readonly LintRuleDemo[] = [
  {
    id: 'promise-ignore',
    rule: 'verluma/no-promise-ignore',
    label: '吞错语义陷阱',
    bad: 'Effect.promise(() => fn()).pipe(Effect.ignore)',
    good: 'Effect.tryPromise(() => fn()).pipe(Effect.ignore)',
    why: 'Effect.promise reject 会成为 Defect，Effect.ignore 不会吞掉。',
  },
  {
    id: 'try-in-gen',
    rule: 'verluma/no-try-in-effect-gen',
    label: '生成器 try/catch',
    bad: 'try { yield* repo.save() } catch (e) { ... }',
    good: 'const exit = yield* Effect.exit(repo.save())',
    why: 'Effect 失败走类型化 Error 通道，JS try/catch 无法捕获 Fiber 失败。',
  },
  {
    id: 'string-cause',
    rule: 'verluma/no-string-cause',
    label: 'Cause 序列化',
    bad: 'logger.error(String(cause))',
    good: 'logger.error(Cause.pretty(cause))',
    why: '直接 String(cause) 会丢失 Fiber 栈与聚合缺陷，必须用 Cause.pretty。',
  },
  {
    id: 'discriminant-if',
    rule: 'typescript/switch-exhaustiveness-check',
    label: 'DU 漏判防御',
    bad: "switch (res.kind) { case 'missing': return 404 }",
    good: "switch (res.kind) { case 'missing': return 404; case 'conflict': return 409 }",
    why: '处理 missing 和 conflict 两种结果时，类型感知检查会指出遗漏的 switch 分支。',
  },
];

export type DataScopeKey = 'ALL' | 'DEPT_AND_CHILDREN' | 'DEPT_ONLY' | 'CUSTOM' | 'SELF_ONLY';

export interface DataScopeDemo {
  readonly key: DataScopeKey;
  readonly label: string;
  readonly visibleDepts: readonly string[];
  readonly sqlPreview: string;
  readonly description: string;
}

export const DATA_SCOPE_DEMOS: readonly DataScopeDemo[] = [
  {
    key: 'ALL',
    label: '全部数据',
    visibleDepts: ['hq', 'eng', 'eng-fe', 'eng-be', 'ops'],
    sqlPreview: 'WHERE deleted_at IS NULL /* 无部门截断 */',
    description: '超管或全局角色：不追加部门过滤条件，全组织可见。',
  },
  {
    key: 'DEPT_AND_CHILDREN',
    label: '本部门及子部门',
    visibleDepts: ['eng', 'eng-fe', 'eng-be'],
    sqlPreview: "WHERE dept_id = ANY($1) /* ancestors LIKE '%/eng/%' */",
    description: '基于部门树 ancestors 路径自动展开本部门及下属全部子部门。',
  },
  {
    key: 'DEPT_ONLY',
    label: '仅本部门',
    visibleDepts: ['eng'],
    sqlPreview: 'WHERE dept_id = $1 /* 精确匹配当前部门 */',
    description: '严格限定当前直属部门记录，屏蔽兄弟与下级部门。',
  },
  {
    key: 'CUSTOM',
    label: '自定义部门集',
    visibleDepts: ['eng-be', 'ops'],
    sqlPreview: 'WHERE dept_id = ANY($1) /* 角色显式绑定部门白名单 */',
    description: '跨部门协作角色，按 role_departments 关联表精确放行。',
  },
  {
    key: 'SELF_ONLY',
    label: '仅本人创建',
    visibleDepts: [],
    sqlPreview: 'WHERE created_by = $actorUserId',
    description: '最小权限兜底，仅允许访问本人归属或创建的业务行。',
  },
];

export const BUILTIN_MODULES = [
  { name: 'auth', label: '认证安全', group: '安全' },
  { name: 'users', label: '用户管理', group: '组织' },
  { name: 'roles', label: '角色权限', group: '组织' },
  { name: 'departments', label: '部门树', group: '组织' },
  { name: 'dicts', label: '字典管理', group: '基础' },
  { name: 'params', label: '系统参数', group: '基础' },
  { name: 'resources', label: 'S3 直传', group: '文件' },
  { name: 'exports', label: '异步导出', group: '任务' },
  { name: 'imports', label: '批量导入', group: '任务' },
  { name: 'notices', label: '系统公告', group: '消息' },
  { name: 'notifications', label: 'SSE 收件箱', group: '消息' },
  { name: 'audit-logs', label: '审计日志', group: '安全' },
  { name: 'dashboard', label: '概览看板', group: '数据' },
  { name: 'ops', label: '运维中心', group: '运维' },
  { name: 'ai', label: 'AI 助手治理', group: 'AI' },
] as const;

/* ============================================================================
 * 4. 4 步快速上手真实命令数据（取自根 README.md）
 * ============================================================================ */

export interface QuickstartStep {
  readonly step: string;
  readonly title: string;
  readonly subtitle: string;
  readonly command: string;
  readonly duration: string;
  readonly outputLines: ReadonlyArray<{
    readonly text: string;
    readonly tone?: 'muted' | 'accent' | 'ok' | 'info';
  }>;
}

export const QUICKSTART_STEPS: readonly QuickstartStep[] = [
  {
    step: '01',
    title: '安装锁文件依赖',
    subtitle: '前置 Node.js >= 26.0.0 与 pnpm 12.31.0，精确还原全仓 catalog 版本。',
    command: 'pnpm install --frozen-lockfile',
    duration: '~8s',
    outputLines: [
      { text: 'Scope: all workspace projects', tone: 'muted' },
      { text: 'Lockfile is up to date, resolution step is skipped', tone: 'muted' },
      { text: '✓ Catalog versions pinned (TS 7 / Fastify 5 / Effect 4 / React 19)', tone: 'ok' },
      { text: 'Done in 7.8s using pnpm v12.31.0', tone: 'accent' },
    ],
  },
  {
    step: '02',
    title: '一键初始化基础设施',
    subtitle: '生成 .env、拉起 Docker 容器（PG 18 / Valkey 8.1 / S3 / Hatchet Lite）、执行迁移与演示种子。',
    command: 'pnpm run setup --workflows',
    duration: '~24s',
    outputLines: [
      { text: '→ 生成根目录 .env（写入随机 BETTER_AUTH_SECRET 与双数据库角色连接）', tone: 'info' },
      { text: '→ Docker Compose ready: postgres:18 · valkey:8.1 · versitygw · hatchet-lite', tone: 'muted' },
      { text: '→ Drizzle migrate applied (pg_advisory_lock) & 中文演示种子写入完成', tone: 'ok' },
      { text: '→ S3 私有桶与 CORS 规则初始化完成 · Hatchet 控制台 http://localhost:8888', tone: 'accent' },
    ],
  },
  {
    step: '03',
    title: '环境与非特权角色体检',
    subtitle: '按后端真实启动规则校验配置，确认 verluma_app 无超管与 DDL 越权风险。',
    command: 'pnpm doctor',
    duration: '~1.2s',
    outputLines: [
      { text: '✓ Node.js v26.x LTS · Native Temporal API available', tone: 'ok' },
      { text: '✓ PostgreSQL 18 connected · role verluma_app (NOSUPERUSER, NOBYPASSRLS)', tone: 'ok' },
      { text: '✓ Valkey 8.1 PING -> PONG · S3 presign bucket reachable', tone: 'ok' },
      { text: '✓ Cedar policies validated against cedar.schema.json (0 errors)', tone: 'accent' },
    ],
  },
  {
    step: '04',
    title: '并行启动 API 与管理台',
    subtitle: '开发菜单启动 Fastify API（自动递增可用端口）与 React 管理台，登录页支持一键填入测试账号。',
    command: 'pnpm dev',
    duration: 'Ready',
    outputLines: [
      { text: '[api]   Fastify 5 listening on http://localhost:3000 (APP_ROLE=all)', tone: 'info' },
      { text: '[api]   docs -> http://localhost:3000/doc (Scalar: admin / client / public)', tone: 'accent' },
      { text: '[admin] Vite 8 ready -> http://localhost:5173 (proxy follows API port)', tone: 'ok' },
      { text: '提示：菜单可选 all / lite / admin / api；无交互终端时只启动 API。', tone: 'muted' },
    ],
  },
];
