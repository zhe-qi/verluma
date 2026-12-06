import {
  Activity,
  Bot,
  CheckCircle2,
  Database,
  GitBranch,
  Lock,
  Radio,
  ShieldCheck,
  Sparkles,
  Workflow,
  XCircle,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useState } from 'react';
import {
  BUILTIN_MODULES,
  DATA_SCOPE_DEMOS,
  EFFECT_LINT_RULES,
  type DataScopeKey,
} from './data';
import { EASE_PRECISION, SPRING_SNAPPY, SectionReveal, SpotlightCard } from './motion';

/* ============================================================================
 * Card 1: 契约即唯一真理源 — 分域协议扇出微交互
 * ============================================================================ */

const DOMAIN_MODES = {
  admin: {
    label: 'admin 域',
    auth: 'Better Auth Cookie + Origin / Sec-Fetch-Site 防护',
    targets: [
      { name: 'oRPC 强类型 RPC', route: '/api/rpc/admin/*', active: true },
      { name: 'Scalar 接口文档', route: '/doc (admin 视图)', active: true },
      { name: 'OpenAPI 3.1 REST', route: '默认不暴露公网 REST', active: false },
      { name: 'React 管理台', route: '@orpc/tanstack-query + <Can />', active: true },
    ],
  },
  client: {
    label: 'client 域',
    auth: 'Bearer Token 鉴权（自动剥离 Cookie 防穿透）',
    targets: [
      { name: 'oRPC 强类型 RPC', route: '/api/rpc/client/*', active: true },
      { name: 'OpenAPI 3.1 REST', route: '/api/v1/*', active: true },
      { name: 'MCP 工具协议', route: '声明 mcp: true 自动挂载 /api/mcp', active: true },
      { name: 'App / 小程序对接', route: '纯 JSON Zod v4 Schema', active: true },
    ],
  },
  public: {
    label: 'public 域',
    auth: '免登录公开域（不挂 requireAuthMiddleware）',
    targets: [
      { name: '公开字典与配置', route: '/api/v1/public/*', active: true },
      { name: 'oRPC 公开调用', route: '/api/rpc/public/*', active: true },
      { name: 'Cap.js PoW 挑战', route: 'Redis GETDEL 原子核销防重放', active: true },
      { name: 'Webhook 验签', route: 'POST /webhooks/<provider>', active: true },
    ],
  },
} as const;

type DomainKey = keyof typeof DOMAIN_MODES;

