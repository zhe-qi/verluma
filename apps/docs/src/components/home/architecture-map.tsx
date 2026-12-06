import {
  ArrowDownRight,
  ArrowUpRight,
  Blocks,
  Cpu,
  Database,
  FileCode,
  Layers,
  LayoutDashboard,
  Scale,
  Server,
  Shield,
  Workflow,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useRef, useState } from 'react';
import {
  ARCH_EDGES,
  ARCH_NODES,
  FCIS_LAYERS,
  type ArchNode,
  type ArchNodeId,
} from './data';
import { EASE_PRECISION, SPRING_SNAPPY, SectionReveal } from './motion';

const CANVAS_W = 820;
const CANVAS_H = 384;

const NODE_ICONS: Record<ArchNodeId, typeof Blocks> = {
  contract: Scale,
  db: Database,
  runtime: Cpu,
  registry: Workflow,
  authz: Shield,
  api: Server,
  admin: LayoutDashboard,
};

const TIER_LABELS: ReadonlyArray<{
  readonly tier: ArchNode['tier'];
  readonly title: string;
  readonly xPercent: string;
}> = [
  { tier: 'foundation', title: '基础底座层', xPercent: '16.5%' },
  { tier: 'governance', title: '生成与鉴权层', xPercent: '50%' },
  { tier: 'application', title: '应用运行层', xPercent: '83.5%' },
];

function buildEdgePath(from: ArchNode, to: ArchNode): string {
  const dx = to.x - from.x;
  const dy = to.y - from.y;

  // 同列垂直连线（如 api -> admin）
  if (Math.abs(dx) < 20) {
    const startY = dy > 0 ? from.y + 34 : from.y - 34;
    const endY = dy > 0 ? to.y - 34 : to.y + 34;
    return `M ${from.x} ${startY} L ${to.x} ${endY}`;
  }

  // 水平或斜向三次贝塞尔曲线，保持精密电路感
  const dir = dx > 0 ? 1 : -1;
  const startX = from.x + dir * 92;
  const endX = to.x - dir * 92;
  const midX = (startX + endX) / 2;

  // 若跨两列且 Y 相同（如 contract -> admin），轻微上拱避开中间节点 registry
  if (Math.abs(dx) > 400 && Math.abs(dy) < 20) {
    const arcY = from.y - 54;
    return `M ${from.x} ${from.y - 34} C ${from.x + 80} ${arcY}, ${to.x - 80} ${arcY}, ${to.x} ${to.y - 34}`;
  }

  return `M ${startX} ${from.y} C ${midX} ${from.y}, ${midX} ${to.y}, ${endX} ${to.y}`;
}

