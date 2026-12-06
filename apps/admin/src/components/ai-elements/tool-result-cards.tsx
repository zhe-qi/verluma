import { Button } from '@/components/ui/button'
import { ChartContainer } from '@/components/ui/chart'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatDateTime } from '@/lib/format-date'
import { m } from '@/paraglide/messages.js'
import { ArrowUpRight } from 'lucide-react'
import { Line, LineChart } from 'recharts'

export type AiToolTarget = {
  readonly pathname: string
  readonly search?: { readonly keyword?: string; readonly status?: string }
}

const fields = {
  name: m.ai_tool_field_name,
  axis: m.ai_tool_field_name,
  current: m.ai_tool_field_value,
  username: m.ai_tool_field_username,
  departmentName: m.ai_tool_field_department,
  roleCodes: m.ai_tool_field_role,
  displayName: m.ai_tool_field_name,
  code: m.ai_tool_field_code,
  label: m.ai_tool_field_label,
  count: m.ai_tool_field_count,
  key: m.ai_tool_field_key,
  status: m.ai_tool_field_status,
  value: m.ai_tool_field_value,
  dataScope: m.ai_tool_field_scope,
  description: m.ai_tool_field_description,
  action: m.ai_tool_field_action,
  resourceType: m.ai_tool_field_resource,
  createdAt: m.ai_tool_field_created,
  eventType: m.ai_tool_field_event,
  eventId: m.ai_tool_field_event,
  provider: m.ai_tool_field_service,
} as const

type Field = keyof typeof fields

const tools = {
  queryUsers: [
    m.ai_query_users,
    '/system/users',
    ['name', 'username', 'departmentName', 'roleCodes', 'status'],
  ],
  getUserDetail: [m.ai_tool_get_user, '/system/users', ['name', 'username', 'roleCodes', 'status']],
  queryDepartmentLevel: [
    m.ai_tool_department_level,
    '/system/departments',
    ['name', 'code', 'status'],
  ],
  queryDepartments: [m.ai_query_departments, '/system/departments', ['name', 'code', 'status']],
  queryRoles: [m.ai_query_roles, '/system/roles', ['name', 'code', 'dataScope', 'status']],
  queryDictTypes: [m.ai_query_dicts, '/system/dicts', ['name', 'code', 'status']],
  queryDictItems: [m.ai_tool_dict_items, '/system/dicts', ['label', 'value', 'status']],
  queryParams: [m.ai_query_params, '/system/params', ['key', 'value', 'description']],
  queryAuditLogs: [
    m.ai_query_audit,
    '/system/audit-logs',
    ['action', 'resourceType', 'eventType', 'createdAt'],
  ],
  queryDashboardStats: [m.ai_query_dashboard, '/', ['label', 'value', 'axis', 'current']],
  queryOrgMetrics: [m.ai_tool_org_metrics, undefined, ['label', 'code', 'count']],
  queryOpsStatus: [
    m.ai_query_ops,
    '/system/ops-monitor',
    ['name', 'label', 'status', 'eventId', 'provider'],
  ],
} as const satisfies Record<string, readonly [() => string, string | undefined, readonly Field[]]>

const metricCountUnits = {
  去重用户数: m.ai_metric_unit_unique_users,
  '按部门去重用户数（Top 50）': m.ai_metric_unit_department_users,
  每角色去重用户数: m.ai_metric_unit_role_users,
  '操作审计事件数（Top 50）': m.ai_metric_unit_audit_events,
} as const

type Row = Record<string, unknown>

function record(value: unknown): Row | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined
}

function records(value: unknown): Row[] {
  if (!Array.isArray(value)) {
    return []
  }
  return value.flatMap((item) => {
    const row = record(item)
    return row ? [row] : []
  })
}

function descriptor(name: string) {
  return Object.hasOwn(tools, name) ? tools[name as keyof typeof tools] : undefined
}

const actionLabels: Record<string, () => string> = {
  navigateToPage: m.ai_tool_navigate,
  setUserStatus: m.ai_write_user,
  createNoticeDraft: m.ai_write_notice,
  upsertDictItem: m.ai_write_dict,
  updateSystemParam: m.ai_write_param,
  createExportJob: m.ai_write_export,
}

function getDepartmentLevel(args: unknown) {
  const level = record(args)?.level
  return level === 'root' || level === 'children' ? level : undefined
}

export function getToolLabel(name: string, args?: unknown) {
  if (name === 'queryDepartmentLevel') {
    const level = getDepartmentLevel(args)
    if (level === 'root') {
      return m.ai_tool_department_root()
    }
    if (level === 'children') {
      return m.ai_tool_department_children()
    }
  }
  return (
    (Object.hasOwn(actionLabels, name) ? actionLabels[name]?.() : descriptor(name)?.[0]()) ??
    m.ai_tool()
  )
}

