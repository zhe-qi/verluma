import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { m } from '@/paraglide/messages.js'
import { Plus } from 'lucide-react'
import { useState } from 'react'

import {
  workbenchCatalog,
  workbenchEntries,
  type WorkbenchCapabilities,
  type WorkbenchCard,
  type WorkbenchProjection,
} from '@verluma/contract'

const scopes = {
  personal: m.dashboard_workbench_personal,
  audit: m.dashboard_workbench_scope,
  ops: m.dashboard_workbench_ops,
}
const labels = {
  operations: [m.dashboard_kpi_operations, m.dashboard_kpi_operations_hint],
  loginSuccessRate: [m.dashboard_kpi_sign_in_rate, m.dashboard_kpi_sign_in_rate_hint],
  activeUsers: [m.dashboard_kpi_active_users, m.dashboard_kpi_active_users_hint],
  asyncHealthRate: [m.dashboard_kpi_async_health, m.dashboard_kpi_async_health_hint],
  Trend: [m.dashboard_personal_trend, m.dashboard_workbench_trend_hint],
  Distribution: [m.dashboard_client_distribution, m.dashboard_client_description],
  Activities: [m.dashboard_recent_activity, m.dashboard_recent_activity_description],
  Modules: [m.dashboard_top_modules, m.dashboard_top_modules_description],
  Radar: [m.dashboard_health_radar, m.dashboard_health_radar_description],
} as const

function kind(card: WorkbenchCard) {
  return card.type === 'Metric' ? card.props.key : card.type
}

export function WorkbenchCatalog({
  caps,
  definition,
  disabled,
  add,
}: {
  caps: WorkbenchCapabilities
  definition: WorkbenchProjection
  disabled: boolean
  add: (card: WorkbenchCard) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const entries = workbenchEntries(definition)
  const groups = Map.groupBy(
    workbenchCatalog(caps).flatMap(({ card }) => {
      const scope = card.props.scope
      const [label, hint] = labels[kind(card)]
      const title =
        card.type === 'Trend' && scope === 'audit' ? m.dashboard_scoped_trend() : label()
      const description = hint()
      const included = entries.some(
        ({ card: current }) =>
          current.type !== 'Hidden' &&
          current.props.scope === scope &&
          kind(current) === kind(card),
      )
      return [title, description, scopes[scope]()].some((text) =>
        text.toLowerCase().includes(query.trim().toLowerCase()),
      )
        ? [{ card, title, description, included }]
        : []
    }),
    ({ card }) => card.props.scope,
  )
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        disabled={disabled}
        onClick={() => {
          setQuery('')
          setOpen(true)
        }}
      >
        <Plus />
        {m.dashboard_workbench_add()}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85dvh] grid-rows-[auto_auto_minmax(0,1fr)] sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{m.dashboard_workbench_add()}</DialogTitle>
            <DialogDescription>{m.dashboard_workbench_catalog_hint()}</DialogDescription>
          </DialogHeader>
          <Input
            aria-label={m.dashboard_workbench_search()}
            placeholder={m.dashboard_workbench_search()}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className="space-y-5 overflow-y-auto overscroll-contain pe-2">
            {!groups.size && (
              <p role="status" className="text-muted-foreground py-6 text-center text-sm">
                {m.dashboard_workbench_none()}
              </p>
            )}
            {Array.from(groups, ([scope, items]) => (
              <section key={scope}>
                <h3 className="text-muted-foreground bg-background sticky top-0 py-2 text-xs font-semibold">
                  {scopes[scope]()}
                </h3>
                <div className="divide-y">
                  {items.map(({ card, title, description, included }) => (
                    <div key={kind(card)} className="flex items-center justify-between gap-3 py-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                          {title}
                          {included && (
                            <span className="text-muted-foreground text-xs font-normal">
                              {m.dashboard_workbench_included()}
                            </span>
                          )}
                        </div>
                        <p className="text-muted-foreground text-xs">{description}</p>
                      </div>
                      <Button
                        size="icon-sm"
                        variant="outline"
                        disabled={disabled}
                        aria-label={m.dashboard_workbench_add_card({
                          title: scopes[scope]() + ' · ' + title,
                        })}
                        onClick={() => {
                          add(card)
                          setOpen(false)
                        }}
                      >
                        <Plus />
                      </Button>
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
