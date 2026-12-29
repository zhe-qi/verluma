import { StatusBadge, type StatusTone } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import {
  Building2,
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  Network,
  Plus,
  Trash2,
  Users,
} from 'lucide-react'
import { useState } from 'react'

import {
  InspectEnterpriseInputSchema,
  type EnterpriseInspection,
  type EnterpriseMapping,
} from '@verluma/contract'

import { LocalPicker } from './local-picker'
import type { ReviewTarget } from './member-editor'

type Department = EnterpriseInspection['departments'][number]
type Capability = EnterpriseInspection['capabilities'][number]
type Rule = EnterpriseMapping['rules'][number]

const capabilities: Record<Capability['key'], string> = {
  departments: m.enterprise_identity_org(),
  members: m.enterprise_identity_people(),
  primary: m.enterprise_identity_primary(),
  leaders: m.enterprise_identity_leader(),
  roles: m.enterprise_identity_external_roles(),
  events: m.enterprise_identity_events(),
}
const visibility: Record<Capability['state'], [StatusTone, string]> = {
  available: ['success', m.enterprise_identity_available()],
  unverified: ['neutral', m.enterprise_identity_unverified()],
  limited: ['warning', m.enterprise_identity_limited()],
}
const kinds: Record<Rule['kind'], string> = {
  member: m.enterprise_identity_member(),
  leader: m.enterprise_identity_leader(),
  role: m.enterprise_identity_role(),
}

function departmentPath(departments: ReadonlyMap<string, Department>, id: string) {
  const path: string[] = []
  const seen = new Set<string>()
  let node = departments.get(id)
  while (node && !seen.has(node.externalId)) {
    seen.add(node.externalId)
    path.push(node.name || node.externalId)
    node = node.parentId ? departments.get(node.parentId) : undefined
  }
  return path.reverse().join(' / ') || id
}

function InspectionStatus({ data }: { data: EnterpriseInspection }) {
  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium">{m.enterprise_identity_visibility()}</h3>
        <span className="text-muted-foreground text-xs tabular-nums">
          {m.enterprise_identity_counts({
            departments: data.departments.length,
            members: data.members.length,
          })}
        </span>
      </div>
      {!data.complete && (
        <p className="text-destructive text-sm wrap-anywhere" role="alert">
          {data.reason || m.enterprise_identity_partial()}
        </p>
      )}
      <dl className="bg-muted/35 grid min-w-0 gap-3 rounded-lg border p-3 @xl/content:grid-cols-2 @4xl/content:grid-cols-3">
        {data.capabilities.map(({ key, state, detail }) => {
          const [tone, label] = visibility[state]
          return (
            <div key={key} className="min-w-0 space-y-1">
              <dt className="flex items-center gap-2 text-sm">
                {capabilities[key]}
                <StatusBadge tone={tone}>{label}</StatusBadge>
              </dt>
              <dd className="text-muted-foreground text-xs leading-5 wrap-anywhere">{detail}</dd>
            </div>
          )
        })}
      </dl>
    </div>
  )
}

// 可见范围可能从子部门开始。保留缺少上级的节点，不推断任职或主部门。
function departmentRows(
  items: readonly Department[],
  collapsed: ReadonlySet<string>,
  search: string,
) {
  const parents = new Map<string, Department[]>()
  const ids = new Set(items.map((item) => item.externalId))
  for (const item of items) {
    if (item.parentId && ids.has(item.parentId)) {
      const children = parents.get(item.parentId) ?? []
      children.push(item)
      parents.set(item.parentId, children)
    }
  }
  const roots = items.filter((item) => !item.parentId || !ids.has(item.parentId))
  const rows: { item: Department; depth: number; group: boolean }[] = []
  const seen = new Set<string>()
  const stack = roots.reverse().map((item) => ({ item, depth: 0 }))
  while (stack.length) {
    const { item, depth } = stack.pop()!
    if (seen.has(item.externalId)) {
      continue
    }
    seen.add(item.externalId)
    const children = parents.get(item.externalId)
    if (
      !search ||
      [item.name, item.externalId].some((value) => value?.toLowerCase().includes(search))
    ) {
      rows.push({ item, depth: search ? 0 : depth, group: !!children && !search })
    }
    if (children && (search || !collapsed.has(item.externalId))) {
      for (const child of children.toReversed()) {
        stack.push({ item: child, depth: depth + 1 })
      }
    }
  }
  return rows
}

