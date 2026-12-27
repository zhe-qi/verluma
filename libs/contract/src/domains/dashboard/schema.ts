import { z } from 'zod'

import { IsoDateTimeSchema, NonEmptyStringSchema, UuidSchema } from '#core/primitives'

/** 概览看板支持的统计周期 */
export const DASHBOARD_RANGES = ['7d', '30d', '90d'] as const
export const DashboardRangeSchema = z
  .enum(DASHBOARD_RANGES)
  .meta({ description: '概览看板统计周期（7d / 30d / 90d）' })
export type DashboardRange = z.infer<typeof DashboardRangeSchema>

export const DASHBOARD_KPI_KEYS = [
  'activeUsers',
  'operations',
  'loginSuccessRate',
  'asyncHealthRate',
] as const
export const DashboardKpiKeySchema = z
  .enum(DASHBOARD_KPI_KEYS)
  .meta({ description: '概览看板核心 KPI 指标键' })
export type DashboardKpiKey = z.infer<typeof DashboardKpiKeySchema>

export const DASHBOARD_CLIENT_CHANNEL_KEYS = ['desktop_web', 'mobile', 'open_api', 'other'] as const
export const DashboardClientChannelKeySchema = z
  .enum(DASHBOARD_CLIENT_CHANNEL_KEYS)
  .meta({ description: '登录客户端渠道分类键' })
export type DashboardClientChannelKey = z.infer<typeof DashboardClientChannelKeySchema>

export const DASHBOARD_ACTIVITY_KINDS = ['audit', 'security_login', 'notice'] as const
export const DashboardActivityKindSchema = z
  .enum(DASHBOARD_ACTIVITY_KINDS)
  .meta({ description: '最近系统动态事件类型' })
export type DashboardActivityKind = z.infer<typeof DashboardActivityKindSchema>

export const DashboardOverviewInputSchema = z.object({
  range: DashboardRangeSchema.default('30d').meta({
    description: '统计时间区间（7d / 30d / 90d，默认 30d）',
  }),
})
export type DashboardOverviewInput = z.infer<typeof DashboardOverviewInputSchema>

export const DashboardKpiSchema = z.object({
  key: DashboardKpiKeySchema,
  label: NonEmptyStringSchema.max(64).meta({ description: 'KPI 卡片标题' }),
  value: NonEmptyStringSchema.max(64).meta({ description: '格式化展示值' }),
  numericValue: z.number().meta({ description: '原始数值指标' }),
  delta: z.number().meta({ description: '较上周期环比变化（百分比或百分点）' }),
  deltaUnit: z.enum(['percent', 'points']).meta({ description: '环比单位（percent / points）' }),
  hint: NonEmptyStringSchema.max(128).meta({ description: '卡片底部补充说明' }),
  spark: z.array(z.number()).min(2).max(24).meta({ description: '近 12 个时间桶的真实走势序列' }),
})
export type DashboardKpi = z.infer<typeof DashboardKpiSchema>

export const DashboardTrendPointSchema = z.object({
  bucketKey: NonEmptyStringSchema.max(32).meta({ description: '时间桶稳定标识（YYYY-MM-DD）' }),
  label: NonEmptyStringSchema.max(32).meta({ description: '横轴展示标签' }),
  operations: z.int().min(0).meta({ description: '管理操作量（audit_logs 计数）' }),
  logins: z.int().min(0).meta({ description: '登录次数（login_logs 计数）' }),
})
export type DashboardTrendPoint = z.infer<typeof DashboardTrendPointSchema>

export const DashboardTrendSchema = z.object({
  totalOperations: z.int().min(0).meta({ description: '本期累计管理操作量' }),
  totalLogins: z.int().min(0).meta({ description: '本期累计登录次数' }),
  delta: z.number().meta({ description: '管理操作量较上周期环比变化百分比' }),
  granularity: z.enum(['day', 'week']).meta({ description: '时间桶聚合粒度（day / week）' }),
  footnote: NonEmptyStringSchema.max(64).meta({ description: '图表页脚说明' }),
  points: z.array(DashboardTrendPointSchema).meta({ description: '补齐零值后的趋势序列' }),
})
export type DashboardTrend = z.infer<typeof DashboardTrendSchema>

