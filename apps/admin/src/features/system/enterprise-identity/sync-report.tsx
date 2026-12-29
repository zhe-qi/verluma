import { StatusBadge, type StatusTone } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { m } from '@/paraglide/messages.js'
import { useState, type ReactNode } from 'react'

import type { EnterpriseSyncResult } from '@verluma/contract'

import type { ReviewTarget } from './member-editor'

type State = EnterpriseSyncResult['state'] | 'running'
type Report = Omit<EnterpriseSyncResult, 'state'> & { state: State }
type Change = NonNullable<EnterpriseSyncResult['summary']>[number]
type Grant = NonNullable<Change['add']>[number]

const states: Record<State, [StatusTone, string]> = {
  running: ['info', m.enterprise_identity_running()],
  preview: ['info', m.enterprise_identity_previewed()],
  applied: ['success', m.enterprise_identity_batch_done()],
  blocked: ['warning', m.enterprise_identity_blocked()],
  failed: ['danger', m.enterprise_identity_failed()],
  duplicate: ['neutral', m.enterprise_identity_duplicate()],
}

export function RunStatus({ state }: { state: State | null }) {
  const [tone, label] = state ? states[state] : ['neutral' as const, m.enterprise_identity_idle()]
  return <StatusBadge tone={tone}>{label}</StatusBadge>
}

const memberStates = new Map([
  ['active', m.enterprise_identity_active()],
  ['left', m.enterprise_identity_left()],
  ['pending', m.enterprise_identity_pending()],
  ['out_of_scope', m.enterprise_identity_out_of_scope()],
])

function needsReview(row: Change, preview: boolean) {
  return Boolean(
    row.conflict ||
    row.blocked ||
    row.unresolved?.length ||
    row.status === 'pending' ||
    (!preview && row.outcome !== 'applied'),
  )
}

function grantLabel(grant: Grant) {
  return (grant.roleName || grant.roleId) + ' · ' + (grant.departmentName || grant.departmentId)
}

function GrantItem({ grant }: { grant: Grant }) {
  return (
    <div>
      <span className="font-medium">{grantLabel(grant)}</span>
      <details className="text-muted-foreground">
        <summary className="cursor-pointer">{m.enterprise_identity_grant_ids()}</summary>
        <p>
          {grant.roleId} · {grant.departmentId} · {grant.sourceId}
        </p>
      </details>
    </div>
  )
}

export function SyncSummary({ result, confirm }: { result: Report; confirm?: boolean }) {
  const rows = result.summary ?? []
  const preview = result.state === 'preview'
  const counts = { applied: 0, held: 0, skipped: 0 }
  const grants = { added: 0, removed: 0 }
  const impact = { create: 0, reactivate: 0, inactive: 0 }
  const examples: string[] = []
  let unlinks = 0
  let attention = 0
  let unknown = 0
  for (const row of rows) {
    if (needsReview(row, preview)) {
      attention++
    }
    // 老记录和未提交批次只保留预期差异，不计入已执行的增减。
    if (!preview) {
      if (!row.outcome) {
        unknown++
        continue
      }
      counts[row.outcome]++
    }
    if (row.conflict || row.outcome === 'skipped') {
      continue
    }
    const held = row.blocked || row.outcome === 'held'
    if (!held) {
      grants.added += row.add?.length ?? 0
      if (!row.userId) {
        impact.create++
      }
      if (row.unlinking) {
        unlinks++
      }
      if (row.reactivating) {
        impact.reactivate++
      }
    }
    grants.removed += row.remove?.length ?? 0
    if (row.status === 'left' || row.status === 'out_of_scope') {
      impact.inactive++
    }
    if (confirm && examples.length < 3) {
      for (const grant of row.removedGrants ?? []) {
        examples.push('− ' + row.subjectId + ' · ' + grantLabel(grant))
        if (examples.length === 3) {
          break
        }
      }
      if (!held && examples.length < 3) {
        for (const grant of row.add ?? []) {
          examples.push('+ ' + row.subjectId + ' · ' + grantLabel(grant))
          if (examples.length === 3) {
            break
          }
        }
      }
    }
  }
  const more = grants.added + grants.removed - examples.length
  return (
    <div className="grid gap-1 text-sm tabular-nums">
      <p>
        {preview && result.expansions !== undefined
          ? m.enterprise_identity_summary({
              count: rows.length,
              attention,
              expansions: result.expansions,
            })
          : m.enterprise_identity_report_count({ count: rows.length, attention })}
      </p>
      {!preview && (
        <p>
          {unknown < rows.length && m.enterprise_identity_execution_counts(counts)}
          {unknown > 0 && m.enterprise_identity_unknown_count({ count: unknown })}
        </p>
      )}
      {(preview || unknown < rows.length) && (
        <p className="text-foreground font-medium">
          {preview
            ? m.enterprise_identity_planned_grants(grants)
            : m.enterprise_identity_completed_grants(grants)}
        </p>
      )}
      {preview && impact.create + impact.reactivate + impact.inactive > 0 && (
        <p>{m.enterprise_identity_impact(impact)}</p>
      )}
      {preview && unlinks > 0 && (
        <p className="text-destructive">
          {m.enterprise_identity_unlink_impact({ count: unlinks })}
        </p>
      )}
      {confirm && (
        <div className="text-foreground space-y-1">
          {examples.map((label, i) => (
            <p key={i}>{label}</p>
          ))}
          {more > 0 && <p>{m.enterprise_identity_more_grants({ count: more })}</p>}
        </div>
      )}
    </div>
  )
}

