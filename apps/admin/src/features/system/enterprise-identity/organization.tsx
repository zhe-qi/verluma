import { StatusBadge, type StatusTone } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { m } from '@/paraglide/messages.js'
import { Loader2, Network, Plus, Trash2, Users } from 'lucide-react'
import { useImperativeHandle, useRef, useState, type Ref } from 'react'

import {
  InspectEnterpriseInputSchema,
  type EnterpriseInspection,
  type EnterpriseMapping,
} from '@verluma/contract'

import { indexDepartments, indexMembers, type Department } from './department-tree'
import { DepartmentTree } from './department-tree-view'
import { LocalPicker } from './local-picker'
import { mappingIssues, type MappingForm } from './mapping-form'
import type { ReviewTarget } from './member-editor'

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
      {data.capabilities.length > 0 && (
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
      )}
    </div>
  )
}

function RuleEditor({
  form,
  index,
  prefix,
  errors,
  submitted,
  number,
  rule,
  disabled,
  onChange,
  onRemove,
}: {
  rule: Rule
  form: MappingForm
  index: number
  prefix: string
  errors: ReadonlyMap<string, string>
  submitted: boolean
  number: number
  disabled: boolean
  onChange: (rule: Rule) => void
  onRemove: () => void
}) {
  const externalId = prefix + '-external-' + index
  const roleId = prefix + '-role-' + index
  return (
    <div className="grid min-w-0 gap-2 rounded-lg border p-3">
      <h4 className="text-sm font-medium">
        {m.enterprise_identity_rule_number({ index: number })}
      </h4>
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
        <form.Field name={`mapping.rules[${index}].externalRoleId`}>
          {(field) => {
            const error =
              (submitted || field.state.meta.isBlurred) && errors.get('external-' + index)
            return (
              <div className="space-y-1">
                <Input
                  id={externalId}
                  aria-invalid={!!error}
                  aria-describedby={error ? externalId + '-error' : undefined}
                  aria-label={m.enterprise_identity_external_role()}
                  placeholder={m.enterprise_identity_external_role()}
                  value={field.state.value ?? ''}
                  onBlur={field.handleBlur}
                  onChange={(event) => field.handleChange(event.target.value)}
                  disabled={disabled}
                />
                {error && (
                  <p id={externalId + '-error'} className="text-destructive text-sm">
                    {error}
                  </p>
                )}
              </div>
            )
          }}
        </form.Field>
      )}
      <form.Field name={`mapping.rules[${index}].roleId`}>
        {(field) => (
          <LocalPicker
            id={roleId}
            kind="role"
            error={
              submitted || field.state.meta.isBlurred ? errors.get('role-' + index) : undefined
            }
            onBlur={field.handleBlur}
            value={field.state.value}
            onChange={field.handleChange}
            disabled={disabled}
          />
        )}
      </form.Field>
      <p className="text-muted-foreground text-xs wrap-anywhere tabular-nums">
        {m.enterprise_identity_rule_source({ id: rule.id })}
      </p>
    </div>
  )
}