export const DashboardClientChannelSchema = z.object({
  key: DashboardClientChannelKeySchema,
  label: NonEmptyStringSchema.max(32).meta({ description: '渠道中文名' }),
  count: z.int().min(0).meta({ description: '本期命中次数' }),
  share: z.number().min(0).max(100).meta({ description: '占比百分比（0~100）' }),
})
export type DashboardClientChannel = z.infer<typeof DashboardClientChannelSchema>

export const DashboardClientDistributionSchema = z.object({
  total: z.int().min(0).meta({ description: '本期登录总次数' }),
  items: z.array(DashboardClientChannelSchema).meta({ description: '按终端渠道聚合明细' }),
})
export type DashboardClientDistribution = z.infer<typeof DashboardClientDistributionSchema>

export const DashboardModuleActivityItemSchema = z.object({
  resourceType: NonEmptyStringSchema.max(64).meta({ description: '审计日志资源类型键' }),
  label: NonEmptyStringSchema.max(64).meta({ description: '业务模块中文名' }),
  count: z.int().min(0).meta({ description: '本期操作次数' }),
  share: z.number().min(0).max(100).meta({ description: '占总操作量百分比（0~100）' }),
})
export type DashboardModuleActivityItem = z.infer<typeof DashboardModuleActivityItemSchema>

export const DashboardModuleActivitySchema = z.object({
  total: z.int().min(0).meta({ description: '本期全部模块操作总次数' }),
  topShare: z.number().min(0).max(100).meta({ description: 'Top 1 模块占比百分比' }),
  items: z.array(DashboardModuleActivityItemSchema).max(5).meta({ description: '活跃模块 Top 5' }),
})
export type DashboardModuleActivity = z.infer<typeof DashboardModuleActivitySchema>

export const DashboardHealthDimensionSchema = z.object({
  key: NonEmptyStringSchema.max(32).meta({ description: '健康维度稳定键' }),
  axis: NonEmptyStringSchema.max(32).meta({ description: '雷达图轴标签' }),
  current: z.number().min(0).max(100).meta({ description: '本期健康得分（0~100）' }),
  baseline: z.number().min(0).max(100).meta({ description: '上期得分或治理目标（0~100）' }),
})
export type DashboardHealthDimension = z.infer<typeof DashboardHealthDimensionSchema>

export const DashboardActivityItemSchema = z.object({
  id: NonEmptyStringSchema.max(128).meta({ description: '动态条目标识' }),
  kind: DashboardActivityKindSchema,
  title: NonEmptyStringSchema.max(128).meta({ description: '动态标题' }),
  description: z.string().max(256).meta({ description: '动态摘要说明' }),
  actorName: NonEmptyStringSchema.max(100).meta({ description: '关联操作人或来源名' }),
  createdAt: IsoDateTimeSchema.meta({ description: '发生时间（UTC）' }),
  actionPath: z.string().max(128).nullable().meta({ description: '管理台跳转路由路径' }),
})
export type DashboardActivityItem = z.infer<typeof DashboardActivityItemSchema>

const dashboardSnapshotShape = {
  range: DashboardRangeSchema,
  generatedAt: IsoDateTimeSchema.meta({ description: '统计快照生成时间（UTC）' }),
}

const dashboardLogStatsShape = {
  ...dashboardSnapshotShape,
  trend: DashboardTrendSchema,
  clientDistribution: DashboardClientDistributionSchema,
  moduleActivity: DashboardModuleActivitySchema,
}

const dashboardLogActivitySchema = DashboardActivityItemSchema.extend({
  kind: z.enum(['audit', 'security_login']),
})

const personalKpiSchemas = [
  DashboardKpiSchema.extend({ key: z.literal('operations') }),
  DashboardKpiSchema.extend({ key: z.literal('loginSuccessRate') }),
] as const

export const DashboardOverviewOutputSchema = z.object({
  ...dashboardLogStatsShape,
  kpis: z.tuple(personalKpiSchemas),
  recentActivities: z
    .array(DashboardActivityItemSchema)
    .max(10)
    .meta({ description: '本人操作、异常登录与本人可见公告' }),
})
export type DashboardOverviewOutput = z.infer<typeof DashboardOverviewOutputSchema>

