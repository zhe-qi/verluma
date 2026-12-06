import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  FileCode2,
  Pause,
  Play,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { WORKBENCH_STAGES, type CodeTypeHint, type WorkbenchStageId } from './data';
import { highlightLines, type HighlightToken } from './highlight';
import { EASE_PRECISION, SPRING_SNAPPY, useCopyFeedback } from './motion';

const AUTO_STEP_MS = 5400;
const MANUAL_DWELL_MS = 14000;

interface HoveredHintState {
  readonly hint: CodeTypeHint;
  readonly lineNumber: number;
}

/** 将单个 Shiki Token 按已知符号做精准匹配（支持包含标识符片段的 token）。 */
function matchTokenHint(
  token: HighlightToken,
  hintMap: ReadonlyMap<string, CodeTypeHint>,
): CodeTypeHint | undefined {
  const cleaned = token.content.trim().replace(/^[.<(]+|[.,;()>]+$/g, '');
  if (!cleaned) return undefined;
  return hintMap.get(cleaned);
}

/**
 * Hero 核心交互舞台：全栈契约链路工作台
 * - 默认进入视口即缓慢自动脉冲轮播（5.4s/步），用阶段间连线显示进度；
 * - 鼠标悬停工作台或代码区自动暂停，离开后自然续播；手动点击某步停留更久（14s）或离屏再回到视口继续；
 * - 示例代码关键标识符支持 IDE 级悬停类型提示（Twoslash 风格弹窗）；
 * - 去掉高饱和绿底角标，改用克制中性灰/冰川青体系，并移除压在背景之上的高耗能 backdrop-blur。
 */
export function ContractWorkbench() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [activeId, setActiveId] = useState<WorkbenchStageId>('contract');
  const [mode, setMode] = useState<'pass' | 'violation'>('pass');
  const [autoEnabled, setAutoEnabled] = useState(true);
  const [isHovered, setIsHovered] = useState(false);
  const [isInView, setIsInView] = useState(true);
  const [manualCooldown, setManualCooldown] = useState(false);
  const [hoveredHint, setHoveredHint] = useState<HoveredHintState | null>(null);
  const [cycleEpoch, setCycleEpoch] = useState(0);
  const { copiedKey, copy } = useCopyFeedback();

  const activeIndex = WORKBENCH_STAGES.findIndex((s) => s.id === activeId);
  const stage = WORKBENCH_STAGES[activeIndex] ?? WORKBENCH_STAGES[0];
  const isViolation = mode === 'violation';

  const codeToRender = isViolation ? stage.violationCode : stage.code;
  const highlightedLines = useMemo(
    () => highlightLines(codeToRender, stage.lang),
    [codeToRender, stage.lang],
  );
  const focusSet = useMemo(
    () => new Set(isViolation ? stage.violationLines : stage.focusLines),
    [isViolation, stage.focusLines, stage.violationLines],
  );
  const hintMap = useMemo(() => {
    const map = new Map<string, CodeTypeHint>();
    if (!isViolation) {
      for (const h of stage.typeHints) {
        map.set(h.symbol, h);
      }
    }
    return map;
  }, [isViolation, stage.typeHints]);

  // 监测是否处于视口内：滚出时暂停脉冲并清除手动停留锁，滚回时自然续播
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries[0]?.isIntersecting ?? true;
        setIsInView(visible);
        if (!visible) {
          setManualCooldown(false);
          setHoveredHint(null);
        }
      },
      { threshold: 0.15 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const shouldAutoAdvance = autoEnabled && isInView && !isHovered && !isViolation;
  const currentInterval = manualCooldown ? MANUAL_DWELL_MS : AUTO_STEP_MS;

  // 自动缓慢脉冲推进
  useEffect(() => {
    if (!shouldAutoAdvance) return;

    const timer = window.setTimeout(() => {
      setManualCooldown(false);
      setHoveredHint(null);
      setActiveId((prev) => {
        const idx = WORKBENCH_STAGES.findIndex((s) => s.id === prev);
        const next = WORKBENCH_STAGES[(idx + 1) % WORKBENCH_STAGES.length];
        return next ? next.id : WORKBENCH_STAGES[0].id;
      });
      setCycleEpoch((e) => e + 1);
    }, currentInterval);

    return () => window.clearTimeout(timer);
  }, [shouldAutoAdvance, currentInterval, activeId, cycleEpoch]);

  const handleSelectStage = (id: WorkbenchStageId) => {
    setActiveId(id);
    setHoveredHint(null);
    setManualCooldown(true);
    setCycleEpoch((e) => e + 1);
  };

  const handleMouseLeaveWorkbench = () => {
    setIsHovered(false);
    setHoveredHint(null);
  };

  const checks = isViolation ? stage.violationChecks : stage.checks;

  return (
    <div
      ref={containerRef}
      data-paused={!isInView ? 'true' : 'false'}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={handleMouseLeaveWorkbench}
      className={`relative mx-auto w-full max-w-6xl rounded-2xl border transition-colors duration-300 shadow-[0_24px_64px_-32px_rgba(2,132,199,0.2)] dark:shadow-[0_28px_76px_-36px_rgba(0,0,0,0.72)] ${
        isViolation
          ? 'border-rose-500/40 bg-fd-card'
          : 'border-fd-border/90 bg-fd-card'
      }`}
    >
      {/* 顶部管线导航栏 */}
      <div className="flex flex-col gap-3 border-b border-fd-border/80 px-3.5 py-3 sm:px-5 lg:flex-row lg:items-center lg:justify-between">
        {/* 4 节点交互管线 */}
        <div
          role="tablist"
          aria-label="契约驱动全栈流转阶段"
          className="vl-scroll-thin flex min-w-0 items-center gap-1 overflow-x-auto pb-0.5 lg:pb-0"
        >
          {WORKBENCH_STAGES.map((item, index) => {
            const isActive = item.id === activeId;
            const isPassed = index < activeIndex;
            const isLast = index === WORKBENCH_STAGES.length - 1;
            return (
              <div key={item.id} className="flex shrink-0 items-center">
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  onMouseEnter={() => {
                    if (activeId !== item.id) handleSelectStage(item.id);
                  }}
                  onFocus={() => {
                    if (activeId !== item.id) handleSelectStage(item.id);
                  }}
                  onClick={() => handleSelectStage(item.id)}
                  className={`relative flex items-center gap-2 rounded-xl px-3 py-1.5 text-xs font-medium transition-colors duration-200 cursor-pointer ${
                    isActive
                      ? 'text-fd-foreground'
                      : isPassed
                        ? 'text-fd-foreground/75 hover:bg-fd-muted/50 hover:text-fd-foreground'
                        : 'text-fd-muted-foreground hover:bg-fd-muted/50 hover:text-fd-foreground'
                  }`}
                >
                  {isActive ? (
                    <motion.span
                      layoutId="workbench-active-tab"
                      transition={SPRING_SNAPPY}
                      aria-hidden="true"
                      className={`pointer-events-none absolute inset-0 rounded-xl border ${
                        isViolation
                          ? 'border-rose-500/35 bg-rose-500/10'
                          : 'border-[var(--vl-accent-border)] bg-[var(--vl-accent-soft)] shadow-[0_0_0_1px_rgba(var(--vl-accent-rgb),0.06)]'
                      }`}
                    />
                  ) : null}

                  {/* 克制中性编号徽章 */}
                  <span
                    className={`relative z-10 inline-flex size-5 items-center justify-center rounded-md font-mono text-[10px] font-semibold transition-all duration-300 ease-out ${
                      isActive
                        ? isViolation
                          ? 'bg-rose-500 text-white'
                          : 'bg-[var(--vl-accent)] text-white dark:text-slate-950'
                        : isPassed
                          ? 'border border-[var(--vl-accent-border)] bg-fd-background/90 text-[var(--vl-accent)]'
                          : 'border border-fd-border/80 bg-fd-background/70 text-fd-muted-foreground'
                    }`}
                  >
                    {item.step}
                  </span>
                  <span className="relative z-10 whitespace-nowrap">{item.shortLabel}</span>
                </button>

                <span aria-hidden="true" className="mx-1 flex shrink-0 items-center gap-1.5">
                  <span
                    className={`relative h-[2px] w-9 overflow-hidden rounded-full transition-colors duration-300 sm:w-12 ${
                      isPassed
                        ? isViolation
                          ? 'bg-rose-500/80'
                          : 'bg-[var(--vl-accent)]/80'
                        : 'bg-fd-border/80'
                    }`}
                  >
                    {isActive && shouldAutoAdvance ? (
                      <motion.span
                        key={`${activeId}-${cycleEpoch}-${currentInterval}`}
                        initial={{ scaleX: 0 }}
                        animate={{ scaleX: 1 }}
                        transition={{ duration: currentInterval / 1000, ease: 'linear' }}
                        style={{ transformOrigin: 'left center' }}
                        className="absolute inset-0 rounded-full bg-[var(--vl-accent)]"
                      />
                    ) : null}
                  </span>
                  {isLast ? (
                    <RotateCcw className="size-2.5 text-fd-muted-foreground/60" />
                  ) : null}
                </span>
              </div>
            );
          })}
        </div>

        {/* 右侧交互控制器：自动脉冲开关 + 门禁演练切换 */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setAutoEnabled((v) => !v);
              setManualCooldown(false);
              setCycleEpoch((e) => e + 1);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-fd-border bg-fd-background/80 px-2.5 py-1.5 text-xs font-medium text-fd-muted-foreground transition-colors hover:text-fd-foreground cursor-pointer"
            title={autoEnabled ? '悬停代码时会自动暂停，点击可手动关闭自动脉冲' : '恢复自动链路脉冲'}
          >
            {shouldAutoAdvance ? (
              <Pause className="size-3 text-[var(--vl-accent)]" />
            ) : (
              <Play className="size-3" />
            )}
            <span>
              {!autoEnabled
                ? '继续脉冲'
                : isHovered
                  ? '已悬停暂停'
                  : manualCooldown
                    ? '深度阅览中'
                    : '自动脉冲中'}
            </span>
          </button>

          <div
            className="inline-flex items-center rounded-lg border border-fd-border bg-fd-background/80 p-0.5 text-xs"
            role="group"
            aria-label="门禁演练模式"
          >
            <button
              type="button"
              onClick={() => setMode('pass')}
              className={`rounded-md px-2.5 py-1 font-medium transition-colors cursor-pointer ${
                !isViolation
                  ? 'bg-[var(--vl-accent-soft)] text-[var(--vl-accent)]'
                  : 'text-fd-muted-foreground hover:text-fd-foreground'
              }`}
            >
              合规通过
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('violation');
                setHoveredHint(null);
              }}
              className={`rounded-md px-2.5 py-1 font-medium transition-colors cursor-pointer ${
                isViolation
                  ? 'bg-rose-500/14 text-rose-600 dark:text-rose-400'
                  : 'text-fd-muted-foreground hover:text-fd-foreground'
              }`}
            >
              触发门禁
            </button>
          </div>
        </div>
      </div>

      {/* 主体双栏：固定最小高度避免切换时页面抖动 */}
      <div className="grid grid-cols-1 lg:grid-cols-12">
        {/* 代码窗口 */}
        <div
          className="relative flex min-h-[380px] flex-col border-b border-fd-border/80 lg:col-span-7 lg:border-r lg:border-b-0"
          style={{ backgroundColor: 'var(--vl-code-bg)' }}
        >
          <div
            className="flex items-center justify-between gap-2 border-b border-fd-border/70 px-4 py-2.5"
            style={{ backgroundColor: 'var(--vl-code-header)' }}
          >
            <div className="flex min-w-0 items-center gap-2 text-xs">
              <FileCode2 className="size-3.5 shrink-0 text-[var(--vl-accent)]" />
              <div className="grid min-w-0 grid-cols-1 grid-rows-1">
                <AnimatePresence initial={false}>
                  <motion.span
                    key={stage.filePath}
                    initial={{ opacity: 0, y: 3 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -3, pointerEvents: 'none' }}
                    transition={{ duration: 0.2, ease: EASE_PRECISION }}
                    className="col-start-1 row-start-1 truncate font-mono text-[11.5px] text-fd-foreground/90"
                  >
                    {stage.filePath}
                  </motion.span>
                </AnimatePresence>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {!isViolation ? (
                <span className="hidden items-center gap-1 rounded-md border border-[var(--vl-accent-border)] bg-[var(--vl-accent-soft)] px-2 py-0.5 text-[10.5px] text-[var(--vl-accent)] sm:inline-flex">
                  <Sparkles className="size-2.5" />
                  <span>悬停虚线符号查看 TS 类型</span>
                </span>
              ) : null}
              <button
                type="button"
                onClick={() => void copy(codeToRender, stage.id)}
                className="inline-flex items-center gap-1 rounded-md border border-fd-border bg-fd-background/80 px-2 py-1 text-[11px] text-fd-muted-foreground transition-colors hover:text-fd-foreground cursor-pointer"
                aria-label="复制当前代码片段"
              >
                {copiedKey === stage.id ? (
                  <>
                    <Check className="size-3 text-[var(--vl-accent)]" />
                    <span className="text-[var(--vl-accent)]">已复制</span>
                  </>
                ) : (
                  <>
                    <Copy className="size-3" />
                    <span>复制</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* 代码视口：同格层叠交叉淡入 + 恒定最小高度，消除空白闪烁与跳动 */}
          <div className="relative grid min-h-[384px] flex-1 grid-cols-1 grid-rows-1 overflow-hidden">
            <AnimatePresence initial={false}>
              <motion.div
                key={`${stage.id}-${mode}`}
                initial={{ opacity: 0, y: 6, filter: 'blur(2px)' }}
                animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                exit={{ opacity: 0, y: -6, filter: 'blur(2px)', pointerEvents: 'none' }}
                transition={{ duration: 0.26, ease: EASE_PRECISION }}
                className="vl-scroll-thin col-start-1 row-start-1 overflow-x-auto py-3.5 text-left font-mono text-[12.5px] leading-[1.72]"
              >
                <pre className="group/code m-0 min-w-full w-max bg-transparent p-0">
                  <code>
                    {highlightedLines.map((line) => {
                      const isFocused = focusSet.has(line.lineNumber);
                      return (
                        <div
                          key={line.lineNumber}
                          className={`flex pr-6 transition-all duration-200 ${
                            isFocused
                              ? isViolation
                                ? 'border-l-2 border-rose-500 bg-rose-500/[0.08] pl-[14px]'
                                : 'border-l-2 border-[var(--vl-accent)] bg-[var(--vl-accent-soft)] pl-[14px]'
                              : 'border-l-2 border-transparent pl-[14px] opacity-75 group-hover/code:opacity-100'
                          }`}
                        >
                          <span className="mr-4 inline-block w-5 shrink-0 select-none text-right text-[11px] text-fd-muted-foreground/50">
                            {line.lineNumber}
                          </span>
                          <span className="whitespace-pre">
                            {line.tokens.length === 0 ? ' ' : null}
                            {line.tokens.map((token, tIdx) => {
                              const hint = matchTokenHint(token, hintMap);
                              const isHintActive =
                                hint &&
                                hoveredHint?.hint.symbol === hint.symbol &&
                                hoveredHint.lineNumber === line.lineNumber;

                              if (hint) {
                                return (
                                  <span
                                    key={tIdx}
                                    tabIndex={0}
                                    onMouseEnter={() =>
                                      setHoveredHint({ hint, lineNumber: line.lineNumber })
                                    }
                                    onFocus={() =>
                                      setHoveredHint({ hint, lineNumber: line.lineNumber })
                                    }
                                    className={`vl-shiki-token cursor-help rounded-xs underline decoration-dotted underline-offset-4 transition-colors ${
                                      isHintActive
                                        ? 'bg-[var(--vl-accent-soft)] decoration-[var(--vl-accent)]'
                                        : 'decoration-[var(--vl-accent)]/55 hover:bg-[var(--vl-accent-soft)]'
                                    }`}
                                    style={
                                      {
                                        '--shiki-light': token.lightColor,
                                        '--shiki-dark': token.darkColor,
                                        fontStyle: token.fontStyle === 1 ? 'italic' : undefined,
                                      } as React.CSSProperties
                                    }
                                  >
                                    {token.content}
                                  </span>
                                );
                              }

                              return (
                                <span
                                  key={tIdx}
                                  className="vl-shiki-token"
                                  style={
                                    {
                                      '--shiki-light': token.lightColor,
                                      '--shiki-dark': token.darkColor,
                                      fontStyle: token.fontStyle === 1 ? 'italic' : undefined,
                                    } as React.CSSProperties
                                  }
                                >
                                  {token.content}
                                </span>
                              );
                            })}
                          </span>
                        </div>
                      );
                    })}
                  </code>
                </pre>
              </motion.div>
            </AnimatePresence>
          </div>

          {/* 底部状态条：同格层叠交叉淡入，悬停类型提示零闪烁 */}
          <div className="grid min-h-[64px] grid-cols-1 grid-rows-1 items-center border-t border-fd-border/70 px-4 py-2.5 text-left">
            <AnimatePresence initial={false}>
              {isViolation ? (
                <motion.div
                  key="violation-bar"
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4, pointerEvents: 'none' }}
                  transition={{ duration: 0.18, ease: EASE_PRECISION }}
                  className="col-start-1 row-start-1 flex items-start gap-2.5 text-xs"
                >
                  <AlertTriangle className="mt-0.5 size-4 shrink-0 text-rose-500" />
                  <div className="min-w-0">
                    <p className="font-mono text-[11px] font-semibold text-rose-600 dark:text-rose-400">
                      BLOCKED · {stage.violationRule}
                    </p>
                    <p className="mt-0.5 leading-relaxed text-fd-foreground/85">
                      {stage.violationMessage}
                    </p>
                  </div>
                </motion.div>
              ) : hoveredHint ? (
                <motion.div
                  key={`hint-${hoveredHint.hint.symbol}`}
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4, pointerEvents: 'none' }}
                  transition={{ duration: 0.16, ease: EASE_PRECISION }}
                  className="col-start-1 row-start-1 space-y-1 text-xs"
                >
                  <div className="flex items-center gap-2 font-mono text-[11px]">
                    <span className="inline-flex w-[84px] shrink-0 items-center justify-center rounded bg-[var(--vl-accent-soft)] px-1.5 py-0.5 font-semibold whitespace-nowrap text-[var(--vl-accent)]">
                      TS 7 Hover
                    </span>
                    <code className="min-w-0 flex-1 truncate text-fd-foreground">
                      {hoveredHint.hint.signature}
                    </code>
                  </div>
                  <p className="text-[11.5px] text-fd-muted-foreground">{hoveredHint.hint.doc}</p>
                </motion.div>
              ) : (
                <motion.div
                  key="hint-idle"
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4, pointerEvents: 'none' }}
                  transition={{ duration: 0.18, ease: EASE_PRECISION }}
                  className="col-start-1 row-start-1 flex flex-wrap items-center justify-between gap-2 py-1 text-[11.5px] text-fd-muted-foreground"
                >
                  <span>
                    将鼠标悬停在代码中的虚线标识符上（如{' '}
                    <code className="font-mono text-fd-foreground">
                      {stage.typeHints[0]?.symbol}
                    </code>
                    、
                    <code className="font-mono text-fd-foreground">
                      {stage.typeHints[1]?.symbol}
                    </code>
                    ），实时预览类型推导签名。
                  </span>
                  <span className="font-mono text-[10.5px] text-fd-muted-foreground/80">
                    {stage.layerBadge}
                  </span>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>

        {/* 右侧：推导遥测 + 机械门禁检查清单（同格层叠交叉淡入，无空白闪烁） */}
        <div className="grid min-h-[380px] grid-cols-1 grid-rows-1 p-4 text-left sm:p-5 lg:col-span-5">
          <AnimatePresence initial={false}>
            <motion.div
              key={`${stage.id}-${mode}-inspector`}
              initial={{ opacity: 0, y: 5, filter: 'blur(1.5px)' }}
              animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
              exit={{ opacity: 0, y: -5, filter: 'blur(1.5px)', pointerEvents: 'none' }}
              transition={{ duration: 0.24, ease: EASE_PRECISION }}
              className="col-start-1 row-start-1 space-y-4"
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] font-medium uppercase tracking-wider text-[var(--vl-accent)]">
                    Stage {stage.step} · {stage.shortLabel}
                  </span>
                  <span
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10.5px] font-medium ${
                      isViolation
                        ? 'border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-rose-400'
                        : 'border-[var(--vl-accent-border)] bg-[var(--vl-accent-soft)] text-[var(--vl-accent)]'
                    }`}
                  >
                    {isViolation ? (
                      <>
                        <ShieldAlert className="size-3" />
                        GATE BLOCKED
                      </>
                    ) : (
                      <>
                        <ShieldCheck className="size-3" />
                        VERIFIED
                      </>
                    )}
                  </span>
                </div>
                <h3 className="mt-1.5 text-base font-semibold tracking-tight text-fd-foreground">
                  {stage.title}
                </h3>
                <p className="mt-1 text-xs leading-relaxed text-fd-muted-foreground">
                  {stage.summary}
                </p>
              </div>

              {/* 实时推导输出 */}
              <div className="rounded-xl border border-fd-border/80 bg-fd-background/70 p-3">
                <p className="font-mono text-[10.5px] font-medium uppercase tracking-wider text-fd-muted-foreground">
                  {stage.derivedTitle}
                </p>
                <dl className="mt-2.5 space-y-2">
                  {stage.derivedMeta.map((row) => (
                    <div
                      key={row.key}
                      className="flex flex-col gap-0.5 border-b border-fd-border/50 pb-1.5 last:border-b-0 last:pb-0 sm:flex-row sm:items-baseline sm:justify-between sm:gap-3"
                    >
                      <dt className="shrink-0 font-mono text-[11px] text-fd-muted-foreground">
                        {row.key}
                      </dt>
                      <dd className="truncate font-mono text-[11px] font-medium text-fd-foreground">
                        {row.value}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>

              {/* 机械门禁检查状态 */}
              <div className="space-y-2">
                <p className="font-mono text-[10.5px] font-medium uppercase tracking-wider text-fd-muted-foreground">
                  {isViolation ? '触发拦截的机械规则' : '实时通过的工程护栏'}
                </p>
                <ul className="space-y-1.5">
                  {checks.map((check) => (
                    <li
                      key={check.label}
                      className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 text-xs ${
                        check.status === 'blocked'
                          ? 'border-rose-500/25 bg-rose-500/[0.06]'
                          : 'border-fd-border/75 bg-fd-background/55'
                      }`}
                    >
                      {check.status === 'blocked' ? (
                        <ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-rose-500" />
                      ) : (
                        <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-[var(--vl-accent)]" />
                      )}
                      <div className="min-w-0">
                        <p className="font-mono text-[11.5px] font-medium text-fd-foreground">
                          {check.label}
                        </p>
                        <p className="text-[11px] text-fd-muted-foreground">{check.detail}</p>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            </motion.div>
          </AnimatePresence>
        </div>
      </div>
    </div>
  );
}
