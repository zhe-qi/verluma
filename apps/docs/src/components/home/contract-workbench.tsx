import { Tabs, TabsContent, TabsList, TabsTrigger } from 'fumadocs-ui/components/ui/tabs';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  FileCode2,
  Pause,
  Play,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { WORKBENCH_STAGES, type CodeTypeHint, type WorkbenchStageId } from './data';
import { highlightLines, type HighlightToken } from './highlight';
import { EASE_PRECISION, useAnimationInView, useCopyFeedback } from './motion';

const DEMO_STEP_MS = 5400;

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

/** 通过阶段标签切换契约、代码与门禁演练。 */
export function ContractWorkbench() {
  const workbench = useRef<HTMLDivElement>(null);
  const playbackButton = useRef<HTMLButtonElement>(null);
  const [activeId, setActiveId] = useState<WorkbenchStageId>('contract');
  const [mode, setMode] = useState<'pass' | 'violation'>('pass');
  const [playing, setPlaying] = useState(false);
  const [isReading, setIsReading] = useState(false);
  const [hoveredHint, setHoveredHint] = useState<HoveredHintState | null>(null);
  const visible = useAnimationInView(workbench);
  const { copiedKey, copy } = useCopyFeedback();

  const activeIndex = WORKBENCH_STAGES.findIndex((stage) => stage.id === activeId);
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

  useEffect(() => {
    if (!visible) {
      setHoveredHint(null);
    }
  }, [visible]);

  useEffect(() => {
    if (!playing || !visible || isReading || isViolation) return;

    const timer = window.setTimeout(() => {
      setHoveredHint(null);
      setActiveId(WORKBENCH_STAGES[(activeIndex + 1) % WORKBENCH_STAGES.length].id);
    }, DEMO_STEP_MS);

    return () => window.clearTimeout(timer);
  }, [playing, visible, isReading, isViolation, activeIndex]);

  const handleSelectStage = (id: string) => {
    const selected = WORKBENCH_STAGES.find((stage) => stage.id === id);
    if (!selected) return;

    setPlaying(false);
    setHoveredHint(null);
    setActiveId(selected.id);
  };

  const checks = isViolation ? stage.violationChecks : stage.checks;

  return (
    <Tabs
      ref={workbench}
      value={activeId}
      onValueChange={handleSelectStage}
      onFocusCapture={(event) => {
        if (!playbackButton.current?.contains(event.target)) setPlaying(false);
      }}
      className={`relative mx-auto w-full max-w-6xl overflow-hidden rounded-2xl border bg-fd-card shadow-[0_24px_64px_-32px_rgba(2,132,199,0.2)] transition-colors duration-300 dark:shadow-[0_28px_76px_-36px_rgba(0,0,0,0.72)] ${
        isViolation ? 'border-rose-500/40' : 'border-fd-border/90'
      }`}
    >
      <div className="flex flex-col border-b border-fd-border/80 lg:flex-row">
        <TabsList
          aria-label="契约驱动全栈流转阶段"
          className="grid min-w-0 flex-1 grid-cols-2 gap-1 p-1.5 sm:grid-cols-4"
        >
          {WORKBENCH_STAGES.map((item) => (
            <TabsTrigger
              key={item.id}
              value={item.id}
              className="group flex min-h-11 min-w-0 cursor-pointer items-center justify-center gap-2 rounded-md px-2 text-sm font-medium text-fd-muted-foreground transition-colors hover:bg-fd-muted/50 hover:text-fd-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-fd-ring data-[active]:bg-[var(--vl-accent-soft)] data-[active]:font-semibold data-[active]:text-fd-foreground"
            >
              <span
                aria-hidden="true"
                className="font-mono text-[11px] tabular-nums group-data-[active]:text-sky-700 dark:group-data-[active]:text-sky-300"
              >
                {item.step}
              </span>
              <span>{item.shortLabel}</span>
            </TabsTrigger>
          ))}
        </TabsList>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-fd-border/80 px-3 py-2 lg:border-t-0 lg:border-l">
          <button
            ref={playbackButton}
            type="button"
            disabled={isViolation}
            onClick={() => setPlaying((value) => !value)}
            className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs font-medium text-fd-muted-foreground transition-colors hover:bg-fd-muted hover:text-fd-foreground disabled:cursor-default disabled:opacity-50"
          >
            {playing ? (
              <Pause aria-hidden="true" className="size-3.5" />
            ) : (
              <Play aria-hidden="true" className="size-3.5" />
            )}
            <span>{playing ? '暂停演示' : '播放演示'}</span>
          </button>

          <div
            className="inline-flex items-center rounded-lg border border-fd-border bg-fd-background/80 p-0.5 text-xs"
            role="group"
            aria-label="门禁演练模式"
          >
            <button
              type="button"
              aria-pressed={!isViolation}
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
              aria-pressed={isViolation}
              onClick={() => {
                setPlaying(false);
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
      {WORKBENCH_STAGES.filter((item) => item.id !== activeId).map((item) => (
        <TabsContent key={item.id} value={item.id} keepMounted />
      ))}
      <TabsContent
        key={stage.id}
        value={stage.id}
        onMouseEnter={() => setIsReading(true)}
        onMouseLeave={() => {
          setIsReading(false);
          setHoveredHint(null);
        }}
        className="grid grid-cols-1 outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fd-ring lg:grid-cols-12"
      >
        {/* 代码窗口 */}
        <div
          className="relative flex min-h-[380px] min-w-0 flex-col border-b border-fd-border/80 lg:col-span-7 lg:border-r lg:border-b-0"
          style={{ backgroundColor: 'var(--vl-code-bg)' }}
        >
          <div
            className="flex items-center justify-between gap-2 border-b border-fd-border/70 px-4 py-2.5"
            style={{ backgroundColor: 'var(--vl-code-header)' }}
          >
            <div className="flex min-w-0 items-center gap-2 text-xs">
              <FileCode2 className="size-3.5 shrink-0 text-[var(--vl-accent)]" />
              <div className="grid min-w-0 grid-cols-1 grid-rows-1">
                <span
                  key={stage.filePath}
                  className="vl-stage-enter col-start-1 row-start-1 truncate font-mono text-[11.5px] text-fd-foreground/90"
                >
                  {stage.filePath}
                </span>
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

          <div className="relative grid min-h-[384px] flex-1 grid-cols-1 grid-rows-1 overflow-hidden">
            <div
              key={`${stage.id}-${mode}`}
              className="vl-stage-enter vl-scroll-thin col-start-1 row-start-1 overflow-x-auto py-3.5 text-left font-mono text-[12.5px] leading-[1.72]"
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
            </div>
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

        {/* 右侧：推导遥测 + 机械门禁检查清单 */}
        <div className="grid min-h-[380px] min-w-0 grid-cols-1 grid-rows-1 p-4 text-left sm:p-5 lg:col-span-5">
          <div
            key={`${stage.id}-${mode}-inspector`}
            className="vl-stage-enter col-start-1 row-start-1 space-y-4"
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
          </div>
        </div>
      </TabsContent>
    </Tabs>
  );
}
