import { useOpsStats } from '@/app/modules/ops.gen'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { orpc } from '@/lib/orpc'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { defineCatalog, validateSpec } from '@json-render/core'
import { defineRegistry, JSONUIProvider, Renderer, type Components } from '@json-render/react'
import { schema } from '@json-render/react/schema'
import { useQuery } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, Ellipsis, MoveHorizontal, Trash2 } from 'lucide-react'
import { Children, createContext, lazy, Suspense, use, useState, type ReactNode } from 'react'

import {
  compareIsoDateTimes,
  workbenchEntries,
  workbenchBoard,
  workbenchProps,
  WorkbenchProjectionSchema,
  type DashboardRange,
  type WorkbenchCapabilities,
  type WorkbenchCard,
  type WorkbenchEdit,
  type WorkbenchProjection,
} from '@verluma/contract'

import { ActivityFeedCard, KpiCard, ModuleRankCard } from './dashboard-panels'
import { DashboardRangePicker, RANGE_OPTIONS } from './dashboard-range-picker'
import { CardSkeleton, cardClass, gridClass } from './dashboard-skeleton'
import { cardSources, dashboardCapabilities } from './workbench-data'

const TrendCard = lazy(async () => ({ default: (await import('./dashboard-charts')).TrendCard }))
const DistributionCard = lazy(async () => ({
  default: (await import('./dashboard-charts')).ClientDistributionCard,
}))
const RadarCard = lazy(async () => ({
  default: (await import('./dashboard-charts')).HealthRadarCard,
}))

const scopes = {
  personal: m.dashboard_workbench_personal,
  audit: m.dashboard_workbench_scope,
  ops: m.dashboard_workbench_ops,
}

const widths = [
  ['quarter', m.dashboard_workbench_width_quarter],
  ['third', m.dashboard_workbench_width_third],
  ['half', m.dashboard_workbench_width_half],
  ['wide', m.dashboard_workbench_width_wide],
  ['full', m.dashboard_workbench_width_full],
] as const

type Edit = (edit: WorkbenchEdit) => void
type GridContext = {
  entries: ReturnType<typeof workbenchEntries>
  caps: WorkbenchCapabilities
  range: DashboardRange
  edit?: Edit
}
const Layout = createContext<GridContext | null>(null)

