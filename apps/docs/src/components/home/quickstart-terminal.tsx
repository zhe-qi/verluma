import { ArrowRight, Check, Copy, Terminal } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useMemo, useState } from 'react';
import { QUICKSTART_STEPS } from './data';
import { highlightLines } from './highlight';
import { EASE_PRECISION, SPRING_SNAPPY, SectionReveal, useCopyFeedback } from './motion';

const ALL_STEPS_SCRIPT = QUICKSTART_STEPS.map((s) => `# ${s.step}. ${s.title}\n${s.command}`).join(
  '\n\n',
);

export function QuickstartTerminal() {
  const [activeIndex, setActiveIndex] = useState(0);
  const { copiedKey, copy } = useCopyFeedback();

  const current = QUICKSTART_STEPS[activeIndex] ?? QUICKSTART_STEPS[0];
  const highlightedCmd = useMemo(
    () => highlightLines(current.command, 'bash'),
    [current.command],
  );

  const isStepCopied = copiedKey === `step-${current.step}`;
  const isAllCopied = copiedKey === 'all-steps';

  return (
    <section id="quickstart" className="relative scroll-mt-20 py-20 sm:py-24">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <SectionReveal>
          <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
            <div className="max-w-2xl">
              <div className="inline-flex items-center gap-2 font-mono text-xs font-medium uppercase tracking-wider text-[var(--vl-accent)]">
                <Terminal className="size-3.5" />
                <span>4-Step Local Bootstrap</span>
              </div>
              <h2 className="mt-2.5 text-2xl font-semibold tracking-tight text-fd-foreground sm:text-3xl lg:text-4xl">
                4 条命令，拉起完整生产级本地环境
              </h2>
              <p className="mt-3 text-sm leading-relaxed text-fd-muted-foreground sm:text-base">
                前置 Node.js <code className="font-mono text-xs text-fd-foreground">&gt;= 26.0.0</code>、
                pnpm <code className="font-mono text-xs text-fd-foreground">12.26.0</code> 与
                Docker。克隆仓库或通过模板生成后，按序执行即可启动 API、管理台与全部基础服务。
              </p>
            </div>

            <button
              type="button"
              onClick={() => void copy(ALL_STEPS_SCRIPT, 'all-steps')}
              className={`inline-flex shrink-0 items-center gap-1.5 self-start rounded-xl border px-3.5 py-2 text-xs font-medium transition-colors cursor-pointer sm:self-auto ${
                isAllCopied
                  ? 'border-[var(--vl-accent-border)] bg-[var(--vl-accent-soft)] text-[var(--vl-accent)]'
                  : 'border-fd-border bg-fd-card text-fd-foreground hover:bg-fd-accent'
              }`}
            >
              {isAllCopied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              <span>{isAllCopied ? '已复制全部 4 步' : '复制全部 4 步'}</span>
            </button>
          </div>
        </SectionReveal>

        <SectionReveal delay={0.08} className="mt-10">
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            {/* 左侧步骤轨：统一容器 + 连续时间线进度轴 + layoutId 丝滑滑块 */}
            <div
              className="relative flex flex-col justify-between rounded-2xl border border-fd-border/80 bg-fd-card/35 p-2 lg:col-span-5"
              role="tablist"
              aria-label="4 步启动流程"
            >
              <div className="space-y-1">
                {QUICKSTART_STEPS.map((item, idx) => {
                  const isActive = idx === activeIndex;
                  const isCompleted = idx < activeIndex;
                  const isLast = idx === QUICKSTART_STEPS.length - 1;
                  const isReadyStep = item.duration === 'Ready';

                  return (
                    <button
                      key={item.step}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      onClick={() => setActiveIndex(idx)}
                      className="group relative flex w-full items-start gap-3.5 rounded-xl px-3.5 py-3.5 text-left transition-colors cursor-pointer"
                    >
                      {isActive ? (
                        <motion.span
                          layoutId="quickstart-active-surface"
                          transition={SPRING_SNAPPY}
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-0 rounded-xl bg-fd-card/95 dark:bg-white/[0.055]"
                        />
                      ) : (
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-0 rounded-xl transition-colors duration-200 group-hover:bg-fd-card/50 dark:group-hover:bg-white/[0.025]"
                        />
                      )}

                      {/* 节点与纵向连接线 */}
                      <div className="relative z-10 flex flex-col items-center self-stretch pt-0.5">
                        <span
                          className={`relative inline-flex size-6 shrink-0 items-center justify-center rounded-full font-mono text-[11px] font-semibold transition-all duration-300 ${
                            isActive
                              ? 'bg-[var(--vl-accent)] text-white dark:text-slate-950'
                              : isCompleted
                                ? 'border border-[var(--vl-accent)]/40 bg-[var(--vl-accent-soft)] text-[var(--vl-accent)]'
                                : 'border border-fd-border bg-fd-background text-fd-muted-foreground group-hover:border-fd-foreground/30 group-hover:text-fd-foreground'
                          }`}
                        >
                          {isCompleted ? <Check className="size-3 stroke-[2.4]" /> : item.step}
                        </span>

                        {!isLast ? (
                          <span
                            aria-hidden="true"
                            className={`mt-1.5 -mb-5 w-px flex-1 transition-colors duration-300 ${
                              isCompleted
                                ? 'bg-[var(--vl-accent)]/55'
                                : isActive
                                  ? 'bg-gradient-to-b from-[var(--vl-accent)]/40 to-fd-border/70'
                                  : 'bg-fd-border/65'
                            }`}
                          />
                        ) : null}
                      </div>

                      <div className="relative z-10 min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <h3
                            className={`text-[13.5px] font-semibold tracking-tight transition-colors duration-200 ${
                              isActive
                                ? 'text-fd-foreground'
                                : 'text-fd-foreground/80 group-hover:text-fd-foreground'
                            }`}
                          >
                            {item.title}
                          </h3>
                          <span
                            className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10.5px] tabular-nums transition-colors duration-200 ${
                              isReadyStep && isActive
                                ? 'border-[var(--vl-accent-2)]/30 bg-[var(--vl-accent-2)]/10 text-[var(--vl-accent-2)]'
                                : isActive
                                  ? 'border-fd-border/80 bg-fd-background/80 text-fd-foreground/85'
                                  : 'border-fd-border/70 bg-fd-background/60 text-fd-muted-foreground'
                            }`}
                          >
                            {isReadyStep ? (
                              <span
                                className={`size-1.5 rounded-full ${
                                  isActive ? 'bg-[var(--vl-accent-2)]' : 'bg-fd-muted-foreground/60'
                                }`}
                              />
                            ) : null}
                            {item.duration}
                          </span>
                        </div>
                        <p
                          className={`mt-1 text-xs leading-relaxed transition-colors duration-200 ${
                            isActive ? 'text-fd-muted-foreground' : 'text-fd-muted-foreground/80'
                          }`}
                        >
                          {item.subtitle}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 右侧交互终端窗 */}
            <div
              className="flex flex-col overflow-hidden rounded-2xl border border-fd-border/90 shadow-sm lg:col-span-7"
              style={{ backgroundColor: 'var(--vl-code-bg)' }}
            >
              {/* 终端标题栏 */}
              <div
                className="flex items-center justify-between gap-3 border-b border-fd-border/80 px-4 py-3"
                style={{ backgroundColor: 'var(--vl-code-header)' }}
              >
                <div className="flex items-center gap-2">
                  <span className="size-2.5 rounded-full bg-fd-border" />
                  <span className="size-2.5 rounded-full bg-fd-border" />
                  <span className="size-2.5 rounded-full bg-fd-border" />
                  <span className="ml-2 font-mono text-xs text-fd-muted-foreground">
                    zsh — my-app (Step {current.step} / 04)
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => void copy(current.command, `step-${current.step}`)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-fd-border bg-fd-background/80 px-2.5 py-1 text-xs text-fd-muted-foreground transition-colors hover:text-fd-foreground cursor-pointer"
                >
                  {isStepCopied ? (
                    <>
                      <Check className="size-3 text-[var(--vl-accent)]" />
                      <span className="text-[var(--vl-accent)]">已复制</span>
                    </>
                  ) : (
                    <>
                      <Copy className="size-3" />
                      <span>复制命令</span>
                    </>
                  )}
                </button>
              </div>

              {/* 终端命令与输出主体：同格层叠交叉淡入，消除切换闪烁 */}
              <div className="flex flex-1 flex-col justify-between p-5 font-mono text-[13px]">
                <div className="grid grid-cols-1 grid-rows-1">
                  <AnimatePresence initial={false}>
                    <motion.div
                      key={current.step}
                      initial={{ opacity: 0, y: 6, filter: 'blur(2px)' }}
                      animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                      exit={{ opacity: 0, y: -4, filter: 'blur(2px)', pointerEvents: 'none' }}
                      transition={{ duration: 0.24, ease: EASE_PRECISION }}
                      className="col-start-1 row-start-1 space-y-5"
                    >
                      {/* 当前命令 */}
                      <div className="vl-scroll-thin flex items-center gap-2.5 overflow-x-auto rounded-xl border border-fd-border/80 bg-fd-card/70 px-4 py-3">
                        <span className="select-none font-semibold text-[var(--vl-accent)]">$</span>
                        <code className="whitespace-nowrap">
                          {highlightedCmd[0]?.tokens.map((token, idx) => (
                            <span
                              key={idx}
                              className="vl-shiki-token"
                              style={
                                {
                                  '--shiki-light': token.lightColor,
                                  '--shiki-dark': token.darkColor,
                                } as React.CSSProperties
                              }
                            >
                              {token.content}
                            </span>
                          ))}
                        </code>
                      </div>

                      {/* 模拟输出预览 */}
                      <div className="space-y-2.5 px-1 text-xs leading-relaxed">
                        {current.outputLines.map((line, i) => (
                          <motion.p
                            key={line.text}
                            initial={{ opacity: 0, x: -4 }}
                            animate={{ opacity: 1, x: 0 }}
                            transition={{
                              duration: 0.22,
                              delay: 0.04 * i,
                              ease: EASE_PRECISION,
                            }}
                            className={
                              line.tone === 'ok'
                                ? 'text-[var(--vl-accent-2)]'
                                : line.tone === 'accent'
                                  ? 'text-[var(--vl-accent)]'
                                  : line.tone === 'info'
                                    ? 'text-fd-foreground'
                                    : 'text-fd-muted-foreground'
                            }
                          >
                            {line.text}
                          </motion.p>
                        ))}
                      </div>
                    </motion.div>
                  </AnimatePresence>
                </div>

                {/* 终端底栏：下一步导航与真实提示 */}
                <div className="mt-8 flex flex-wrap items-center justify-between gap-3 border-t border-fd-border/70 pt-4 font-sans text-xs text-fd-muted-foreground">
                  <span>
                    自建数据库/Redis 可附加 <code className="font-mono text-fd-foreground">--no-docker</code>，轻量场景可用{' '}
                    <code className="font-mono text-fd-foreground">HATCHET_PROVIDER=stub</code>
                  </span>

                  <button
                    type="button"
                    onClick={() => setActiveIndex((prev) => (prev + 1) % QUICKSTART_STEPS.length)}
                    className="inline-flex items-center gap-1 rounded-lg border border-fd-border bg-fd-card px-3 py-1.5 font-medium text-fd-foreground transition-colors hover:border-[var(--vl-accent-border)] hover:text-[var(--vl-accent)] cursor-pointer"
                  >
                    <span>{activeIndex === QUICKSTART_STEPS.length - 1 ? '回到第 1 步' : '查看下一步'}</span>
                    <ArrowRight className="size-3.5" />
                  </button>
                </div>
              </div>
            </div>
          </div>
        </SectionReveal>
      </div>
    </section>
  );
}
