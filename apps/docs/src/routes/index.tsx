import { createFileRoute } from '@tanstack/react-router';
import { HomeLayout } from 'fumadocs-ui/layouts/home';
import { MotionConfig } from 'motion/react';
import { AdminShowcase } from '@/components/home/admin-showcase';
import { ArchitectureMap } from '@/components/home/architecture-map';
import { BentoGrid } from '@/components/home/bento-grid';
import { ClosingCta } from '@/components/home/closing-cta';
import { HeroSection } from '@/components/home/hero-section';
import { QuickstartTerminal } from '@/components/home/quickstart-terminal';
import { baseOptions } from '@/lib/layout.shared';
import { appName } from '@/lib/shared';

export const Route = createFileRoute('/')({
  head: () => ({
    meta: [
      {
        title: `${appName} — 为 AI 辅助开发而生的企业级 AI 全栈底座`,
      },
      {
        name: 'description',
        content:
          '深模块边界，强反馈闭环。一份 Zod 契约同源驱动 oRPC、Scalar 文档、MCP 与高定 React 管理台，以 oxlint 分层约束、AWS Cedar 与迁移门禁建立机器反馈闭环。',
      },
    ],
  }),
  component: Home,
});

function SectionSeam() {
  return (
    <div aria-hidden="true" className="px-4 sm:px-6 lg:px-8">
      <div className="vl-section-seam" />
    </div>
  );
}

function Home() {
  return (
    <HomeLayout {...baseOptions()}>
      <MotionConfig reducedMotion="user">
        <main className="verluma-home relative flex-1 bg-fd-background text-fd-foreground antialiased selection:bg-[var(--vl-accent-soft)] selection:text-[var(--vl-accent)]">
          <HeroSection />
          <SectionSeam />
          <AdminShowcase />
          <SectionSeam />
          <ArchitectureMap />
          <SectionSeam />
          <BentoGrid />
          <SectionSeam />
          <QuickstartTerminal />
          <SectionSeam />
          <ClosingCta />
        </main>
      </MotionConfig>
    </HomeLayout>
  );
}