function CardMenu({
  index,
  edit,
  entries,
}: Pick<GridContext, 'entries'> & { index: number; edit: Edit }) {
  const { id, card } = entries[index]
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            size="icon-sm"
            variant="outline"
            aria-label={m.dashboard_workbench_actions({ index: index + 1 })}
          />
        }
      >
        <Ellipsis />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40">
        {card.type !== 'Hidden' && (
          <>
            <DropdownMenuItem
              disabled={index === 0}
              onClick={() => edit({ op: 'move', id, index: index - 1 })}
            >
              <ArrowUp />
              {m.dashboard_workbench_move_up()}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={index === entries.length - 1}
              onClick={() => edit({ op: 'move', id, index: index + 1 })}
            >
              <ArrowDown />
              {m.dashboard_workbench_move_down()}
            </DropdownMenuItem>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <MoveHorizontal />
                {m.dashboard_workbench_width()}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                {widths.map(([width, label]) => (
                  <DropdownMenuItem
                    key={width}
                    disabled={width === card.props.width}
                    onClick={() => edit({ op: 'resize', id, width })}
                  >
                    {label()}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuItem
          variant="destructive"
          onClick={() => edit({ op: card.type === 'Hidden' ? 'removeHidden' : 'remove', id })}
        >
          <Trash2 />
          {m.dashboard_workbench_remove()}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function Board({ children }: { children: ReactNode }) {
  const { entries, edit } = use(Layout)!
  if (!entries.length) {
    return (
      <p className="text-muted-foreground py-12 text-center text-sm">
        {m.dashboard_workbench_empty()}
      </p>
    )
  }
  return (
    <div className={gridClass}>
      {Children.map(children, (child, index) => {
        const { card } = entries[index]
        return (
          <section
            className={cn(cardClass(card), 'flex flex-col gap-1 [&>[data-slot=card]]:flex-1')}
          >
            <div className="text-muted-foreground flex min-h-4 flex-wrap items-center justify-between gap-1 px-1 text-[0.6875rem]">
              {card.type !== 'Hidden' && (
                <span>
                  {scopes[card.props.scope]()}
                  {card.props.range !== 'shared' && (
                    <> · {RANGE_OPTIONS.find(({ value }) => value === card.props.range)?.label()}</>
                  )}
                </span>
              )}
              {edit && (card.type !== 'Hidden' || entries[index].id.startsWith('hidden-')) && (
                <CardMenu entries={entries} index={index} edit={edit} />
              )}
            </div>
            {child}
          </section>
        )
      })}
    </div>
  )
}

function HiddenCard() {
  return (
    <Card className="text-muted-foreground border-dashed px-4 text-center text-sm shadow-none">
      {m.dashboard_workbench_hidden()}
    </Card>
  )
}

function DataCard({ card }: { card: WorkbenchCard }) {
  const { range: shared, caps } = use(Layout)!
  const range = card.props.range === 'shared' ? shared : card.props.range
  const sources = cardSources(card, caps)
  if (!sources.personal && !sources.audit && !sources.ops) {
    return <HiddenCard />
  }
  return (
    <Suspense fallback={<CardSkeleton type={card.type} />}>
      <SnapshotCard key={range} card={card} range={range} sources={sources} />
    </Suspense>
  )
}

function SnapshotCard({
  card,
  range,
  sources,
}: {
  card: WorkbenchCard
  range: DashboardRange
  sources: ReturnType<typeof cardSources>
}) {
  const personal = useQuery({
    ...orpc.dashboard.overview.queryOptions({ input: { range } }),
    enabled: sources.personal,
  })
  const audit = useQuery({
    ...orpc.dashboard.auditStats.queryOptions({ input: { range } }),
    enabled: sources.audit,
  })
  const ops = useOpsStats(range, sources.ops)
  const queries = { personal, audit, ops }
  const required = (['personal', 'audit', 'ops'] as const).filter((key) => sources[key])
  const failed = required.filter((key) => {
    const query = queries[key]
    return query.isError || (query.data && query.data.range !== range)
  })
  if (failed.length) {
    return (
      <Card className="items-center justify-center gap-3 px-3 text-center text-xs shadow-none">
        {m.dashboard_section_load_failed({
          sections: failed.map((key) => scopes[key]()).join(' / '),
        })}
        <Button
          variant="outline"
          size="sm"
          onClick={() => failed.forEach((key) => void queries[key].refetch())}
        >
          {m.dashboard_retry()}
        </Button>
      </Card>
    )
  }
  if (required.some((key) => !queries[key].data)) {
    return <CardSkeleton type={card.type} />
  }
  const data = card.props.scope === 'audit' ? audit.data : personal.data
  switch (card.type) {
    case 'Metric': {
      const kpi = sources.ops
        ? ops.data?.asyncHealthKpi
        : data?.kpis.find(({ key }) => key === card.props.key)
      return kpi ? <KpiCard kpi={kpi} /> : <HiddenCard />
    }
    case 'Trend':
      return <TrendCard trend={data!.trend} scoped={sources.audit} />
    case 'Distribution':
      return <DistributionCard distribution={data!.clientDistribution} />
    case 'Modules':
      return <ModuleRankCard activity={data!.moduleActivity} />
    case 'Radar': {
      const login = sources.audit ? audit.data?.loginSecurity : undefined
      const dimensions = login
        ? [
            {
              key: 'login_security',
              axis: m.dashboard_login_security(),
              current: login.current,
              baseline: login.previous,
            },
            ...ops.data!.healthRadar,
          ]
        : ops.data!.healthRadar
      return <RadarCard dimensions={dimensions} />
    }
    case 'Activities': {
      const scoped = sources.audit ? audit.data!.recentActivities : []
      const byId = new Map(
        [...scoped, ...personal.data!.recentActivities].map((item) => [item.id, item]),
      )
      const activities = [...byId.values()]
        .sort((a, b) => compareIsoDateTimes(b.createdAt, a.createdAt) || a.id.localeCompare(b.id))
        .slice(0, 10)
      return <ActivityFeedCard activities={activities} />
    }
  }
}

const components = {
  Board: { props: workbenchProps.Board, slots: ['default'], description: '工作台' },
  Metric: { props: workbenchProps.Metric, description: '指标' },
  Trend: { props: workbenchProps.Trend, description: '活跃趋势' },
  Distribution: { props: workbenchProps.Distribution, description: '客户端分布' },
  Modules: { props: workbenchProps.Modules, description: '模块排行' },
  Activities: { props: workbenchProps.Activities, description: '最近活动' },
  Hidden: { props: workbenchProps.Hidden, description: '不可用卡片' },
}
const catalog = defineCatalog(schema, { components, actions: {} })
const opsCatalog = defineCatalog(schema, {
  components: { ...components, Radar: { props: workbenchProps.Radar, description: '健康雷达' } },
  actions: {},
})
const views: Components<typeof catalog> = {
  Board: ({ children }) => <Board>{children}</Board>,
  Metric: ({ props }) => <DataCard card={{ type: 'Metric', props }} />,
  Trend: ({ props }) => <DataCard card={{ type: 'Trend', props }} />,
  Distribution: ({ props }) => <DataCard card={{ type: 'Distribution', props }} />,
  Modules: ({ props }) => <DataCard card={{ type: 'Modules', props }} />,
  Activities: ({ props }) => <DataCard card={{ type: 'Activities', props }} />,
  Hidden: () => <HiddenCard />,
}
const registry = defineRegistry(catalog, { components: views }).registry
const opsRegistry = defineRegistry(opsCatalog, {
  components: {
    ...views,
    Radar: ({ props }) => <DataCard card={{ type: 'Radar', props }} />,
  },
}).registry

export function WorkbenchRenderer({
  definition,
  actions,
  edit,
}: {
  definition: WorkbenchProjection
  actions?: ReactNode
  edit?: Edit
}) {
  const user = useAuthStore((state) => state.auth.user)
  const caps = dashboardCapabilities(user)
  const [shared, setShared] = useState<DashboardRange>()
  const parsed = WorkbenchProjectionSchema.safeParse(definition)
  if (!parsed.success) {
    return <p role="alert">{m.dashboard_load_failed()}</p>
  }
  const entries = workbenchEntries(parsed.data).map((entry) => {
    const { card } = entry
    if (card.type === 'Hidden' || card.props.scope === 'personal' || caps[card.props.scope]) {
      return entry
    }
    // 权限已收紧而新版投影尚未返回时，连旧卡片的周期和范围标签也不展示。
    return { id: entry.id, card: { type: 'Hidden', props: {} } as const }
  })
  // 持久化叶卡禁止子节点，React 目录要求显式传入空数组。
  const spec = {
    root: parsed.data.root,
    elements: {
      board: workbenchBoard(parsed.data),
      ...Object.fromEntries(entries.map(({ id, card }) => [id, { ...card, children: [] }])),
    },
  }
  if (!validateSpec(spec).valid || !(caps.ops ? opsCatalog : catalog).validate(spec).success) {
    return <p role="alert">{m.dashboard_load_failed()}</p>
  }
  const range = shared ?? workbenchBoard(parsed.data).props.range
  const canChangeRange = entries.some(
    ({ card }) => card.type !== 'Hidden' && card.props.range === 'shared',
  )
  const activeRegistry = caps.ops ? opsRegistry : registry
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {actions}
        {canChangeRange && <DashboardRangePicker range={range} onChange={setShared} />}
      </div>
      <Layout value={{ entries, range, caps, edit }}>
        <JSONUIProvider registry={activeRegistry}>
          <Renderer spec={spec} registry={activeRegistry} />
        </JSONUIProvider>
      </Layout>
    </>
  )
}