export function ArchitectureMap() {
  const sectionRef = useRef<HTMLElement | null>(null);
  const [selectedId, setSelectedId] = useState<ArchNodeId>('contract');
  const [hoveredId, setHoveredId] = useState<ArchNodeId | null>(null);
  const [inView, setInView] = useState(true);

  useEffect(() => {
    const el = sectionRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => setInView(entries[0]?.isIntersecting ?? true),
      { threshold: 0.05 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const activeId = hoveredId ?? selectedId;
  const nodeMap = new Map(ARCH_NODES.map((n) => [n.id, n]));
  const activeNode = nodeMap.get(activeId) ?? ARCH_NODES[0];

  const relatedSet = new Set<ArchNodeId>([
    activeNode.id,
    ...activeNode.upstream,
    ...activeNode.downstream,
  ]);

  return (
    <section
      ref={sectionRef}
      id="architecture"
      data-paused={!inView ? 'true' : 'false'}
      className="relative scroll-mt-20 py-20 sm:py-24"
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <SectionReveal>
          <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
            <div className="max-w-2xl">
              <div className="inline-flex items-center gap-2 font-mono text-xs font-medium uppercase tracking-wider text-[var(--vl-accent)]">
                <Layers className="size-3.5" />
                <span>Monorepo Architecture Topology</span>
              </div>
              <h2 className="mt-2.5 text-2xl font-semibold tracking-tight text-fd-foreground sm:text-3xl lg:text-4xl">
                依赖单向流动，边界由工具机械守卫
              </h2>
              <p className="mt-3 text-sm leading-relaxed text-fd-muted-foreground sm:text-base">
                悬停或点击任意工作区包，查看真实上下游关系、核心入口文件与不可越界的工程约束。所有内部包均通过{' '}
                <code className="rounded bg-fd-muted px-1.5 py-0.5 font-mono text-xs text-fd-foreground">
                  exports
                </code>{' '}
                与自动生成注册表接线，告别手工胶水。
              </p>
            </div>
            <div className="flex items-center gap-4 text-xs text-fd-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-[var(--vl-accent)]" />
                <span>当前聚焦</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-[var(--vl-accent-2)]" />
                <span>上下游关联</span>
              </span>
            </div>
          </div>
        </SectionReveal>

        {/* 主交互区：左 拓扑画布 / 右 节点详情面板 */}
        <SectionReveal delay={0.08} className="mt-10">
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
            {/* 左侧拓扑图 */}
            <div className="rounded-2xl border border-fd-border/90 bg-fd-card/65 p-4 sm:p-6 xl:col-span-7">
              {/* 桌面端 / 平板端交互式 SVG + 精确定位拓扑图 */}
              <div className="hidden md:block">
                <div className="relative mx-auto w-full" style={{ aspectRatio: `${CANVAS_W} / ${CANVAS_H}` }}>
                  {/* 顶部三层列标题 */}
                  {TIER_LABELS.map((col) => (
                    <div
                      key={col.tier}
                      className="pointer-events-none absolute top-0 -translate-x-1/2 font-mono text-[10.5px] font-medium uppercase tracking-wider text-fd-muted-foreground/80"
                      style={{ left: col.xPercent }}
                    >
                      {col.title}
                    </div>
                  ))}

                  {/* SVG 信号连线层 */}
                  <svg
                    viewBox={`0 0 ${CANVAS_W} ${CANVAS_H}`}
                    className="pointer-events-none absolute inset-0 size-full"
                    aria-hidden="true"
                  >
                    <defs>
                      <linearGradient id="vl-edge-grad" x1="0%" y1="0%" x2="100%" y2="0%">
                        <stop offset="0%" stopColor="var(--vl-accent)" />
                        <stop offset="100%" stopColor="var(--vl-accent-2)" />
                      </linearGradient>
                    </defs>

                    {ARCH_EDGES.map((edge) => {
                      const fromNode = nodeMap.get(edge.from);
                      const toNode = nodeMap.get(edge.to);
                      if (!fromNode || !toNode) return null;

                      const isDirect = edge.from === activeId || edge.to === activeId;
                      const d = buildEdgePath(fromNode, toNode);
                      const key = `${edge.from}-${edge.to}`;

                      return (
                        <g key={key}>
                          <path
                            d={d}
                            fill="none"
                            stroke="currentColor"
                            strokeWidth={isDirect ? 1.6 : 1.1}
                            className={`transition-opacity duration-300 ${
                              isDirect
                                ? 'text-[var(--vl-accent)] opacity-45'
                                : 'text-fd-border opacity-55'
                            }`}
                          />
                          {isDirect ? (
                            <path
                              d={d}
                              fill="none"
                              stroke="url(#vl-edge-grad)"
                              strokeWidth="2.1"
                              strokeLinecap="round"
                              className="vl-beam-flow"
                            />
                          ) : null}
                        </g>
                      );
                    })}
                  </svg>

                  {/* 节点按钮层 */}
                  {ARCH_NODES.map((node) => {
                    const Icon = NODE_ICONS[node.id];
                    const isFocused = node.id === activeId;
                    const isRelated = relatedSet.has(node.id);

                    return (
                      <button
                        key={node.id}
                        type="button"
                        onClick={() => setSelectedId(node.id)}
                        onMouseEnter={() => setHoveredId(node.id)}
                        onMouseLeave={() => setHoveredId(null)}
                        onFocus={() => setSelectedId(node.id)}
                        style={{
                          left: `${(node.x / CANVAS_W) * 100}%`,
                          top: `${(node.y / CANVAS_H) * 100}%`,
                        }}
                        className={`group absolute -translate-x-1/2 -translate-y-1/2 w-[184px] rounded-xl border px-3 py-2.5 text-left transition-all duration-200 cursor-pointer ${
                          isFocused
                            ? 'z-20 border-[var(--vl-accent)] bg-fd-card shadow-[0_12px_32px_-12px_rgba(var(--vl-accent-rgb),0.4)]'
                            : isRelated
                              ? 'z-10 border-[var(--vl-accent-border)] bg-fd-card/95'
                              : 'z-0 border-fd-border/80 bg-fd-background/80 opacity-55 hover:opacity-95'
                        }`}
                      >
                        {isFocused ? (
                          <motion.span
                            layoutId="arch-node-ring"
                            transition={SPRING_SNAPPY}
                            className="pointer-events-none absolute -inset-1 rounded-[14px] border border-[var(--vl-accent)]/45"
                          />
                        ) : null}
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 font-mono text-xs font-semibold text-fd-foreground">
                            <Icon
                              className={`size-3.5 shrink-0 ${
                                isFocused ? 'text-[var(--vl-accent)]' : 'text-fd-muted-foreground'
                              }`}
                            />
                            <span className="truncate">{node.name}</span>
                          </span>
                        </div>
                        <p className="mt-1 truncate text-[11px] text-fd-muted-foreground">
                          {node.role}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 移动端 (< md)：无溢出分层网格选择器 */}
              <div className="grid grid-cols-2 gap-2.5 md:hidden">
                {ARCH_NODES.map((node) => {
                  const Icon = NODE_ICONS[node.id];
                  const isFocused = node.id === activeId;
                  return (
                    <button
                      key={node.id}
                      type="button"
                      onClick={() => setSelectedId(node.id)}
                      className={`flex flex-col rounded-xl border p-3 text-left transition-colors cursor-pointer ${
                        isFocused
                          ? 'border-[var(--vl-accent)] bg-[var(--vl-accent-soft)]'
                          : 'border-fd-border bg-fd-background/70'
                      }`}
                    >
                      <span className="inline-flex items-center gap-1.5 font-mono text-xs font-semibold text-fd-foreground">
                        <Icon className="size-3.5 shrink-0 text-[var(--vl-accent)]" />
                        <span className="truncate">{node.name}</span>
                      </span>
                      <span className="mt-1 text-[11px] text-fd-muted-foreground">{node.role}</span>
                    </button>
                  );
                })}
              </div>

              {/* 底部提示 */}
              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-fd-border/70 pt-3 text-[11.5px] text-fd-muted-foreground">
                <span>
                  提示：点击节点可锁定焦点；注册表由{' '}
                  <code className="font-mono text-fd-foreground">pnpm gen</code> 自动同步。
                </span>
                <span className="font-mono text-[11px] text-[var(--vl-accent)]">
                  7 核心工作区 · 17 内置业务域
                </span>
              </div>
            </div>

            {/* 右侧模块边界详情面板：固定高度 + 内部细滚动条，交互切换零抖动 */}
            <div className="flex h-[440px] flex-col overflow-hidden rounded-2xl border border-fd-border/90 bg-fd-card/85 xl:col-span-5 xl:h-[472px]">
              {/* 顶部固定标识栏 */}
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-fd-border/75 bg-fd-background/50 px-5 py-3.5">
                <span className="inline-flex items-center gap-2 rounded-lg border border-[var(--vl-accent-border)] bg-[var(--vl-accent-soft)] px-2.5 py-1 font-mono text-xs font-semibold text-[var(--vl-accent)]">
                  {activeNode.name}
                </span>
                <span className="font-mono text-[11px] text-fd-muted-foreground">
                  {activeNode.pkgName}
                </span>
              </div>

              {/* 中部固定容器内部滚动 */}
              <div className="vl-scroll-thin min-h-0 flex-1 overflow-y-auto p-5">
                <AnimatePresence mode="wait">
                  <motion.div
                    key={activeNode.id}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.2, ease: EASE_PRECISION }}
                    className="space-y-4"
                  >
                    <div>
                      <h3 className="text-base font-semibold text-fd-foreground sm:text-lg">
                        {activeNode.tagline}
                      </h3>
                      <p className="mt-1.5 text-xs leading-relaxed text-fd-muted-foreground sm:text-[13px]">
                        {activeNode.description}
                      </p>
                    </div>

                    {/* 上下游快捷跳转 */}
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="rounded-xl border border-fd-border/80 bg-fd-background/60 p-3">
                        <p className="flex items-center gap-1 font-mono text-[10.5px] uppercase tracking-wider text-fd-muted-foreground">
                          <ArrowUpRight className="size-3 text-[var(--vl-accent)]" />
                          <span>上游输入 ({activeNode.upstream.length})</span>
                        </p>
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {activeNode.upstream.length === 0 ? (
                            <span className="text-[11px] text-fd-muted-foreground">
                              零上游依赖（根底座）
                            </span>
                          ) : (
                            activeNode.upstream.map((depId) => (
                              <button
                                key={depId}
                                type="button"
                                onClick={() => setSelectedId(depId)}
                                className="rounded-md border border-fd-border bg-fd-card px-2 py-0.5 font-mono text-[11px] text-fd-foreground transition-colors hover:border-[var(--vl-accent)] hover:text-[var(--vl-accent)] cursor-pointer"
                              >
                                {nodeMap.get(depId)?.name}
                              </button>
                            ))
                          )}
                        </div>
                      </div>

                      <div className="rounded-xl border border-fd-border/80 bg-fd-background/60 p-3">
                        <p className="flex items-center gap-1 font-mono text-[10.5px] uppercase tracking-wider text-fd-muted-foreground">
                          <ArrowDownRight className="size-3 text-[var(--vl-accent-2)]" />
                          <span>下游消费 ({activeNode.downstream.length})</span>
                        </p>
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {activeNode.downstream.length === 0 ? (
                            <span className="text-[11px] text-fd-muted-foreground">
                              终端用户交互面
                            </span>
                          ) : (
                            activeNode.downstream.map((depId) => (
                              <button
                                key={depId}
                                type="button"
                                onClick={() => setSelectedId(depId)}
                                className="rounded-md border border-fd-border bg-fd-card px-2 py-0.5 font-mono text-[11px] text-fd-foreground transition-colors hover:border-[var(--vl-accent-2)] hover:text-[var(--vl-accent-2)] cursor-pointer"
                              >
                                {nodeMap.get(depId)?.name}
                              </button>
                            ))
                          )}
                        </div>
                      </div>
                    </div>

                    {/* 核心文件 */}
                    <div>
                      <p className="font-mono text-[10.5px] uppercase tracking-wider text-fd-muted-foreground">
                        核心入口文件
                      </p>
                      <ul className="mt-2 space-y-1.5">
                        {activeNode.coreFiles.map((file) => (
                          <li
                            key={file}
                            className="flex items-center gap-2 font-mono text-[11.5px] text-fd-foreground/90"
                          >
                            <FileCode className="size-3.5 shrink-0 text-[var(--vl-accent)]" />
                            <span className="truncate">{file}</span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    {/* 机械边界规则 */}
                    <div className="rounded-xl border border-fd-border/80 bg-fd-background/70 p-3.5">
                      <p className="font-mono text-[10.5px] font-medium uppercase tracking-wider text-fd-muted-foreground">
                        不可妥协的边界规则
                      </p>
                      <ul className="mt-2 space-y-1.5 text-xs leading-relaxed text-fd-foreground/85">
                        {activeNode.rules.map((rule) => (
                          <li key={rule} className="flex items-start gap-2">
                            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[var(--vl-accent)]" />
                            <span>{rule}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </motion.div>
                </AnimatePresence>
              </div>
            </div>
          </div>
        </SectionReveal>

        {/* FCIS 四文件定责迷你对照带 */}
        <SectionReveal delay={0.14} className="mt-6">
          <div className="rounded-2xl border border-fd-border/85 bg-fd-card/60 p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3.5">
              <div className="flex items-center gap-2">
                <span className="font-mono text-xs font-semibold text-fd-foreground">
                  apps/api/src/features/&lt;slice&gt;/
                </span>
                <span className="rounded-md bg-fd-muted px-2 py-0.5 text-[11px] text-fd-muted-foreground">
                  FCIS + 六边形四文件定责
                </span>
              </div>
              <code className="font-mono text-[11px] text-[var(--vl-accent)]">
                pnpm slice &lt;name&gt; --group &lt;g&gt; --label &quot;中文名&quot; --wire
              </code>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {FCIS_LAYERS.map((layer) => (
                <div
                  key={layer.file}
                  className="rounded-xl border border-fd-border/80 bg-fd-background/75 p-3.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-semibold text-fd-foreground">
                      {layer.file}
                    </span>
                    <span className="text-[11px] font-medium text-[var(--vl-accent)]">
                      {layer.role}
                    </span>
                  </div>
                  <p className="mt-2 font-mono text-[11px] text-fd-muted-foreground">
                    允许：{layer.allow}
                  </p>
                  <p className="mt-1 font-mono text-[11px] text-rose-600/90 dark:text-rose-400/90">
                    {layer.forbid}
                  </p>
                </div>
              ))}
            </div>
          </div>
        </SectionReveal>
      </div>
    </section>
  );
}