interface MemberActions {
  onReview?: (target: ReviewTarget) => void
  onReconcile?: (subjectId: string) => void
  disabled?: boolean
}
function MemberChange({
  row,
  preview,
  onReview,
  onReconcile,
  disabled,
}: { row: Change; preview: boolean } & MemberActions) {
  const departments = new Map(
    row.departments?.map((department) => [department.id, department.name]),
  )
  const revoked = new Map(row.removedGrants?.map((grant) => [grant.sourceId, grant]))
  const applied = row.outcome === 'applied'
  const held = row.outcome === 'held' || row.blocked
  const current = applied || row.outcome === 'held'
  const account = applied
    ? m.enterprise_identity_created_account()
    : held || row.outcome === 'skipped'
      ? m.enterprise_identity_no_account()
      : preview
        ? m.enterprise_identity_new_account()
        : '—'
  return (
    <li className="space-y-2 py-3 wrap-anywhere tabular-nums">
      <div className="flex flex-wrap items-center gap-2">
        <strong className="font-medium">{row.subjectId}</strong>
        {row.conflict && (
          <StatusBadge tone="danger">{m.enterprise_identity_conflict()}</StatusBadge>
        )}
        {row.status && <StatusBadge>{memberStates.get(row.status) ?? row.status}</StatusBadge>}
        {row.unlinking && (
          <StatusBadge tone="warning">{m.enterprise_identity_unlink()}</StatusBadge>
        )}
        {row.reactivating && !held && (
          <StatusBadge tone="warning">{m.enterprise_identity_reactivating()}</StatusBadge>
        )}
        {held && <StatusBadge tone="warning">{m.enterprise_identity_held()}</StatusBadge>}
        {applied && <StatusBadge tone="success">{m.enterprise_identity_applied()}</StatusBadge>}
        {row.outcome === 'skipped' && <StatusBadge>{m.enterprise_identity_skipped()}</StatusBadge>}
        {!preview && !row.outcome && (
          <StatusBadge tone="warning">{m.enterprise_identity_unconfirmed()}</StatusBadge>
        )}
      </div>
      {row.conflict ? (
        <p className="text-destructive">{row.conflict}</p>
      ) : (
        <dl className="[&>dt]:text-muted-foreground grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs leading-5">
          <dt>{m.enterprise_identity_user()}</dt>
          <dd>{row.userId ?? account}</dd>
          <dt>
            {current ? m.enterprise_identity_primary() : m.enterprise_identity_planned_primary()}
          </dt>
          <dd>{row.primaryId ? (departments.get(row.primaryId) ?? row.primaryId) : '—'}</dd>
          <dt>
            {current
              ? m.enterprise_identity_memberships()
              : m.enterprise_identity_planned_memberships()}
          </dt>
          <dd>{row.departmentIds?.map((id) => departments.get(id) ?? id).join(' · ') || '—'}</dd>
          {!held && !!row.add?.length && (
            <>
              <dt>
                {applied ? m.enterprise_identity_completed_add() : m.enterprise_identity_added()}
              </dt>
              <dd>
                {row.add.map((grant) => (
                  <GrantItem key={grant.sourceId} grant={grant} />
                ))}
              </dd>
            </>
          )}
          {!!row.remove?.length && (
            <>
              <dt>
                {current
                  ? m.enterprise_identity_completed_remove()
                  : m.enterprise_identity_removed()}
              </dt>
              <dd>
                {row.remove.map((source) => {
                  const grant = revoked.get(source)
                  return grant ? (
                    <GrantItem key={source} grant={grant} />
                  ) : (
                    <div key={source}>{source}</div>
                  )
                })}
              </dd>
            </>
          )}
          {!!row.unresolved?.length && (
            <>
              <dt>{m.enterprise_identity_unresolved()}</dt>
              <dd className="text-destructive">{row.unresolved.join(' · ')}</dd>
            </>
          )}
        </dl>
      )}
      {(onReview || onReconcile) && (
        <div className="flex flex-wrap gap-2">
          {onReview && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => onReview(row)}
            >
              {m.enterprise_identity_member_edit()}
            </Button>
          )}
          {onReconcile && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => onReconcile(row.subjectId)}
            >
              {m.enterprise_identity_single()}
            </Button>
          )}
        </div>
      )}
    </li>
  )
}