function DepartmentTree({
  items,
  mapped,
  value,
  onSelect,
}: {
  items: Department[]
  mapped: Set<string>
  value: string
  onSelect: (id: string) => void
}) {
  const [search, setSearch] = useState('')
  const [treeLimit, setTreeLimit] = useState(60)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const rows = departmentRows(items, collapsed, search.trim().toLowerCase())
  return (
    <section className="min-w-0 space-y-2">
      <h3 className="flex items-center gap-2 font-medium">
        <Network className="size-4" />
        {m.enterprise_identity_org()}
      </h3>
      <Input
        type="search"
        placeholder={m.enterprise_identity_find_department()}
        aria-label={m.enterprise_identity_find_department()}
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      <ul className="max-h-60 min-w-0 space-y-1 overflow-auto overscroll-contain @3xl/content:max-h-[32rem]">
        {rows.slice(0, treeLimit).map(({ item: { externalId, name }, depth, group }) => {
          const active = value === externalId
          const expanded = !collapsed.has(externalId)
          return (
            <li
              key={externalId}
              className={cn(
                'flex min-w-0 items-center rounded-md',
                active && 'bg-accent text-accent-foreground',
              )}
              style={{ paddingInlineStart: Math.min(depth, 6) * 12 }}
            >
              {group ? (
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-expanded={expanded}
                  aria-label={m.enterprise_identity_toggle({ name: name || externalId })}
                  onClick={() => {
                    const next = new Set(collapsed)
                    if (expanded) {
                      next.add(externalId)
                    } else {
                      next.delete(externalId)
                    }
                    setCollapsed(next)
                  }}
                >
                  {expanded ? <ChevronDown /> : <ChevronRight />}
                </Button>
              ) : (
                <Building2 className="text-muted-foreground mx-2 size-4 shrink-0" />
              )}
              <button
                type="button"
                aria-pressed={active}
                className="hover:bg-accent focus-visible:ring-ring flex min-h-10 min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-1 text-start text-sm focus-visible:ring-2"
                onClick={() => onSelect(externalId)}
              >
                <span className="min-w-0 flex-1 wrap-anywhere tabular-nums">
                  {name || externalId}
                  {name && (
                    <span className="text-muted-foreground block text-xs">{externalId}</span>
                  )}
                </span>
                {mapped.has(externalId) && (
                  <Check
                    className="text-primary size-4 shrink-0"
                    aria-label={m.enterprise_identity_mapped()}
                  />
                )}
              </button>
            </li>
          )
        })}
        {rows.length > treeLimit && (
          <li>
            <Button
              type="button"
              variant="outline"
              className="w-full"
              onClick={() => setTreeLimit(treeLimit + 60)}
            >
              {m.enterprise_identity_more_departments()}
            </Button>
          </li>
        )}
        {!rows.length && (
          <li className="text-muted-foreground p-2 text-sm">
            {m.enterprise_identity_no_departments()}
          </li>
        )}
      </ul>
    </section>
  )
}

function RuleEditor({
  rule,
  disabled,
  onChange,
  onRemove,
}: {
  rule: Rule
  disabled: boolean
  onChange: (rule: Rule) => void
  onRemove: () => void
}) {
  return (
    <div className="grid min-w-0 gap-2 rounded-lg border p-3">
      <div className="flex min-w-0 items-center gap-2">
        <Combobox
          aria-label={m.enterprise_identity_rule_kind()}
          className="min-w-0 flex-1"
          value={rule.kind}
          options={Object.entries(kinds).map(([value, label]) => ({ value, label }))}
          disabled={disabled}
          onValueChange={(kind) => {
            if (kind === 'member' || kind === 'leader' || kind === 'role') {
              onChange({
                ...rule,
                kind,
                externalRoleId: kind === 'role' ? (rule.externalRoleId ?? '') : undefined,
              })
            }
          }}
        />
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={m.enterprise_identity_delete_rule()}
          onClick={onRemove}
          disabled={disabled}
        >
          <Trash2 />
        </Button>
      </div>
      {rule.kind === 'role' && (
        <Input
          aria-label={m.enterprise_identity_external_role()}
          placeholder={m.enterprise_identity_external_role()}
          value={rule.externalRoleId ?? ''}
          onChange={(event) => onChange({ ...rule, externalRoleId: event.target.value })}
          disabled={disabled}
        />
      )}
      <LocalPicker
        kind="role"
        value={rule.roleId}
        onChange={(roleId) => onChange({ ...rule, roleId })}
        disabled={disabled}
      />
      <p className="text-muted-foreground text-xs wrap-anywhere tabular-nums">
        {m.enterprise_identity_rule_source({ id: rule.id })}
      </p>
    </div>
  )
}

