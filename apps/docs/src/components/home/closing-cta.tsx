import { Link } from '@tanstack/react-router';
import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Check,
  Copy,
  GitPullRequest,
  MessageSquare,
  Scale,
  Share2,
  Star,
} from 'lucide-react';
import { appLogoUrl, appName, githubUrl } from '@/lib/shared';
import { GitHubMark, SectionReveal, useCopyFeedback } from './motion';

const FOOTER_COLUMNS = [
  {
    title: '首页导览',
    links: [
      { label: '契约链路工作台', href: '/#workbench', external: false },
      { label: '管理台与 AI 体验', href: '/#showcase', external: false },
      { label: 'Monorepo 架构全景', href: '/#architecture', external: false },
      { label: '编译期与机械护栏', href: '/#guardrails', external: false },
      { label: '4 步本地启动', href: '/#quickstart', external: false },
    ],
  },
  {
    title: '文档与参考',
    links: [
      { label: '文档首页', href: '/docs', external: false },
      { label: 'GitHub README', href: `${githubUrl}#readme`, external: true },
      { label: 'AGENTS.md 架构规范', href: `${githubUrl}/blob/main/AGENTS.md`, external: true },
      { label: '安全不变量', href: `${githubUrl}/blob/main/docs/security.md`, external: true },
      { label: '版本基线', href: `${githubUrl}/blob/main/docs/versions.md`, external: true },
    ],
  },
  {
    title: '项目与开源',
    links: [
      { label: 'GitHub 仓库', href: githubUrl, external: true },
      { label: '提交 Issue', href: `${githubUrl}/issues`, external: true },
      { label: 'Pull Requests', href: `${githubUrl}/pulls`, external: true },
      { label: 'MIT License', href: `${githubUrl}/blob/main/LICENSE`, external: true },
    ],
  },
] as const;

/** 开源承诺的可见凭据 */
const OPEN_SOURCE_PLEDGES = ['无付费墙', '无商业功能限制', '完整源码可审计', '自由 Fork 与分发'] as const;

/** 社区回馈入口：直达仓库对应协作通道 */
const GIVE_BACK_ITEMS = [
  {
    icon: Star,
    title: '点亮 Star 支持',
    description: '帮项目触达更多需要工程化底座的开发者',
    href: githubUrl,
  },
  {
    icon: MessageSquare,
    title: '提交 Issue 与反馈',
    description: '分享使用中的坑点、文档盲区或真实业务需求',
    href: `${githubUrl}/issues`,
  },
  {
    icon: GitPullRequest,
    title: '参与 Pull Request',
    description: '补全文档、修复问题、贡献新业务切片或 Agent Skills',
    href: `${githubUrl}/pulls`,
  },
  {
    icon: Share2,
    title: '分享实践案例',
    description: '交流生产落地经验，一起打磨更稳健的全栈基线',
    href: `${githubUrl}/blob/main/README.md`,
  },
] as const;