function Members({
  mapping,
  items,
  departments,
  disabled,
  externalId,
  onReview,
}: {
  mapping: EnterpriseMapping
  items: EnterpriseInspection['members']
  departments: ReadonlyMap<string, Department>
  disabled: boolean
  externalId: string
  onReview: (target: ReviewTarget) => void
}) {
  const [search, setSearch] = useState('')
  const [limit, setLimit] = useState(20)
  const keyword = search.toLowerCase().trim()
  const members = keyword
    ? items.filter((item) => item.subjectId.toLowerCase().includes(keyword))
    : items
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
  selected,
  setSelected,
  members,
  onMapping,
  focusInvalid,
  form,
  submitted,
  prefix,
  initial,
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
  selected: string
  setSelected: (id: string) => void
  focusInvalid: Ref<() => void>
  members: boolean
  onMapping: () => void
  form: MappingForm
  submitted: boolean
  prefix: string
  initial: boolean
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
  const detail = useRef<HTMLDivElement>(null)
  function selectDepartment(key: string) {
    setSelected(key)
    requestAnimationFrame(() => {
      const panel = detail.current
      if (
        panel &&
        panel.previousElementSibling &&
        panel.getBoundingClientRect().top >
          panel.previousElementSibling.getBoundingClientRect().top + 10
      ) {
        panel.scrollIntoView({ block: 'start' })
      }
    })
  }
  const mapped = new Map(mapping.departments.map((item) => [item.externalId, item.departmentId]))
  const { departments, missing, rows } = indexDepartments(data?.departments, mapping.departments)
  const byDepartment = indexMembers(data?.members)
  const externalId = departments.has(selected) ? selected : (departments.keys().next().value ?? '')
  const rules = mapping.rules.flatMap((rule, index) =>
    rule.externalId === externalId ? [{ rule, index }] : [],
  )
  const name = (key: string) => departments.get(key)?.name || key
  const issues = mappingIssues(mapping, name, departments.size > 0)
  const errors = new Map<string, string>()
  for (const issue of issues) {
    if (!issue.department || issue.department === externalId) {
      errors.set(issue.target, issue.message)
    }
  }
  // 未选中部门的控件尚未挂载，先切换部门，再聚焦对应输入项。
  useImperativeHandle(focusInvalid, () => () => {
    const first = issues.at(0)
    if (!first) {
      return
    }
    if (first.department) {
      setSelected(first.department)
    }
    requestAnimationFrame(() => {
      const control = document.getElementById(prefix + '-' + first.target)
      control?.focus({ preventScroll: true })
      control?.scrollIntoView({ block: 'center' })
    })
  })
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
    roots: mapping.roots,
    roleIds,
  })
  const probeErrors = check.error?.issues
  const roleError = probeErrors?.some((issue) => issue.path[0] === 'roleIds')
  const tooManyRoots = probeErrors?.some(
    (issue) => issue.path[0] === 'roots' && issue.path.length === 1 && issue.code === 'too_big',
  )
  return (
    <div className="grid min-w-0 gap-4">
      {!members && (
        <>
          {' '}
          <section className="grid min-w-0 gap-2">
            <h3 className="font-medium">{m.enterprise_identity_scope_title()}</h3>
            {initial && (
              <p className="text-muted-foreground text-sm">
                {!data
                  ? m.enterprise_identity_first_read()
                  : mapping.departments.some((item) => item.departmentId)
                    ? m.enterprise_identity_first_preview()
                    : m.enterprise_identity_first_map()}
              </p>
            )}
            {!initial && !data && (
              <p className="text-muted-foreground text-sm">{m.enterprise_identity_read_hint()}</p>
            )}
            <div className="grid min-w-0 items-start gap-3 @3xl/content:grid-cols-[1fr_1fr_auto]">
              <form.Field name="mapping.roots" mode="array">
                {(field) => {
                  const error = tooManyRoots
                    ? m.enterprise_identity_probe_error()
                    : submitted || field.state.meta.isBlurred
                      ? errors.get('roots')
                      : undefined
                  return (
                    <div className="grid min-w-0 gap-1.5">
                      <label className="grid min-w-0 gap-1.5 text-sm font-medium">
                        {m.enterprise_identity_root_ids()}
                        <Input
                          disabled={disabled}
                          id={prefix + '-roots'}
                          aria-invalid={!!error}
                          aria-describedby={error ? prefix + '-roots-error' : undefined}
                          onBlur={field.handleBlur}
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
                      {error && (
                        <p id={prefix + '-roots-error'} className="text-destructive text-sm">
                          {error}
                        </p>
                      )}
                    </div>
                  )
                }}
              </form.Field>
              <div className="grid min-w-0 gap-1.5">
                <label className="grid min-w-0 gap-1.5 text-sm font-medium">
                  {m.enterprise_identity_probe_roles()}
                  <Input
                    disabled={disabled}
                    placeholder={m.enterprise_identity_optional_ids()}
                    aria-invalid={!!roleError}
                    aria-describedby={roleError ? prefix + '-probe-error' : undefined}
                    value={extraRoles}
                    onChange={(event) => setExtraRoles(event.target.value)}
                  />
                </label>
                {roleError && (
                  <p className="text-destructive text-sm" id={prefix + '-probe-error'}>
                    {m.enterprise_identity_probe_error()}
                  </p>
                )}
              </div>
              <Button
                className="@3xl/content:mt-[1.625rem]"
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
          </section>
          {data && inspectedRoles && roleIds.some((role) => !inspectedRoles.includes(role)) && (
            <p className="text-sm font-medium" role="status">
              {m.enterprise_identity_probe_stale()}
            </p>
          )}
          {data && <InspectionStatus data={data} />}
        </>
      )}
      {members && !data && (
        <div className="bg-muted/40 grid justify-items-start gap-3 rounded-lg p-4">
          <p className="text-muted-foreground text-sm">{m.enterprise_identity_read_first()}</p>
          <Button type="button" variant="outline" onClick={onMapping}>
            {m.enterprise_identity_go_mapping()}
          </Button>
        </div>
      )}
      {departments.size > 0 && (!members || data) && (
        <div className="grid min-w-0 gap-4 not-first:border-t not-first:pt-4 @3xl/content:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          <DepartmentTree
            items={rows}
            value={externalId}
            mapped={mapped}
            onSelect={selectDepartment}
          />
          <div
            ref={detail}
            className="grid min-w-0 scroll-mt-4 content-start gap-3 border-t pt-3 @3xl/content:border-s @3xl/content:border-t-0 @3xl/content:ps-4 @3xl/content:pt-0"
          >
            <div className="space-y-1 text-sm">
              <h3 className="font-semibold wrap-anywhere tabular-nums">
                {departments.get(externalId)?.name
                  ? departmentPath(departments, externalId)
                  : m.enterprise_identity_department_number({ id: externalId })}
              </h3>
              {data && missing.has(externalId) && (
                <p className="text-destructive">{m.enterprise_identity_missing_department()}</p>
              )}
            </div>
            {!members && (
              <>
                <form.Field name="mapping.departments" mode="array">
                  {(field) => (
                    <div className="grid min-w-0 gap-1.5">
                      <span className="text-sm font-medium">
                        {m.enterprise_identity_local_department()}
                      </span>
                      <LocalPicker
                        key={'department-' + externalId}
                        id={prefix + '-department'}
                        error={submitted || linked ? errors.get('department') : undefined}
                        kind="department"
                        disabled={disabled}
                        clearable={
                          !rules.length &&
                          !mapping.primaryOverrides.some((item) => item.externalId === externalId)
                        }
                        value={linked ?? ''}
                        onChange={(departmentId) => {
                          const next = field.state.value.filter(
                            (item) => item.externalId !== externalId && item.departmentId,
                          )
                          if (departmentId) {
                            next.push({ externalId, departmentId })
                          }
                          field.handleChange(next)
                        }}
                      />
                    </div>
                  )}
                </form.Field>
                {!linked && (
                  <p className="text-muted-foreground text-xs">
                    {m.enterprise_identity_choose_hint()}
                  </p>
                )}
                {linked && (
                  <form.Field name="mapping.rules" mode="array">
                    {(field) => (
                      <section className="grid min-w-0 gap-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h3 className="text-sm font-medium">{m.enterprise_identity_grants()}</h3>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={disabled}
                            onClick={() =>
                              field.pushValue({
                                id: crypto.randomUUID(),
                                externalId,
                                kind: 'member',
                                roleId: '',
                              })
                            }
                          >
                            <Plus />
                            {m.enterprise_identity_add_rule()}
                          </Button>
                        </div>
                        {rules.map(({ rule, index }, offset) => (
                          <RuleEditor
                            key={rule.id}
                            form={form}
                            index={index}
                            number={offset + 1}
                            prefix={prefix}
                            errors={errors}
                            submitted={submitted}
                            rule={rule}
                            disabled={disabled}
                            onChange={(next) => field.replaceValue(index, next)}
                            onRemove={() => field.removeValue(index)}
                          />
                        ))}
                        <p className="text-muted-foreground text-xs leading-relaxed">
                          {m.enterprise_identity_rule_hint()}
                        </p>
                      </section>
                    )}
                  </form.Field>
                )}
              </>
            )}
            {members && data && (
              <Members
                key={'members-' + externalId}
                externalId={externalId}
                mapping={mapping}
                items={byDepartment.get(externalId) ?? []}
                departments={departments}
                disabled={disabled}
                onReview={onReview}
              />
            )}
          </div>
        </div>
      )}
      {members && (
        <>
          {' '}
          <section className="grid min-w-0 gap-2 border-t pt-3">
            <h3 className="font-medium">{m.enterprise_identity_manage_title()}</h3>
            <label className="flex items-start gap-2 text-sm">
              <Switch
                className="mt-0.5"
                checked={mapping.allowCreate}
                disabled={disabled}
                onCheckedChange={(allowCreate) => onChange({ ...mapping, allowCreate })}
              />
              <span>{m.enterprise_identity_create_managed()}</span>
            </label>
          </section>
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
        </>
      )}
    </div>
  )
}
