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
        title: `${appName} — 以 AI Harness 为原生基座的企业级 TypeScript 全栈模板`,
      },
      {
        name: 'description',
        content:
          '通过源码上下文、MCP、Skills 和回归验证支持 AI 辅助开发。业务模块可按权限向助手开放查询、表单和受控操作。',
      },
    ],
  }),
  component: Home,
});

function Home() {
  return (
    <HomeLayout {...baseOptions()}>
      <MotionConfig reducedMotion="user">
        <main className="verluma-home relative flex-1 bg-fd-background text-fd-foreground antialiased selection:bg-[var(--vl-accent-soft)] selection:text-[var(--vl-accent)]">
          <HeroSection />
          <AdminShowcase />
          <ArchitectureMap />
          <BentoGrid />
          <QuickstartTerminal />
          <ClosingCta />
        </main>
      </MotionConfig>
    </HomeLayout>
  );
}