export const DashboardAuditStatsOutputSchema = z.object({
  ...dashboardLogStatsShape,
  kpis: z.tuple([
    DashboardKpiSchema.extend({ key: z.literal('activeUsers') }),
    ...personalKpiSchemas,
  ]),
  recentActivities: z
    .array(dashboardLogActivitySchema)
    .max(10)
    .meta({ description: '数据范围内的最近操作与异常登录' }),
  loginSecurity: z.object({
    current: z.number().min(0).max(100).meta({ description: '本期登录安全得分' }),
    previous: z.number().min(0).max(100).meta({ description: '上期登录安全得分' }),
  }),
})
export type DashboardAuditStatsOutput = z.infer<typeof DashboardAuditStatsOutputSchema>

export const DashboardOpsStatsOutputSchema = z.object({
  ...dashboardSnapshotShape,
  asyncHealthKpi: DashboardKpiSchema.extend({ key: z.literal('asyncHealthRate') }),
  healthRadar: z
    .array(DashboardHealthDimensionSchema)
    .length(5)
    .meta({ description: '平台治理健康雷达维度（0~100 分）' }),
})
export type DashboardOpsStatsOutput = z.infer<typeof DashboardOpsStatsOutputSchema>

export const WORKBENCH_PRESET_REVISION = 'v1'
export type WorkbenchCapabilities = { audit: boolean; ops: boolean }

const maxCards = 24
const range = z.enum(['7d', '30d', '90d'])
const width = z.enum(['quarter', 'third', 'half', 'wide', 'full'])
const layout = { range: z.union([z.literal('shared'), range]), width }
const logProps = z.strictObject({ ...layout, scope: z.enum(['personal', 'audit']) })

/** 只允许两层、无事件的静态目录。客户端与服务端共用组件参数校验。 */
export const workbenchProps = {
  Board: z.strictObject({ range }),
  Metric: z
    .strictObject({
      ...layout,
      scope: z.enum(['personal', 'audit', 'ops']),
      key: z.enum(['operations', 'loginSuccessRate', 'activeUsers', 'asyncHealthRate']),
    })
    .refine(({ key, scope }) =>
      key === 'asyncHealthRate'
        ? scope === 'ops'
        : key === 'activeUsers'
          ? scope === 'audit'
          : scope !== 'ops',
    ),
  Trend: logProps,
  Distribution: logProps,
  Modules: logProps,
  Activities: logProps,
  Radar: z.strictObject({ ...layout, scope: z.literal('ops') }),
  Hidden: z.strictObject({}),
}

const id = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)
  .refine((value) => value !== 'board' && !Object.hasOwn(Object.prototype, value))
export const WorkbenchCardIdSchema = id.refine((value) => !value.startsWith('hidden-'))
const hiddenId = z.string().regex(/^hidden-(?:[0-9]|1[0-9]|2[0-3]|[a-f0-9]{24})$/)
const board = z.strictObject({
  type: z.literal('Board'),
  props: workbenchProps.Board,
  children: z.array(id).max(maxCards),
})
const hidden = z.strictObject({ type: z.literal('Hidden'), props: workbenchProps.Hidden })

export const WorkbenchCardSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('Metric'), props: workbenchProps.Metric }),
  z.strictObject({ type: z.literal('Trend'), props: workbenchProps.Trend }),
  z.strictObject({ type: z.literal('Distribution'), props: workbenchProps.Distribution }),
  z.strictObject({ type: z.literal('Modules'), props: workbenchProps.Modules }),
  z.strictObject({ type: z.literal('Activities'), props: workbenchProps.Activities }),
  z.strictObject({ type: z.literal('Radar'), props: workbenchProps.Radar }),
])
export type WorkbenchCard = z.infer<typeof WorkbenchCardSchema>
type Board = z.infer<typeof board>
type Leaf = WorkbenchCard | z.infer<typeof hidden>

function withinLimit(value: unknown) {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength <= 8192
}

function definitionSchema<T extends z.ZodType<Leaf>>(leaf: T) {
  return z
    .strictObject({
      root: z.literal('board'),
      elements: z.record(z.union([z.literal('board'), id]), z.union([board, leaf])),
    })
    .refine(({ elements }) => {
      const root = elements.board
      if (root?.type !== 'Board') {
        return false
      }
      const keys = root.children
      return (
        keys.length === Object.keys(elements).length - 1 &&
        new Set(keys).size === keys.length &&
        keys.every((key) => {
          const node = elements[key]
          return (
            node &&
            node.type !== 'Board' &&
            (node.type === 'Hidden' ? hiddenId : WorkbenchCardIdSchema).validate(key)
          )
        })
      )
    }, '工作台结构无效')
    .refine(withinLimit, '工作台定义不能超过 8 KiB')
}