function ContractFanoutCard() {
  const [domain, setDomain] = useState<DomainKey>('admin');
  const current = DOMAIN_MODES[domain];

  return (
    <SpotlightCard className="p-6 lg:col-span-7">
      <div className="flex h-full flex-col justify-between gap-5">
        <div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium uppercase tracking-wider text-[var(--vl-accent)]">
              <Radio className="size-3.5" />
              <span>Contract-First SSOT</span>
            </span>
            <div className="inline-flex rounded-lg border border-fd-border bg-fd-background/80 p-0.5 text-[11px]">
              {(Object.keys(DOMAIN_MODES) as DomainKey[]).map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setDomain(key)}
                  className={`relative rounded-md px-2.5 py-1 font-mono font-medium transition-colors cursor-pointer ${
                    domain === key
                      ? 'text-fd-foreground'
                      : 'text-fd-muted-foreground hover:text-fd-foreground'
                  }`}
                >
                  {domain === key ? (
                    <motion.span
                      layoutId="bento-domain-pill"
                      transition={SPRING_SNAPPY}
                      className="absolute inset-0 rounded-md bg-[var(--vl-accent-soft)] border border-[var(--vl-accent-border)]"
                    />
                  ) : null}
                  <span className="relative z-1">{DOMAIN_MODES[key].label}</span>
                </button>
              ))}
            </div>
          </div>

          <h3 className="mt-3 text-xl font-semibold tracking-tight text-fd-foreground">
            契约即唯一真理源，多协议同源派生
          </h3>
          <p className="mt-1.5 text-sm leading-relaxed text-fd-muted-foreground">
            在 <code className="font-mono text-xs text-fd-foreground">@verluma/contract</code>{' '}
            中编写一份 Zod v4 定义，按 <code className="font-mono text-xs text-fd-foreground">admin / client / public</code>{' '}
            隔离暴露边界，彻底消灭前后端与文档三端漂移。
          </p>
        </div>

        {/* 扇出拓扑面板 */}
        <div className="rounded-xl border border-fd-border/80 bg-fd-background/70 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-fd-border/60 pb-2.5 text-xs">
            <span className="font-mono font-medium text-fd-foreground">
              Zod v4 Schema + ACTIONS
            </span>
            <span className="font-mono text-[11px] text-[var(--vl-accent)]">{current.auth}</span>
          </div>

          <AnimatePresence mode="wait">
            <motion.div
              key={domain}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.2, ease: EASE_PRECISION }}
              className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2"
            >
              {current.targets.map((target) => (
                <div
                  key={target.name}
                  className={`flex items-start justify-between gap-2 rounded-lg border px-3 py-2.5 ${
                    target.active
                      ? 'border-fd-border/85 bg-fd-card/90'
                      : 'border-dashed border-fd-border/70 bg-fd-muted/30 opacity-65'
                  }`}
                >
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-fd-foreground">{target.name}</p>
                    <p className="mt-0.5 truncate font-mono text-[11px] text-fd-muted-foreground">
                      {target.route}
                    </p>
                  </div>
                  <span
                    className={`mt-1 size-2 shrink-0 rounded-full ${
                      target.active ? 'bg-emerald-500' : 'bg-fd-muted-foreground/40'
                    }`}
                  />
                </div>
              ))}
            </motion.div>
          </AnimatePresence>
        </div>
      </div>
    </SpotlightCard>
  );
}

/* ============================================================================
 * Card 2: Effect v4 + FCIS 防幻觉护栏 — 交互规则演练台
 * ============================================================================ */