function formatCell(field: Field, value: unknown) {
  if (typeof value === 'number') {
    return new Intl.NumberFormat().format(value)
  }
  if (typeof value === 'string') {
    if (field === 'createdAt') {
      return formatDateTime(value)
    }
    return field === 'status' && value === 'active'
      ? m.status_active()
      : field === 'status' && value === 'disabled'
        ? m.status_disabled()
        : value
  }
  if (Array.isArray(value)) {
    return value.join('、')
  }
  if (typeof value === 'boolean' || (typeof value === 'object' && value !== null)) {
    return JSON.stringify(value)
  }
  return '—'
}

export function ToolResultCards({
  toolName,
  result,
  args,
  onOpen,
}: {
  readonly toolName: string
  readonly result: unknown
  readonly args: unknown
  readonly onOpen?: (target: AiToolTarget) => void
}) {
  const config = descriptor(toolName)
  const data = record(result)
  if (!config || !data) {
    return null
  }
  if (toolName === 'queryUsers' && data.status === 'department_required') {
    return <p className="text-muted-foreground px-2 text-xs">{m.ai_tool_department_required()}</p>
  }
  const input = record(record(args)?.input ?? args)
  const [, defaultPath, columns] = config
  const pathname =
    toolName === 'queryOpsStatus' && input?.kind === 'webhooks'
      ? '/system/webhooks'
      : toolName === 'queryDashboardStats' && input?.scope === 'ops'
        ? '/system/ops-monitor'
        : defaultPath
  const pagination = record(data.pagination)
  const metrics = toolName === 'queryOrgMetrics'
  const countUnit = metrics && typeof data.countUnit === 'string' ? data.countUnit : undefined
  const total = metrics && typeof data.total === 'number' ? data.total : undefined
  const unitLabel =
    countUnit && Object.hasOwn(metricCountUnits, countUnit)
      ? metricCountUnits[countUnit as keyof typeof metricCountUnits]()
      : countUnit
  const trend = records(record(data.trend)?.points)
  const dataRows = data.items ?? data.probes ?? data.namespaces ?? data.kpis ?? data.healthRadar
  const rows = metrics
    ? records(data.items).map<Row>((row) => ({ ...row, label: row.label ?? row.key }))
    : dataRows === undefined
      ? [data]
      : records(dataRows)
  const visibleColumns = columns.filter((field) => rows.some((row) => row[field] != null))

  return (
    <div className="min-w-0 space-y-2 rounded-lg border p-2">
      {(unitLabel || total !== undefined) && (
        <dl className="flex flex-wrap gap-x-4 gap-y-1 px-2 text-xs">
          {unitLabel && (
            <div>
              <dt className="text-muted-foreground">{m.ai_metric_count_unit()}</dt>
              <dd>{unitLabel}</dd>
            </div>
          )}
          {total !== undefined && (
            <div>
              <dt className="text-muted-foreground">{m.ai_metric_total()}</dt>
              <dd className="font-medium tabular-nums">{new Intl.NumberFormat().format(total)}</dd>
            </div>
          )}
        </dl>
      )}
      {trend.length > 0 && (
        <ChartContainer
          aria-label={m.ai_query_dashboard()}
          config={{
            operations: { label: m.ai_tool_field_operations(), color: 'var(--chart-1)' },
            logins: { label: m.ai_tool_field_logins(), color: 'var(--chart-2)' },
          }}
          className="h-24 w-full"
        >
          <LineChart data={trend}>
            <Line
              dataKey="operations"
              stroke="var(--color-operations)"
              dot={false}
              isAnimationActive={false}
            />
            <Line
              dataKey="logins"
              stroke="var(--color-logins)"
              dot={false}
              isAnimationActive={false}
            />
          </LineChart>
        </ChartContainer>
      )}
      {visibleColumns.length > 0 ? (
        <Table>
          <TableHeader>
            <TableRow>
              {visibleColumns.map((field) => (
                <TableHead key={field}>{fields[field]()}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row, index) => (
              <TableRow
                key={
                  typeof row.id === 'string'
                    ? row.id
                    : metrics && typeof row.key === 'string'
                      ? row.key
                      : index
                }
              >
                {visibleColumns.map((field) => (
                  <TableCell
                    key={field}
                    className="max-w-44 text-xs wrap-anywhere whitespace-normal tabular-nums"
                  >
                    {formatCell(field, row[field])}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : (
        rows.length === 0 && (
          <p className="text-muted-foreground px-2 text-xs">{m.ai_tool_empty()}</p>
        )
      )}
      <div className="flex flex-wrap items-center justify-between gap-1">
        {typeof pagination?.total === 'number' && (
          <span className="text-muted-foreground text-xs tabular-nums">
            {m.ai_tool_count({ count: pagination.total })}
          </span>
        )}
        {onOpen && pathname && (
          <Button
            variant="ghost"
            size="sm"
            className="ms-auto"
            onClick={() =>
              onOpen({
                pathname,
                search: {
                  keyword: typeof input?.keyword === 'string' ? input.keyword : undefined,
                  status: typeof input?.status === 'string' ? input.status : undefined,
                },
              })
            }
          >
            {m.ai_tool_open()} <ArrowUpRight />
          </Button>
        )}
      </div>
    </div>
  )
}
