import { Main } from '@/components/layout/main'
import { type ReactNode } from 'react'

interface DashboardShellProps {
  readonly actions?: ReactNode
  readonly children: ReactNode
}

/**
 * 透明看板骨架：只负责统一页头与内容留白，指标卡与图表由调用方自由编排。
 */
export function DashboardShell({ actions, children }: DashboardShellProps) {
  return (
    <>
      <Main fluid className="flex flex-1 flex-col gap-4">
        {actions && <div className="flex flex-wrap items-center justify-end gap-2">{actions}</div>}

        <div className="flex flex-col gap-4">{children}</div>
      </Main>
    </>
  )
}