export const WorkbenchDefinitionSchema = definitionSchema(WorkbenchCardSchema)
export type WorkbenchDefinition = z.infer<typeof WorkbenchDefinitionSchema>
export const WorkbenchProjectionSchema = definitionSchema(z.union([WorkbenchCardSchema, hidden]))
export type WorkbenchProjection = z.infer<typeof WorkbenchProjectionSchema>

export function workbenchBoard(definition: WorkbenchProjection): Board {
  const root = definition.elements.board
  if (root?.type !== 'Board') {
    throw new Error('缺少工作台根节点')
  }
  return root
}

export function workbenchEntries(definition: WorkbenchProjection) {
  return workbenchBoard(definition).children.map((id) => {
    const card = definition.elements[id]
    if (!card || card.type === 'Board') {
      throw new Error('工作台卡片无效')
    }
    return { id, card }
  })
}

function compose(entries: { id: string; card: Leaf }[], period: Board['props']['range']) {
  return {
    root: 'board',
    elements: {
      board: { type: 'Board', props: { range: period }, children: entries.map(({ id }) => id) },
      ...Object.fromEntries(entries.map(({ id, card }) => [id, card])),
    },
  }
}

export function createWorkbenchPreset({ audit, ops }: WorkbenchCapabilities): WorkbenchDefinition {
  const scope = audit ? 'audit' : 'personal'
  const shared = { scope, range: 'shared' } as const
  const metric = {
    ...shared,
    width: audit && ops ? 'quarter' : audit || ops ? 'third' : 'half',
  } as const
  const panel = { ...shared, width: ops ? 'third' : 'half' } as const
  const cards: (WorkbenchCard | null)[] = [
    audit ? { type: 'Metric', props: { ...metric, key: 'activeUsers' } } : null,
    { type: 'Metric', props: { ...metric, key: 'operations' } },
    { type: 'Metric', props: { ...metric, key: 'loginSuccessRate' } },
    ops ? { type: 'Metric', props: { ...metric, scope: 'ops', key: 'asyncHealthRate' } } : null,
    { type: 'Trend', props: { ...shared, width: 'wide' } },
    { type: 'Distribution', props: { ...shared, width: 'third' } },
    ops ? { type: 'Radar', props: { ...panel, scope: 'ops' } } : null,
    { type: 'Modules', props: panel },
    { type: 'Activities', props: panel },
  ]
  return WorkbenchDefinitionSchema.parse(
    compose(
      cards.flatMap((card, index) => (card ? [{ id: `card${index + 1}`, card }] : [])),
      '30d',
    ),
  )
}

function visible(card: Leaf, caps: WorkbenchCapabilities): boolean {
  return card.type !== 'Hidden' && (card.props.scope === 'personal' || caps[card.props.scope])
}

export function workbenchCatalog(caps: WorkbenchCapabilities) {
  const items: { label: string; description: string; card: WorkbenchCard }[] = []
  for (const scope of ['personal', 'audit'] as const) {
    const props = { scope, range: 'shared', width: 'half' } as const
    items.push(
      {
        label: '管理操作',
        description: '查看周期内管理操作总量，了解工作量。',
        card: { type: 'Metric', props: { ...props, key: 'operations' } },
      },
      {
        label: '登录成功率',
        description: '成功登录占全部登录尝试的比例，用于排查登录异常。',
        card: { type: 'Metric', props: { ...props, key: 'loginSuccessRate' } },
      },
      {
        label: '操作趋势',
        description: '对比各时段操作和登录次数，定位高峰。',
        card: { type: 'Trend', props: { ...props, width: 'wide' } },
      },
      {
        label: '登录终端分布',
        description: '按客户端查看登录占比，了解常用终端。',
        card: { type: 'Distribution', props: { ...props, width: 'third' } },
      },
      {
        label: '热门模块 Top 5',
        description: '按操作次数找出最常用的五个模块。',
        card: { type: 'Modules', props },
      },
      {
        label: '最近关键动态',
        description: '查看最近操作、异常登录和本人可见公告。',
        card: { type: 'Activities', props },
      },
    )
  }
  const props = { range: 'shared', width: 'third' } as const
  items.push(
    {
      label: '活跃用户',
      description: '统计周期内成功登录的去重用户数，了解使用情况。',
      card: { type: 'Metric', props: { ...props, scope: 'audit', key: 'activeUsers' } },
    },
    {
      label: '异步任务健康度',
      description: '查看回调、导出和导入任务的成功占比。',
      card: { type: 'Metric', props: { ...props, scope: 'ops', key: 'asyncHealthRate' } },
    },
    {
      label: '系统健康雷达',
      description: '对比各项治理指标，定位系统健康短板。',
      card: { type: 'Radar', props: { ...props, scope: 'ops', width: 'half' } },
    },
  )
  return items.filter(({ card }) => visible(card, caps))
}