function Members({
  mapping,
  data,
  departments,
  disabled,
  externalId,
  onReview,
}: {
  mapping: EnterpriseMapping
  data: EnterpriseInspection
  departments: ReadonlyMap<string, Department>
  disabled: boolean
  externalId: string
  onReview: (target: ReviewTarget) => void
}) {
  const [search, setSearch] = useState('')
  const [limit, setLimit] = useState(20)
  const members = data.members.filter(
    (item) =>
      item.departmentIds.includes(externalId) &&
      item.subjectId.toLowerCase().includes(search.toLowerCase().trim()),
  )
  const changed = new Set(
    [...mapping.links, ...mapping.primaryOverrides].map((item) => item.subjectId),
  )
  return (
    <section className="min-w-0 space-y-2 border-t pt-3">
      <h3 className="flex items-center gap-2 font-medium">
        <Users className="size-4" />
        {m.enterprise_identity_people()}
      </h3>
      <Input
        type="search"
        aria-label={m.enterprise_identity_find_member()}
        placeholder={m.enterprise_identity_find_member()}
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      <ul className="max-h-72 divide-y overflow-auto overscroll-contain">
        {members.slice(0, limit).map((member) => (
          <li key={member.subjectId} className="flex flex-wrap items-center gap-2 py-2 text-sm">
            <div className="min-w-0 flex-1 basis-44 space-y-1 wrap-anywhere tabular-nums">
              <div className="flex flex-wrap gap-1">
                <strong className="font-medium">{member.subjectId}</strong>
                {member.leaderDepartmentIds.includes(externalId) && (
                  <StatusBadge tone="info">{m.enterprise_identity_leader()}</StatusBadge>
                )}
                {changed.has(member.subjectId) && (
                  <StatusBadge>{m.enterprise_identity_member_set()}</StatusBadge>
                )}
              </div>
              <p className="text-muted-foreground text-xs">
                {m.enterprise_identity_memberships()} ·{' '}
                {member.departmentIds.map((id) => departments.get(id)?.name || id).join(' · ')}
              </p>
              {member.boundUserId && (
                <p className="text-muted-foreground text-xs">
                  {m.enterprise_identity_bound_account({ id: member.boundUserId })}
                </p>
              )}
              {member.roleIds.length > 0 && (
                <p className="text-muted-foreground text-xs">
                  {m.enterprise_identity_external_roles()} · {member.roleIds.join(' / ')}
                </p>
              )}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled}
              onClick={() => onReview(member)}
            >
              {m.enterprise_identity_member_edit()}
            </Button>
          </li>
        ))}
        {!members.length && (
          <li className="text-muted-foreground py-2 text-sm">
            {m.enterprise_identity_no_members()}
          </li>
        )}
      </ul>
      {members.length > limit && (
        <Button type="button" variant="outline" onClick={() => setLimit(limit + 20)}>
          {m.enterprise_identity_show_more()}
        </Button>
      )}
    </section>
  )
}