export function ClosingCta() {
  const { copiedKey, copy } = useCopyFeedback();
  const isCopied = copiedKey === 'ci-cmd';

  return (
    <div className="relative">
      {/* 单一精简收口区：整合 MIT 永久开源免费 + CTA + 社区共建回馈 */}
      <section id="open-source" className="relative scroll-mt-20 overflow-hidden">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-44"
          style={{
            background:
              'radial-gradient(55% 80% at 50% 100%, rgba(var(--vl-accent-rgb), 0.08), transparent 100%)',
          }}
        />

        <div className="relative z-1 mx-auto max-w-7xl px-4 py-14 sm:px-6 lg:px-8 lg:py-16">
          <SectionReveal>
            {/* 顶部精简一行式整合：左 永久免费与维护宣言 / 右 文档与源码按钮 */}
            <div className="flex flex-col gap-5 lg:flex-row lg:items-end lg:justify-between">
              <div className="max-w-2xl">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--vl-accent-border)] bg-[var(--vl-accent-soft)] px-2.5 py-1 font-mono text-[11px] font-medium text-fd-foreground">
                    <Scale className="size-3 text-[var(--vl-accent)]" />
                    <span>MIT 协议 · 永久开源免费</span>
                  </span>
                  <span className="font-mono text-[11px] text-fd-muted-foreground">
                    {OPEN_SOURCE_PLEDGES.join(' · ')}
                  </span>
                </div>

                <h2 className="mt-3.5 text-2xl font-semibold tracking-tight text-fd-foreground sm:text-3xl">
                  长期免费，也长期有人维护
                </h2>
                <p className="mt-2.5 text-sm leading-relaxed text-fd-muted-foreground">
                  Verluma 永久保持 MIT 开源与免费，没有付费档位，也没有藏起来的企业版。如果它帮到了你的项目，欢迎顺手回馈开源社区。
                </p>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2.5">
                <Link
                  to="/docs/$"
                  params={{ _splat: '' }}
                  className="group inline-flex items-center gap-2 rounded-xl bg-fd-foreground px-5 py-2.5 text-sm font-medium text-fd-background shadow-sm transition-all hover:opacity-92 active:scale-[0.98]"
                >
                  <BookOpen className="size-4" />
                  <span>开始阅读文档</span>
                  <ArrowRight className="size-4 transition-transform duration-200 group-hover:translate-x-0.5" />
                </Link>

                <a
                  href={githubUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-2 rounded-xl border border-fd-border bg-fd-card px-5 py-2.5 text-sm font-medium text-fd-foreground transition-colors hover:bg-fd-accent active:scale-[0.98]"
                >
                  <GitHubMark className="size-4" />
                  <span>浏览 GitHub 源码</span>
                </a>
              </div>
            </div>
          </SectionReveal>

          {/* 4 项社区回馈入口 */}
          <div className="mt-8 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {GIVE_BACK_ITEMS.map((item, index) => {
              const Icon = item.icon;

              return (
                <SectionReveal key={item.title} delay={0.04 * index}>
                  <a
                    href={item.href}
                    target="_blank"
                    rel="noreferrer"
                    className="group flex h-full flex-col gap-2.5 rounded-2xl border border-fd-border/80 bg-fd-card/55 p-4 transition-colors hover:border-[var(--vl-accent-border)] hover:bg-fd-card"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex size-8 items-center justify-center rounded-lg border border-[var(--vl-accent-border)] bg-[var(--vl-accent-soft)] text-[var(--vl-accent)]">
                        <Icon className="size-4" />
                      </span>
                      <ArrowUpRight className="size-3.5 shrink-0 text-fd-muted-foreground/70 transition-all group-hover:-translate-y-0.5 group-hover:text-[var(--vl-accent)]" />
                    </div>
                    <h3 className="text-[13.5px] font-semibold tracking-tight text-fd-foreground">
                      {item.title}
                    </h3>
                    <p className="text-xs leading-relaxed text-fd-muted-foreground">
                      {item.description}
                    </p>
                  </a>
                </SectionReveal>
              );
            })}
          </div>

          <SectionReveal delay={0.14}>
            <div className="mt-6 flex flex-wrap items-center justify-between gap-3 text-xs text-fd-muted-foreground">
              <p className="font-mono text-[11px]">
                不需要写代码也能帮上忙：认真提一个可复现的 Issue，或分享给正在搭底座的朋友。
              </p>
              <div className="inline-flex items-center gap-2">
                <span>提交前全量门禁：</span>
                <button
                  type="button"
                  onClick={() => void copy('pnpm check:ci', 'ci-cmd')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-fd-border/80 bg-fd-card/85 px-2.5 py-1 font-mono text-[11px] text-fd-foreground transition-colors hover:border-[var(--vl-accent-border)] hover:text-[var(--vl-accent)] cursor-pointer"
                >
                  <span>pnpm check:ci</span>
                  {isCopied ? (
                    <Check className="size-3 text-[var(--vl-accent)]" />
                  ) : (
                    <Copy className="size-3 text-fd-muted-foreground" />
                  )}
                </button>
              </div>
            </div>
          </SectionReveal>
        </div>
      </section>

      {/* 精密多列官网 Footer */}
      <footer className="border-t border-fd-border/65 bg-fd-background/60">
        <div className="mx-auto max-w-7xl px-4 py-12 sm:px-6 lg:px-8 lg:py-14">
          <div className="grid grid-cols-1 gap-10 lg:grid-cols-12">
            {/* 左侧品牌栏 */}
            <div className="space-y-4 lg:col-span-5">
              <div className="flex items-center gap-2.5">
                <img src={appLogoUrl} alt={appName} width={28} height={28} className="object-contain" />
                <span className="text-base font-semibold tracking-tight text-fd-foreground">
                  {appName}
                </span>
                <span className="rounded-md border border-fd-border bg-fd-card px-1.5 py-0.5 font-mono text-[10px] text-fd-muted-foreground">
                  MIT
                </span>
              </div>
              <p className="max-w-sm text-xs leading-relaxed text-fd-muted-foreground sm:text-[13px]">
                为 AI 辅助开发而设计的 TypeScript 全栈底座。同一仓库融合 Fastify 5 + Effect 4 +
                AWS Cedar + PostgreSQL 18 与 React 19 高定管理台。
              </p>
              <p className="font-mono text-[11px] text-fd-muted-foreground/80">
                Node.js &gt;= 26 · TypeScript 7 · pnpm 12.26.0
              </p>
            </div>

            {/* 右侧 3 列导航 */}
            <div className="grid grid-cols-2 gap-8 sm:grid-cols-3 lg:col-span-7">
              {FOOTER_COLUMNS.map((col) => (
                <div key={col.title}>
                  <h3 className="font-mono text-[11px] font-semibold uppercase tracking-wider text-fd-foreground/90">
                    {col.title}
                  </h3>
                  <ul className="mt-3.5 space-y-2.5 text-xs text-fd-muted-foreground">
                    {col.links.map((item) => (
                      <li key={item.label}>
                        {item.external ? (
                          <a
                            href={item.href}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 transition-colors hover:text-fd-foreground"
                          >
                            <span>{item.label}</span>
                            <ArrowUpRight className="size-3 opacity-55" />
                          </a>
                        ) : item.href === '/docs' ? (
                          <Link
                            to="/docs/$"
                            params={{ _splat: '' }}
                            className="transition-colors hover:text-fd-foreground"
                          >
                            {item.label}
                          </Link>
                        ) : (
                          <a
                            href={item.href}
                            className="transition-colors hover:text-fd-foreground"
                          >
                            {item.label}
                          </a>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </div>

          <div className="mt-10 flex flex-col items-start justify-between gap-2 border-t border-fd-border/60 pt-6 text-[11.5px] text-fd-muted-foreground sm:flex-row sm:items-center">
            {/* 静态年份：避免 SSR 与客户端渲染时刻差异导致水合不一致 */}
            <p>© 2026 {appName}. 基于 MIT License 永久开源免费发布。</p>
            <p className="font-mono text-[11px]">
              Contract-First · Harness-Engineered · Production-Ready
            </p>
          </div>
        </div>
      </footer>
    </div>
  );
}