type PlaceholderId = (id: string, position: number) => string
const localPlaceholder: PlaceholderId = (_, position) => `hidden-${position}`

/** 服务器提供与版本绑定的占位；本地预览保留服务器给出的标识。 */
export function projectWorkbench(
  definition: WorkbenchDefinition,
  caps: WorkbenchCapabilities,
  placeholder: PlaceholderId = localPlaceholder,
): WorkbenchProjection {
  const entries = workbenchEntries(definition).map((entry, index) =>
    visible(entry.card, caps)
      ? entry
      : { id: placeholder(entry.id, index), card: { type: 'Hidden', props: {} } as const },
  )
  return WorkbenchProjectionSchema.parse(compose(entries, workbenchBoard(definition).props.range))
}

export function workbenchPermissions(
  definition: WorkbenchProjection,
): ('audit:read' | 'ops:read')[] {
  const scopes = new Set(
    workbenchEntries(definition).map(({ card }) =>
      card.type === 'Hidden' ? null : card.props.scope,
    ),
  )
  return [
    ...(scopes.has('audit') ? ['audit:read' as const] : []),
    ...(scopes.has('ops') ? ['ops:read' as const] : []),
  ]
}

const index = z
  .int()
  .min(0)
  .max(maxCards - 1)
const item = { id: WorkbenchCardIdSchema, card: WorkbenchCardSchema }
export const WorkbenchEditSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('add'), ...item, index: index.optional() }),
  z.strictObject({ op: z.literal('remove'), id: WorkbenchCardIdSchema }),
  z.strictObject({ op: z.literal('removeHidden'), id: hiddenId }),
  z.strictObject({ op: z.literal('move'), id: WorkbenchCardIdSchema, index }),
  z.strictObject({ op: z.literal('resize'), id: WorkbenchCardIdSchema, width }),
  z.strictObject({ op: z.literal('replace'), ...item }),
  z.strictObject({ op: z.literal('rebuild'), cards: z.array(z.strictObject(item)).max(maxCards) }),
  z.strictObject({ op: z.literal('range'), range }),
])
export type WorkbenchEdit = z.infer<typeof WorkbenchEditSchema>
export const WorkbenchEditsSchema = z
  .array(WorkbenchEditSchema)
  .min(1)
  .max(maxCards)
  .refine(withinLimit, '工作台修改不能超过 8 KiB')
export type WorkbenchEdits = z.infer<typeof WorkbenchEditsSchema>

