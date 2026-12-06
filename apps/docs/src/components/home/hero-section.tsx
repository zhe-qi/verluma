import { Link } from '@tanstack/react-router';
import { ArrowRight, Check, Copy, Terminal } from 'lucide-react';
import { motion } from 'motion/react';
import { useState } from 'react';
import { appLogoUrl, githubUrl } from '@/lib/shared';
import { ContractWorkbench } from './contract-workbench';
import { GridCanvas } from './grid-canvas';
import { GitHubMark, SPRING_SNAPPY, useCopyFeedback } from './motion';

const TECH_STACK = [
  'TypeScript 7',
  'Fastify 5',
  'Effect 4',
  'Zod v4',
  'AWS Cedar',
  'PostgreSQL 18',
  'React 19',
] as const;

const TEMPLATE_COMMAND =
  'git clone https://github.com/zhe-qi/verluma.git && cd verluma && pnpm template create --out ../my-app';

export function HeroSection() {
  const [preset, setPreset] = useState<'full' | 'slim'>('full');
  const { copiedKey, copy } = useCopyFeedback();

  const command =
    preset === 'slim' ? `${TEMPLATE_COMMAND} --preset without-import-export` : TEMPLATE_COMMAND;
  const isCopied = copiedKey === preset;

  return (
    <section className="relative overflow-hidden pt-14 pb-16 sm:pt-20 sm:pb-22 lg:pt-24 lg:pb-24">
      <GridCanvas />

      <div className="relative z-1 mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        {/* 顶部定位内容 */}
        <div className="mx-auto max-w-5xl text-center">
          {/* 技术栈精密徽章 */}
          <div className="inline-flex max-w-full items-center gap-2 rounded-full border border-fd-border/90 bg-fd-card/90 px-3 py-1.5 text-xs text-fd-muted-foreground shadow-xs">
            <img src={appLogoUrl} alt="" width={16} height={16} className="shrink-0 object-contain" />
            <span className="size-1.5 shrink-0 rounded-full bg-[var(--vl-accent)]" />
            <span className="truncate font-mono text-[11px] tracking-tight text-fd-foreground/90">
              {TECH_STACK.slice(0, 5).join(' · ')}
              <span className="hidden sm:inline"> · {TECH_STACK.slice(5).join(' · ')}</span>
            </span>
          </div>

          {/* 主标题 */}
          <h1 className="mt-6 text-balance text-3xl font-semibold tracking-[-0.03em] text-fd-foreground sm:text-5xl lg:text-[3.15rem] lg:leading-[1.15]">
            深模块边界，
            <span className="bg-gradient-to-r from-[var(--vl-accent)] to-[var(--vl-accent-2)] bg-clip-text text-transparent">
              强反馈闭环
            </span>
            <br />
            为 AI 辅助开发而生的企业级 AI 全栈底座
          </h1>

          {/* 副标题 */}
          <p className="mx-auto mt-5 max-w-3xl text-pretty text-base leading-relaxed text-fd-muted-foreground sm:text-lg">
            一份 Zod 契约同源驱动 oRPC、Scalar 文档、MCP 与高定 React 管理台；以{' '}
            <code className="rounded bg-fd-muted px-1.5 py-0.5 font-mono text-[0.9em] text-fd-foreground">
              oxlint
            </code>{' '}
            分层约束、AWS Cedar 静态校验与迁移门禁建立机器反馈闭环，让代码库在业务膨胀与人机高频迭代中始终边界清晰。
          </p>

          {/* CTA 按钮组 */}
          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            <Link
              to="/docs/$"
              params={{ _splat: '' }}
              className="group inline-flex items-center gap-2 rounded-xl bg-fd-foreground px-5 py-2.5 text-sm font-medium text-fd-background shadow-sm transition-all hover:opacity-92 active:scale-[0.98]"
            >
              <span>阅读文档</span>
              <ArrowRight className="size-4 transition-transform duration-200 group-hover:translate-x-0.5" />
            </Link>

            <a
              href={githubUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-2 rounded-xl border border-fd-border bg-fd-card/90 px-5 py-2.5 text-sm font-medium text-fd-foreground transition-colors hover:bg-fd-accent active:scale-[0.98]"
            >
              <GitHubMark className="size-4" />
              <span>GitHub 源码</span>
            </a>
          </div>

          {/* 模板生成命令 */}
          <div className="mx-auto mt-6 flex max-w-2xl flex-col items-center gap-2.5">
            <div className="flex w-full items-center justify-between gap-3 rounded-xl border border-fd-border/90 bg-fd-card/95 px-4 py-3 text-left shadow-xs">
              <div className="vl-scroll-thin min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs sm:text-[12.5px]">
                <div className="inline-flex items-center gap-2">
                  <Terminal aria-hidden="true" className="size-3.5 shrink-0 text-[var(--vl-accent)]" />
                  <span aria-hidden="true" className="select-none text-fd-muted-foreground">$</span>
                  <code className="font-medium text-fd-foreground">{command}</code>
                </div>
              </div>

              <motion.button
                type="button"
                whileTap={{ scale: 0.94 }}
                transition={SPRING_SNAPPY}
                onClick={() => void copy(command, preset)}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                  isCopied
                    ? 'border-[var(--vl-accent-border)] bg-[var(--vl-accent-soft)] text-[var(--vl-accent)]'
                    : 'border-fd-border bg-fd-background/90 text-fd-muted-foreground hover:text-fd-foreground'
                }`}
                aria-label="一键复制克隆与生成命令"
              >
                {isCopied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                <span>{isCopied ? '已复制' : '一键复制'}</span>
              </motion.button>
            </div>

            <div className="flex flex-wrap items-center justify-center gap-2 text-[11.5px] text-fd-muted-foreground">
              <span>模板预设：</span>
              <button
                type="button"
                onClick={() => setPreset('full')}
                className={`rounded-md px-2 py-0.5 font-medium transition-colors cursor-pointer ${
                  preset === 'full'
                    ? 'bg-[var(--vl-accent-soft)] text-[var(--vl-accent)]'
                    : 'hover:text-fd-foreground'
                }`}
              >
                完整 17 域（默认）
              </button>
              <span aria-hidden="true" className="text-fd-border">
                /
              </span>
              <button
                type="button"
                onClick={() => setPreset('slim')}
                className={`rounded-md px-2 py-0.5 font-medium transition-colors cursor-pointer ${
                  preset === 'slim'
                    ? 'bg-[var(--vl-accent-soft)] text-[var(--vl-accent)]'
                    : 'hover:text-fd-foreground'
                }`}
              >
                精简预设（不含导入导出）
              </button>
            </div>
          </div>
        </div>

        {/* 核心交互舞台：契约驱动全链路工作台 */}
        <div id="workbench" className="mt-12 scroll-mt-24 sm:mt-14">
          <ContractWorkbench />
        </div>
      </div>
    </section>
  );
}
