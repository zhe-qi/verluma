import { Main } from '@/components/layout/main'
import { Skeleton } from '@/components/ui/skeleton'
import { m } from '@/paraglide/messages.js'
import type { ReactNode } from 'react'

interface LayoutProps {
  draft?: boolean
  actions: ReactNode
  toolbar: ReactNode
  canvas: ReactNode
  inspector: ReactNode
  status: ReactNode
}

export function ApprovalFlowLayout({
  draft = false,
  actions,
  toolbar,
  canvas,
  inspector,
  status,
}: LayoutProps) {
  return (
    <Main fixed fluid className="@container/approval min-h-0 min-w-0 overflow-y-auto">
      <div className="border-border bg-card flex min-w-0 shrink-0 flex-col overflow-hidden rounded-xl border @[61rem]/approval:min-h-0 @[61rem]/approval:flex-1">
        <header className="shrink-0 px-4 py-3">
          {draft ? (
            actions
          ) : (
            <div className="list-toolbar" data-slot="list-toolbar">
              <div className="list-toolbar-filters">
                <div className="flex h-9 min-w-0 items-center gap-3">
                  <h1 className="shrink-0 text-base font-semibold">{m.approval_flow_title()}</h1>
                  <p className="text-muted-foreground min-w-0 truncate text-sm">
                    {m.approval_flow_description()}
                  </p>
                </div>
              </div>
              <div className="list-toolbar-actions">{actions}</div>
            </div>
          )}
        </header>
        <div className="border-border grid min-w-0 border-t @[61rem]/approval:min-h-0 @[61rem]/approval:flex-1 @[61rem]/approval:grid-cols-[minmax(0,1fr)_18rem]">
          <section aria-label={m.approval_flow_canvas()} className="flex min-h-0 min-w-0 flex-col">
            <div className="flex min-h-13 shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
              {toolbar}
            </div>
            <div className="grid h-[clamp(18rem,47dvh,30rem)] min-h-0 @[61rem]/approval:h-auto @[61rem]/approval:flex-1">
              {canvas}
            </div>
            <div className="text-muted-foreground flex min-h-10 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t px-3 py-2 text-xs">
              {status}
            </div>
          </section>
          <aside
            aria-label={m.approval_flow_editor_panel()}
            className="flex min-h-0 min-w-0 flex-col border-t @[61rem]/approval:border-s @[61rem]/approval:border-t-0"
          >
            {inspector}
          </aside>
        </div>
      </div>
    </Main>
  )
}

export function ApprovalFlowRouteFallback({ example = false }: { example?: boolean }) {
  return (
    <div role="status" aria-label={m.route_loading()} className="flex min-h-0 flex-1 flex-col">
      <ApprovalFlowLayout
        draft={!example}
        actions={
          example ? (
            <Skeleton className="h-9 w-18 @max-lg/list-toolbar:w-full" />
          ) : (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Skeleton className="h-8 w-72 max-w-full" />
                <Skeleton className="h-8 w-72 max-w-full" />
              </div>
              <Skeleton className="h-4 w-48 max-w-full" />
            </div>
          )
        }
        toolbar={<Skeleton className="h-8 w-45" />}
        canvas={<Skeleton className="bg-muted/40 rounded-none" />}
        inspector={
          <div className="space-y-4 p-4">
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-4 w-20" />
            <Skeleton className="h-8 w-full" />
          </div>
        }
        status={<Skeleton className="h-3 w-28" />}
      />
    </div>
  )
}