/** 始终基于起始版本重算草稿，保留隐藏项及其相对次序。服务端必须传入完整原版。 */
export function applyWorkbenchEdits(
  base: WorkbenchDefinition,
  edits: WorkbenchEdits,
  caps: WorkbenchCapabilities,
  placeholder?: PlaceholderId,
): WorkbenchDefinition
export function applyWorkbenchEdits(
  base: WorkbenchProjection,
  edits: WorkbenchEdits,
  caps: WorkbenchCapabilities,
  placeholder?: PlaceholderId,
): WorkbenchProjection
export function applyWorkbenchEdits(
  base: WorkbenchProjection,
  edits: WorkbenchEdits,
  caps: WorkbenchCapabilities,
  placeholder: PlaceholderId = localPlaceholder,
): WorkbenchProjection {
  let entries = workbenchEntries(base)
  let period = workbenchBoard(base).props.range
  const placeholders = new Map(
    entries.flatMap(({ id, card }, at) =>
      visible(card, caps) ? [] : [[card.type === 'Hidden' ? id : placeholder(id, at), id] as const],
    ),
  )
  for (const edit of WorkbenchEditsSchema.parse(edits)) {
    if (edit.op === 'range') {
      period = edit.range
      continue
    }
    if (edit.op === 'rebuild') {
      if (edit.cards.some(({ card }) => !visible(card, caps))) {
        throw new Error('卡片不可用')
      }
      const next: typeof entries = [...edit.cards]
      entries.forEach((entry, at) => {
        if (!visible(entry.card, caps)) {
          next.splice(at, 0, entry)
        }
      })
      if (new Set(next.map(({ id }) => id)).size !== next.length) {
        throw new Error('卡片标识重复')
      }
      entries = next
      continue
    }
    if (edit.op === 'add') {
      const at = edit.index ?? entries.length
      if (
        at > entries.length ||
        !visible(edit.card, caps) ||
        entries.some(({ id }) => id === edit.id)
      ) {
        throw new Error('无法添加卡片')
      }
      entries.splice(at, 0, { id: edit.id, card: edit.card })
      continue
    }
    const target = edit.op === 'removeHidden' ? placeholders.get(edit.id) : edit.id
    const at = entries.findIndex(({ id }) => id === target)
    const entry = entries[at]
    if (!entry || (edit.op === 'removeHidden') === visible(entry.card, caps)) {
      throw new Error('卡片不可用')
    }
    switch (edit.op) {
      case 'remove':
      case 'removeHidden':
        entries.splice(at, 1)
        break
      case 'resize':
        if (entry.card.type !== 'Hidden') {
          entry.card = {
            ...entry.card,
            props: { ...entry.card.props, width: edit.width },
          } as WorkbenchCard
        }
        break
      case 'move':
        if (edit.index >= entries.length) {
          throw new Error('目标位置不存在')
        }
        entries.splice(at, 1)
        entries.splice(edit.index, 0, entry)
        break
      case 'replace':
        if (!visible(edit.card, caps)) {
          throw new Error('卡片不可用')
        }
        entry.card = edit.card
        break
    }
  }
  return WorkbenchProjectionSchema.parse(compose(entries, period))
}

const workbenchRevision = z.int().nonnegative().max(2147483646)
const presetRevision = z.string().min(1).max(64)
const workbenchTitle = z.string().min(1).max(80)
export const WorkbenchSummarySchema = z.strictObject({
  versionId: UuidSchema,
  sourceVersionId: UuidSchema.nullable(),
  title: workbenchTitle,
  createdAt: IsoDateTimeSchema,
})
export type WorkbenchSummary = z.infer<typeof WorkbenchSummarySchema>
export const WorkbenchViewSchema = WorkbenchSummarySchema.extend({
  versionId: UuidSchema.nullable(),
  createdAt: IsoDateTimeSchema.nullable(),
  definition: WorkbenchProjectionSchema,
  revision: workbenchRevision,
  presetRevision,
  readOnly: z.boolean(),
})
export type WorkbenchView = z.infer<typeof WorkbenchViewSchema>
export const WorkbenchPreviewInputSchema = z.strictObject({ versionId: UuidSchema.nullable() })
export const SelectWorkbenchInputSchema = WorkbenchPreviewInputSchema.extend({
  revision: workbenchRevision,
})
export const WorkbenchHistoryInputSchema = z.strictObject({
  page: z.int().min(1).max(40_000_000).default(1),
  pageSize: z.int().min(1).max(50).default(20),
})
export const WorkbenchHistorySchema = z.strictObject({
  items: z.array(WorkbenchSummarySchema),
  total: z.int().nonnegative(),
})
export const SaveWorkbenchInputSchema = z.strictObject({
  requestId: UuidSchema,
  sourceVersionId: UuidSchema.nullable(),
  presetRevision,
  revision: workbenchRevision,
  edits: WorkbenchEditsSchema,
  mode: z.enum(['select', 'history']),
})
export type SaveWorkbenchInput = z.infer<typeof SaveWorkbenchInputSchema>
export const WorkbenchReceiptSchema = WorkbenchSummarySchema.omit({ createdAt: true }).extend({
  requestId: UuidSchema,
  revision: workbenchRevision,
  selected: z.boolean(),
})
export type WorkbenchReceipt = z.infer<typeof WorkbenchReceiptSchema>