export function SyncReport({
  result,
  children,
  ...actions
}: {
  result: Report
  children?: ReactNode
} & MemberActions) {
  const [limit, setLimit] = useState(20)
  const rows = result.summary ?? []
  const [search, setSearch] = useState('')
  const [issues, setIssues] = useState(false)
  const preview = result.state === 'preview'
  const matching = rows.filter((row) =>
    row.subjectId.toLowerCase().includes(search.trim().toLowerCase()),
  )
  const ordered = [
    ...matching.filter((row) => needsReview(row, preview)),
    ...(issues ? [] : matching.filter((row) => !needsReview(row, preview))),
  ]
  return (
    <Card className="min-w-0 gap-3 px-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{m.enterprise_identity_report()}</h2>
        <RunStatus state={result.state} />
      </div>
      <div role="status" className="text-muted-foreground wrap-anywhere tabular-nums">
        {result.reason && <p>{result.reason}</p>}
        {rows.length > 0 ? (
          <SyncSummary result={result} />
        ) : (
          !result.reason && m.enterprise_identity_no_changes()
        )}
      </div>
      {rows.length > 0 && (
        <div className="flex flex-wrap gap-2">
          <Input
            className="min-w-0 flex-1 basis-36"
            type="search"
            value={search}
            aria-label={m.enterprise_identity_find_member()}
            placeholder={m.enterprise_identity_find_member()}
            onChange={(event) => setSearch(event.target.value)}
          />
          <Button
            type="button"
            variant={issues ? 'default' : 'outline'}
            aria-pressed={issues}
            onClick={() => setIssues(!issues)}
          >
            {m.enterprise_identity_attention()}
          </Button>
        </div>
      )}
      {rows.length > 0 && !ordered.length && (
        <p className="text-muted-foreground text-sm">{m.enterprise_identity_no_members()}</p>
      )}
      {rows.length > 0 && (
        <ul className="max-h-[28rem] divide-y overflow-y-auto overscroll-contain pe-2">
          {ordered.slice(0, limit).map((row) => (
            <MemberChange key={row.subjectId} row={row} preview={preview} {...actions} />
          ))}
          {ordered.length > limit && (
            <li className="pt-2">
              <Button variant="outline" className="w-full" onClick={() => setLimit(limit + 20)}>
                {m.enterprise_identity_show_more()}
              </Button>
            </li>
          )}
        </ul>
      )}
      {children}
    </Card>
  )
}