export function Organization({
  id,
  mapping,
  data,
  inspecting,
  disabled,
  onInspect,
  inspectedRoles,
  onChange,
  onReview,
}: {
  id: string
  mapping: EnterpriseMapping
  data?: EnterpriseInspection
  inspecting: boolean
  disabled: boolean
  inspectedRoles?: string[]
  onInspect: (input: { id: string; roots: string[]; roleIds: string[] }) => void
  onChange: (value: EnterpriseMapping) => void
  onReview: (target: ReviewTarget) => void
}) {
  const [draftLimit, setDraftLimit] = useState(20)
  const [extraRoles, setExtraRoles] = useState(inspectedRoles?.join(',') ?? '')
  const [selected, setSelected] = useState('')
  const mapped = new Map(mapping.departments.map((item) => [item.externalId, item.departmentId]))
  const departments = new Map(data?.departments.map((item) => [item.externalId, item]))
  for (const { externalId } of mapping.departments) {
    if (!departments.has(externalId)) {
      departments.set(externalId, { externalId, parentId: null })
    }
  }
  const externalId = departments.has(selected) ? selected : (departments.keys().next().value ?? '')
  const rules = mapping.rules.filter((item) => item.externalId === externalId)
  const linked = mapped.get(externalId)
  const accounts = new Map(mapping.links.map((item) => [item.subjectId, item.userId]))
  const overrides = new Map(
    mapping.primaryOverrides.map((item) => [item.subjectId, item.externalId]),
  )
  const requests = new Set(mapping.reactivate)
  const exclusions = new Set(mapping.excluded)
  const releases = new Set(mapping.releaseHold)
  const subjectIds = [
    ...new Set([...accounts.keys(), ...overrides.keys(), ...requests, ...exclusions, ...releases]),
  ]
  const roleIds = [
    ...new Set(
      [...mapping.rules.flatMap((rule) => rule.externalRoleId ?? []), ...extraRoles.split(/[,，]/)]
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ]
  const check = InspectEnterpriseInputSchema.safeParse({
    id,
    roots: mapping.roots.map((item) => item.trim()).filter(Boolean),
    roleIds,
  })
  return (
    <div className="grid min-w-0 gap-4">
      <div className="grid min-w-0 items-end gap-3 @3xl/content:grid-cols-[1fr_1fr_auto]">
        <label className="grid min-w-0 gap-1.5 text-sm font-medium">
          {m.enterprise_identity_root_ids()}
          <Input
            disabled={disabled}
            value={mapping.roots.join(',')}
            onChange={(event) =>
              onChange({
                ...mapping,
                roots: event.target.value.split(/[,，]/),
                departments: mapping.departments.filter((item) => item.departmentId),
              })
            }
          />
        </label>
        <label className="grid min-w-0 gap-1.5 text-sm font-medium">
          {m.enterprise_identity_probe_roles()}
          <Input
            disabled={disabled}
            placeholder={m.enterprise_identity_optional_ids()}
            value={extraRoles}
            onChange={(event) => setExtraRoles(event.target.value)}
          />
        </label>
        <Button
          type="button"
          variant="outline"
          disabled={disabled || !check.success}
          onClick={() => {
            if (check.success) {
              onInspect(check.data)
            }
          }}
        >
          {inspecting ? <Loader2 className="motion-safe:animate-spin" /> : <Network />}
          {m.enterprise_identity_inspect()}
        </Button>
      </div>
      <p className="text-muted-foreground text-xs leading-relaxed">
        {m.enterprise_identity_inspect_hint()}
      </p>
      {data && inspectedRoles && roleIds.some((role) => !inspectedRoles.includes(role)) && (
        <p className="text-sm font-medium" role="status">
          {m.enterprise_identity_probe_stale()}
        </p>
      )}
      {data && <InspectionStatus data={data} />}
      {departments.size > 0 && (
        <div className="grid min-w-0 gap-4 rounded-xl border p-3 @3xl/content:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <DepartmentTree
            items={[...departments.values()]}
            value={externalId}
            mapped={
              new Set(
                mapping.departments
                  .filter((item) => item.departmentId)
                  .map((item) => item.externalId),
              )
            }
            onSelect={setSelected}
          />
          <div className="grid min-w-0 content-start gap-3 border-t pt-3 @3xl/content:border-s @3xl/content:border-t-0 @3xl/content:ps-4 @3xl/content:pt-0">
            <div className="space-y-1 text-sm">
              <h3 className="font-semibold wrap-anywhere tabular-nums">
                {departmentPath(departments, externalId)}
              </h3>
              {data && !data.departments.some((item) => item.externalId === externalId) && (
                <p className="text-destructive">{m.enterprise_identity_missing_department()}</p>
              )}
            </div>
            <span className="text-sm font-medium">{m.enterprise_identity_local_department()}</span>
            <LocalPicker
              key={'department-' + externalId}
              kind="department"
              disabled={disabled}
              clearable={
                !rules.length &&
                !mapping.primaryOverrides.some((item) => item.externalId === externalId)
              }
              value={linked ?? ''}
              onChange={(departmentId) => {
                const next = mapping.departments.filter(
                  (item) => item.externalId !== externalId && item.departmentId,
                )
                if (departmentId) {
                  next.push({ externalId, departmentId })
                }
                onChange({ ...mapping, departments: next })
              }}
            />
            {linked && (
              <section className="grid min-w-0 gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-medium">{m.enterprise_identity_grants()}</h3>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={disabled}
                    onClick={() =>
                      onChange({
                        ...mapping,
                        rules: [
                          ...mapping.rules,
                          { id: crypto.randomUUID(), externalId, kind: 'member', roleId: '' },
                        ],
                      })
                    }
                  >
                    <Plus />
                    {m.enterprise_identity_add_rule()}
                  </Button>
                </div>
                {rules.map((rule) => (
                  <RuleEditor
                    key={rule.id}
                    rule={rule}
                    disabled={disabled}
                    onChange={(next) =>
                      onChange({
                        ...mapping,
                        rules: mapping.rules.map((item) => (item.id === rule.id ? next : item)),
                      })
                    }
                    onRemove={() =>
                      onChange({
                        ...mapping,
                        rules: mapping.rules.filter((item) => item.id !== rule.id),
                      })
                    }
                  />
                ))}
                <p className="text-muted-foreground text-xs leading-relaxed">
                  {m.enterprise_identity_rule_hint()}
                </p>
              </section>
            )}
            {data && (
              <Members
                key={'members-' + externalId}
                mapping={mapping}
                data={data}
                departments={departments}
                disabled={disabled}
                externalId={externalId}
                onReview={onReview}
              />
            )}
          </div>
        </div>
      )}
      <label className="flex items-start gap-2 text-sm">
        <Switch
          className="mt-0.5"
          checked={mapping.allowCreate}
          disabled={disabled}
          onCheckedChange={(allowCreate) => onChange({ ...mapping, allowCreate })}
        />
        <span>{m.enterprise_identity_create_managed()}</span>
      </label>
      {!!subjectIds.length && (
        <details className="min-w-0">
          <summary className="cursor-pointer text-sm font-medium">
            {m.enterprise_identity_changes({ count: subjectIds.length })}
          </summary>
          <ul className="max-h-60 divide-y overflow-auto py-1">
            {subjectIds.slice(0, draftLimit).map((subjectId) => (
              <li key={subjectId} className="flex items-center gap-2 py-2 text-xs tabular-nums">
                <div className="min-w-0 flex-1 space-y-1 wrap-anywhere">
                  <strong>{subjectId}</strong>
                  {accounts.has(subjectId) && (
                    <p>
                      {m.enterprise_identity_user()} · {accounts.get(subjectId)}
                    </p>
                  )}
                  {overrides.has(subjectId) && (
                    <p>
                      {m.enterprise_identity_primary()} ·{' '}
                      {departmentPath(departments, overrides.get(subjectId)!)}
                    </p>
                  )}
                  {exclusions.has(subjectId) && <p>{m.enterprise_identity_excluded()}</p>}
                  {releases.has(subjectId) && <p>{m.enterprise_identity_release()}</p>}
                  {requests.has(subjectId) && <p>{m.enterprise_identity_reactivate()}</p>}
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={disabled}
                  onClick={() => onReview({ subjectId })}
                >
                  {m.enterprise_identity_member_edit()}
                </Button>
              </li>
            ))}
            {subjectIds.length > draftLimit && (
              <li>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setDraftLimit(draftLimit + 20)}
                >
                  {m.enterprise_identity_show_more()}
                </Button>
              </li>
            )}
          </ul>
        </details>
      )}
    </div>
  )
}