function EffectGuardrailCard() {
  const [ruleId, setRuleId] = useState(EFFECT_LINT_RULES[0].id);
  const activeRule = EFFECT_LINT_RULES.find((r) => r.id === ruleId) ?? EFFECT_LINT_RULES[0];

  return (
    <SpotlightCard className="p-6 lg:col-span-5">
      <div className="flex h-full flex-col justify-between gap-4">
        <div>
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium uppercase tracking-wider text-[var(--vl-accent)]">
            <ShieldCheck className="size-3.5" />
            <span>Harness-Engineered Lint</span>
          </span>
          <h3 className="mt-3 text-xl font-semibold tracking-tight text-fd-foreground">
            Effect 4 + FCIS 防幻觉规则
          </h3>
          <p className="mt-1.5 text-sm leading-relaxed text-fd-muted-foreground">
            用自定义 <code className="font-mono text-xs text-fd-foreground">oxlint</code>{' '}
            规则把 AI 最常犯的 Effect 语义误用与跨层导入挡在提交之前。
          </p>
        </div>

        <div className="space-y-3">
          {/* 规则选择胶囊 */}
          <div className="flex flex-wrap gap-1.5">
            {EFFECT_LINT_RULES.map((rule) => {
              const active = rule.id === ruleId;
              return (
                <button
                  key={rule.id}
                  type="button"
                  onClick={() => setRuleId(rule.id)}
                  className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                    active
                      ? 'border-[var(--vl-accent-border)] bg-[var(--vl-accent-soft)] text-[var(--vl-accent)]'
                      : 'border-fd-border bg-fd-background/60 text-fd-muted-foreground hover:text-fd-foreground'
                  }`}
                >
                  {rule.label}
                </button>
              );
            })}
          </div>

          <AnimatePresence mode="wait">
            <motion.div
              key={activeRule.id}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.18, ease: EASE_PRECISION }}
              className="space-y-2 rounded-xl border border-fd-border/80 bg-fd-background/75 p-3 font-mono text-[11px]"
            >
              <p className="text-[10.5px] font-semibold text-fd-muted-foreground">
                {activeRule.rule}
              </p>
              <div className="flex items-start gap-2 rounded-lg bg-rose-500/[0.08] px-2.5 py-2 text-rose-700 dark:text-rose-300">
                <XCircle className="mt-0.5 size-3.5 shrink-0 text-rose-500" />
                <code className="break-all">{activeRule.bad}</code>
              </div>
              <div className="flex items-start gap-2 rounded-lg bg-emerald-500/[0.08] px-2.5 py-2 text-emerald-700 dark:text-emerald-300">
                <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-emerald-500" />
                <code className="break-all">{activeRule.good}</code>
              </div>
              <p className="font-sans text-[11.5px] leading-relaxed text-fd-muted-foreground">
                {activeRule.why}
              </p>
            </motion.div>
          </AnimatePresence>
        </div>
      </div>
    </SpotlightCard>
  );
}

/* ============================================================================
 * Card 3: AWS Cedar + 5 级数据范围权限 — 组织树交互可视化
 * ============================================================================ */

const ORG_NODES = [
  { id: 'hq', label: '总部 (hq)', level: 0 },
  { id: 'eng', label: '研发中心 (eng)', level: 1 },
  { id: 'eng-fe', label: '前端架构组', level: 2 },
  { id: 'eng-be', label: '后端核心组', level: 2 },
  { id: 'ops', label: '运维安全部 (ops)', level: 1 },
] as const;

function DataScopeCard() {
  const [scopeKey, setScopeKey] = useState<DataScopeKey>('DEPT_AND_CHILDREN');
  const current = DATA_SCOPE_DEMOS.find((d) => d.key === scopeKey) ?? DATA_SCOPE_DEMOS[1];
  const visibleSet = new Set(current.visibleDepts);

  return (
    <SpotlightCard className="p-6 lg:col-span-5">
      <div className="flex h-full flex-col justify-between gap-4">
        <div>
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium uppercase tracking-wider text-[var(--vl-accent)]">
            <Lock className="size-3.5" />
            <span>AWS Cedar + Data Scope</span>
          </span>
          <h3 className="mt-3 text-xl font-semibold tracking-tight text-fd-foreground">
            Cedar WASM 鉴权与 5 级数据范围
          </h3>
          <p className="mt-1.5 text-sm leading-relaxed text-fd-muted-foreground">
            功能动作由 Cedar 本地求值，行级可见性由{' '}
            <code className="font-mono text-xs text-fd-foreground">resolveDataScope()</code>{' '}
            投影为 SQL；同时内建 Opt-in PostgreSQL 多租户 RLS 原语。
          </p>
        </div>

        <div className="space-y-3">
          {/* 5 级数据范围切换 */}
          <div className="flex flex-wrap gap-1.5">
            {DATA_SCOPE_DEMOS.map((item) => {
              const active = item.key === scopeKey;
              return (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => setScopeKey(item.key)}
                  className={`rounded-lg border px-2 py-1 font-mono text-[10.5px] font-medium transition-colors cursor-pointer ${
                    active
                      ? 'border-[var(--vl-accent-border)] bg-[var(--vl-accent-soft)] text-[var(--vl-accent)]'
                      : 'border-fd-border bg-fd-background/60 text-fd-muted-foreground hover:text-fd-foreground'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>

          {/* 部门树可视投影 */}
          <div className="rounded-xl border border-fd-border/80 bg-fd-background/75 p-3">
            <div className="space-y-1.5">
              {ORG_NODES.map((dept) => {
                const isVisible = visibleSet.has(dept.id);
                return (
                  <div
                    key={dept.id}
                    style={{ paddingLeft: `${dept.level * 16}px` }}
                    className="flex items-center justify-between gap-2 text-xs"
                  >
                    <span className="flex items-center gap-2">
                      <span
                        className={`size-2 rounded-full transition-colors ${
                          isVisible
                            ? 'bg-[var(--vl-accent)] shadow-[0_0_8px_rgba(var(--vl-accent-rgb),0.6)]'
                            : 'bg-fd-border'
                        }`}
                      />
                      <span
                        className={`transition-colors ${
                          isVisible ? 'font-medium text-fd-foreground' : 'text-fd-muted-foreground/55'
                        }`}
                      >
                        {dept.label}
                      </span>
                    </span>
                    <span
                      className={`font-mono text-[10px] ${
                        isVisible ? 'text-emerald-600 dark:text-emerald-400' : 'text-fd-muted-foreground/45'
                      }`}
                    >
                      {isVisible ? 'VISIBLE' : 'FILTERED'}
                    </span>
                  </div>
                );
              })}
            </div>

            <div className="mt-3 rounded-lg border border-fd-border/70 bg-fd-card/85 px-2.5 py-2 font-mono text-[11px] text-[var(--vl-accent)]">
              {current.sqlPreview}
            </div>
          </div>
        </div>
      </div>
    </SpotlightCard>
  );
}

/* ============================================================================
 * Card 4: PostgreSQL 18 + Drizzle 双账号迁移门禁
 * ============================================================================ */

function PostgresGuardCard() {
  return (
    <SpotlightCard className="p-6 lg:col-span-7">
      <div className="flex h-full flex-col justify-between gap-5">
        <div>
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium uppercase tracking-wider text-[var(--vl-accent)]">
            <Database className="size-3.5" />
            <span>PostgreSQL 18 + Drizzle 1.0 RC</span>
          </span>
          <h3 className="mt-3 text-xl font-semibold tracking-tight text-fd-foreground">
            双账号隔离、条件原子 SQL 与 DDL 迁移门禁
          </h3>
          <p className="mt-1.5 text-sm leading-relaxed text-fd-muted-foreground">
            原生 <code className="font-mono text-xs text-fd-foreground">DEFAULT uuidv7()</code> 与{' '}
            <code className="font-mono text-xs text-fd-foreground">pgInstant</code>（映射{' '}
            <code className="font-mono text-xs text-fd-foreground">Temporal.Instant</code>
            ）；个人开发库可 <code className="font-mono text-xs text-fd-foreground">db:push</code>{' '}
            快速迭代，共享环境强制走 Squawk DDL 检查与会话锁迁移。
          </p>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {/* 迁移通道 */}
          <div className="rounded-xl border border-fd-border/80 bg-fd-background/75 p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-xs font-semibold text-fd-foreground">
                发布前置迁移通道
              </span>
              <span className="rounded-md bg-amber-500/12 px-2 py-0.5 font-mono text-[10px] font-medium text-amber-700 dark:text-amber-300">
                Owner Role
              </span>
            </div>
            <p className="mt-1.5 font-mono text-[11px] text-fd-muted-foreground">
              DATABASE_MIGRATE_URL
            </p>
            <ul className="mt-3 space-y-1.5 text-xs text-fd-foreground/85">
              <li className="flex items-center gap-2">
                <CheckCircle2 className="size-3.5 shrink-0 text-emerald-500" />
                <span>Squawk (`db:check-ddl`) 拦截锁表风险</span>
              </li>
              <li className="flex items-center gap-2">
                <CheckCircle2 className="size-3.5 shrink-0 text-emerald-500" />
                <span>会话锁 + 超时护栏执行官方迁移器</span>
              </li>
              <li className="flex items-center gap-2">
                <CheckCircle2 className="size-3.5 shrink-0 text-emerald-500" />
                <span>`@verluma/db-comments` 同步 PG 中文注释</span>
              </li>
            </ul>
          </div>

          {/* 运行态通道 */}
          <div className="rounded-xl border border-fd-border/80 bg-fd-background/75 p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-xs font-semibold text-fd-foreground">
                应用运行态受限账号
              </span>
              <span className="rounded-md bg-emerald-500/12 px-2 py-0.5 font-mono text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                verluma_app
              </span>
            </div>
            <p className="mt-1.5 font-mono text-[11px] text-fd-muted-foreground">
              NOSUPERUSER · NOBYPASSRLS · 无 DDL
            </p>
            <div className="mt-3 rounded-lg border border-fd-border/70 bg-fd-card/90 p-2.5 font-mono text-[11px] leading-relaxed">
              <span className="text-[var(--vl-accent)]">UPDATE</span> notices{' '}
              <span className="text-[var(--vl-accent)]">SET</span> status = $3
              <br />
              <span className="text-[var(--vl-accent)]">WHERE</span> id = $1{' '}
              <span className="text-[var(--vl-accent)]">AND</span> status = $2{' '}
              <span className="text-[var(--vl-accent)]">RETURNING</span> *
            </div>
            <p className="mt-2 text-[11px] text-fd-muted-foreground">
              0 行命中即抛 409，彻底杜绝先查后改并发竞态。
            </p>
          </div>
        </div>
      </div>
    </SpotlightCard>
  );
}

/* ============================================================================
 * Card 5: Hatchet v1 工作流 + 17 大内置系统域
 * ============================================================================ */

function WorkflowsAndModulesCard() {
  const [selectedGroup, setSelectedGroup] = useState<string>('全部');
  const groups = ['全部', '安全', '组织', '任务', '消息', 'AI'];

  const filtered =
    selectedGroup === '全部'
      ? BUILTIN_MODULES
      : BUILTIN_MODULES.filter((m) => m.group === selectedGroup);

  return (
    <SpotlightCard className="p-6 lg:col-span-6">
      <div className="flex h-full flex-col justify-between gap-4">
        <div>
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium uppercase tracking-wider text-[var(--vl-accent)]">
            <Workflow className="size-3.5" />
            <span>Hatchet v1 + 17 Production Slices</span>
          </span>
          <h3 className="mt-3 text-xl font-semibold tracking-tight text-fd-foreground">
            异步工作流与 17 大前后端闭环业务域
          </h3>
          <p className="mt-1.5 text-sm leading-relaxed text-fd-muted-foreground">
            Hatchet v1 任务状态直落 PostgreSQL，搭配 HMAC Webhook 验签与{' '}
            <code className="font-mono text-xs text-fd-foreground">SKIP LOCKED</code>{' '}
            兜底；内置从认证、S3 直传到 Rust WASM 盲水印的完整业务闭环。
          </p>
        </div>

        <div className="space-y-3 rounded-xl border border-fd-border/80 bg-fd-background/75 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1">
              {groups.map((g) => (
                <button
                  key={g}
                  type="button"
                  onClick={() => setSelectedGroup(g)}
                  className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
                    selectedGroup === g
                      ? 'bg-[var(--vl-accent-soft)] text-[var(--vl-accent)]'
                      : 'text-fd-muted-foreground hover:text-fd-foreground'
                  }`}
                >
                  {g}
                </button>
              ))}
            </div>
            <span className="font-mono text-[10.5px] text-fd-muted-foreground">
              {filtered.length} / 17 模块
            </span>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {filtered.map((mod) => (
              <span
                key={mod.name}
                className="inline-flex items-center gap-1.5 rounded-lg border border-fd-border/85 bg-fd-card px-2.5 py-1 text-[11.5px]"
              >
                <span className="font-mono font-medium text-fd-foreground">{mod.name}</span>
                <span className="text-fd-muted-foreground">{mod.label}</span>
              </span>
            ))}
          </div>
        </div>
      </div>
    </SpotlightCard>
  );
}

/* ============================================================================
 * Card 6: AI 辅助开发友好体系 + Wide Events 反黑箱可观测性
 * ============================================================================ */

const AI_TOOLS = [
  { cmd: 'pnpm slice --wire', desc: '生成 FCIS 4 文件并自动接线注册表' },
  { cmd: 'pnpm mcp:ts', desc: '本地 TypeScript 7 符号/引用/重命名 MCP' },
  { cmd: 'pnpm codemod', desc: 'ast-grep 结构化 AST 预览与安全改写' },
  { cmd: 'pnpm mutation', desc: 'Stryker 增量变异测试拦截 AI 水测试' },
] as const;

function AiNativeHarnessCard() {
  return (
    <SpotlightCard className="p-6 lg:col-span-6">
      <div className="flex h-full flex-col justify-between gap-4">
        <div>
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium uppercase tracking-wider text-[var(--vl-accent)]">
            <Bot className="size-3.5" />
            <span>AI-Native Workflow & Wide Events</span>
          </span>
          <h3 className="mt-3 text-xl font-semibold tracking-tight text-fd-foreground">
            为 AI Agent 调优的工程底座与反黑箱观测
          </h3>
          <p className="mt-1.5 text-sm leading-relaxed text-fd-muted-foreground">
            每个请求由 <code className="font-mono text-xs text-fd-foreground">WideEventCollector</code>{' '}
            输出单条结构化宽事件至 <code className="font-mono text-xs text-fd-foreground">.logs/dev.ndjson</code>
            ，内置 N+1 与慢事务告警，配合仓内专属 Skills 与待审批 AI 治理域。
          </p>
        </div>

        <div className="space-y-3">
          {/* Wide Event 迷你遥测条 */}
          <div className="rounded-xl border border-fd-border/80 bg-fd-background/80 p-3 font-mono text-[11px]">
            <div className="flex items-center justify-between gap-2 text-fd-muted-foreground">
              <span className="inline-flex items-center gap-1.5 text-fd-foreground">
                <Activity className="size-3.5 text-[var(--vl-accent)]" />
                <span>.logs/dev.ndjson · Wide Event</span>
              </span>
              <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 text-[10px] text-emerald-600 dark:text-emerald-400">
                200 OK · 14ms
              </span>
            </div>
            <div className="mt-2 space-y-1 text-[11px] text-fd-muted-foreground">
              <p className="truncate">
                <span className="text-[var(--vl-accent)]">traceId</span>=&quot;0195c9a4-7b2e&quot;{' '}
                <span className="text-[var(--vl-accent)]">span</span>=ai.generate → ai.step → ai.tool
              </p>
              <p className="truncate">
                <span className="text-[var(--vl-accent-2)]">guard</span>=sqlQueries:2 · slowTx:false ·
                redacted:true
              </p>
            </div>
          </div>

          {/* 4 项工程化 AI 武器 */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {AI_TOOLS.map((tool) => (
              <div
                key={tool.cmd}
                className="flex items-start gap-2 rounded-lg border border-fd-border/80 bg-fd-card/80 px-2.5 py-2"
              >
                <GitBranch className="mt-0.5 size-3.5 shrink-0 text-[var(--vl-accent)]" />
                <div className="min-w-0">
                  <p className="truncate font-mono text-[11.5px] font-medium text-fd-foreground">
                    {tool.cmd}
                  </p>
                  <p className="text-[11px] text-fd-muted-foreground">{tool.desc}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </SpotlightCard>
  );
}

/* ============================================================================
 * 导出完整的非对称 Bento 特性区
 * ============================================================================ */

export function BentoGrid() {
  return (
    <section id="guardrails" className="relative scroll-mt-20 py-20 sm:py-24">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <SectionReveal>
          <div className="max-w-2xl">
            <div className="inline-flex items-center gap-2 font-mono text-xs font-medium uppercase tracking-wider text-[var(--vl-accent)]">
              <Sparkles className="size-3.5" />
              <span>Engineering Differentiators</span>
            </div>
            <h2 className="mt-2.5 text-2xl font-semibold tracking-tight text-fd-foreground sm:text-3xl lg:text-4xl">
              把架构约束前移到编译期与机械门禁
            </h2>
            <p className="mt-3 text-sm leading-relaxed text-fd-muted-foreground sm:text-base">
              不靠口头约定对抗代码腐化——从契约、状态机、鉴权、迁移到可观测性，每一层都配备可验证的硬护栏。
            </p>
          </div>
        </SectionReveal>

        <SectionReveal delay={0.08} className="mt-10">
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            <ContractFanoutCard />
            <EffectGuardrailCard />
            <DataScopeCard />
            <PostgresGuardCard />
            <WorkflowsAndModulesCard />
            <AiNativeHarnessCard />
          </div>
        </SectionReveal>
      </div>
    </section>
  );
}
