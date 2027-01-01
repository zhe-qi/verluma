import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Switch } from '@/components/ui/switch'
import { m } from '@/paraglide/messages.js'
import { useForm, useStore } from '@tanstack/react-form'
import { useState } from 'react'

import type {
  EnterpriseInspection,
  EnterpriseMapping,
  EnterpriseSyncResult,
} from '@verluma/contract'

import { LocalPicker } from './local-picker'

export interface ReviewTarget {
  subjectId: string
  conflict?: string
  canReactivate?: boolean
  canReleaseHold?: boolean
  boundUserId?: string
  canUnlink?: boolean
}

type SummaryRow = NonNullable<EnterpriseSyncResult['summary']>[number]
export type ManualGrant = NonNullable<SummaryRow['manualReview']>[number]

const scope = ({ departmentId }: ManualGrant) =>
  departmentId === null
    ? m.enterprise_identity_manual_global()
    : m.enterprise_identity_manual_department({ id: departmentId })

export function ManualGrantReview({
  subjectId,
  userId,
  conflict,
  grants,
  disabled,
  onClose,
  onRevoke,
}: {
  subjectId: string
  userId: string
  conflict: string
  grants: ManualGrant[]
  disabled: boolean
  onClose: () => void
  onRevoke: (grant: ManualGrant) => void
}) {
  const [selected, select] = useState<ManualGrant | null>(null)
  const account = m.enterprise_identity_manual_account({ subjectId, userId })
  if (selected) {
    return (
      <ConfirmDialog
        open
        destructive
        className="max-h-[90dvh] overflow-y-auto wrap-anywhere"
        title={m.enterprise_identity_manual_confirm()}
        desc={
          <div className="grid gap-2">
            <p>{account}</p>
            <p className="font-semibold">
              {selected.roleCode} · {scope(selected)}
            </p>
            <p>{m.enterprise_identity_manual_impact()}</p>
          </div>
        }
        confirmText={m.enterprise_identity_manual_revoke()}
        disabled={disabled || !grants.includes(selected)}
        onOpenChange={(open) => {
          if (!open) {
            select(null)
          }
        }}
        handleConfirm={() => onRevoke(selected)}
      />
    )
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose()
        }
      }}
    >
      <DialogContent
        initialFocus={false}
        showCloseButton={false}
        className="max-h-[90dvh] overflow-y-auto overscroll-contain wrap-anywhere"
      >
        <DialogHeader>
          <DialogTitle>{m.enterprise_identity_manual_title()}</DialogTitle>
          <DialogDescription>{account}</DialogDescription>
        </DialogHeader>
        <p className="text-destructive text-sm">{conflict}</p>
        <p className="text-muted-foreground text-sm">{m.enterprise_identity_manual_hint()}</p>
        <ul className="divide-y">
          {grants.map((grant) => (
            <li
              className="flex flex-wrap items-center gap-2 py-2 text-sm"
              key={grant.roleId + '/' + grant.departmentId}
            >
              <div className="min-w-0 flex-1 basis-52">
                <strong className="font-medium">{grant.roleCode}</strong>
                <p className="text-muted-foreground text-xs">{scope(grant)}</p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={disabled}
                aria-label={m.enterprise_identity_manual_action({
                  role: grant.roleCode,
                  scope: scope(grant),
                })}
                onClick={() => select(grant)}
              >
                {m.enterprise_identity_manual_revoke()}
              </Button>
            </li>
          ))}
        </ul>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {m.common_close()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function MemberEditor({
  target,
  inspection,
  mapping,
  onSave,
  onClose,
}: {
  target: ReviewTarget
  inspection?: EnterpriseInspection
  mapping: EnterpriseMapping
  onSave: (mapping: EnterpriseMapping) => void
  onClose: () => void
}) {
  const { subjectId, conflict } = target
  const isRelease = target.canReleaseHold || mapping.releaseHold?.includes(subjectId)
  const command = isRelease ? 'releaseHold' : 'reactivate'
  const requested = mapping[command]?.includes(subjectId) ?? false
  const member = inspection?.members.find((item) => item.subjectId === subjectId)
  const boundUserId = target.boundUserId ?? member?.boundUserId
  const canUnlink = target.canUnlink ?? member?.canUnlink
  const form = useForm({
    defaultValues: {
      excluded: mapping.excluded?.includes(subjectId) ?? false,
      reactivate: requested,
      account: mapping.links.find((link) => link.subjectId === subjectId)?.userId ?? '',
      primary:
        mapping.primaryOverrides.find((item) => item.subjectId === subjectId)?.externalId ?? '',
    },
    validators: {
      onChange: ({ value }) =>
        !value.excluded &&
        value.account &&
        mapping.links.some((item) => item.subjectId !== subjectId && item.userId === value.account)
          ? m.enterprise_identity_duplicate_account()
          : undefined,
    },
    onSubmit: ({ value: { account, primary, excluded, reactivate } }) => {
      const links = mapping.links.filter((item) => item.subjectId !== subjectId)
      if (account && !excluded) {
        links.push({ subjectId, userId: account })
      }
      const primaryOverrides = mapping.primaryOverrides.filter(
        (item) => item.subjectId !== subjectId,
      )
      if (primary) {
        primaryOverrides.push({ subjectId, externalId: primary })
      }
      const next = { ...mapping, links, primaryOverrides }
      const exclusions = mapping.excluded?.filter((id) => id !== subjectId) ?? []
      if (excluded) {
        exclusions.push(subjectId)
      }
      if (exclusions.length) {
        next.excluded = exclusions
      } else {
        delete next.excluded
      }
      const requests = mapping[command]?.filter((id) => id !== subjectId) ?? []
      if (reactivate && !excluded) {
        requests.push(subjectId)
      }
      if (requests.length) {
        next[command] = requests
      } else {
        delete next[command]
      }
      onSave(next)
    },
  })
  const { account, primary, excluded, reactivate } = useStore(form.store, (state) => state.values)
  const duplicate = useStore(form.store, (state) => state.errors[0])
  const departments = mapping.departments.filter(
    (item) => !member || member.departmentIds.includes(item.externalId),
  )
  const options = departments.map(({ externalId }) => {
    const name = inspection?.departments.find((item) => item.externalId === externalId)?.name
    return { value: externalId, label: name ? name + ' · ' + externalId : externalId }
  })
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose()
        }
      }}
    >
      <DialogContent
        initialFocus={false}
        className="max-h-[90dvh] overflow-y-auto overscroll-contain"
      >
        <DialogHeader>
          <DialogTitle>{m.enterprise_identity_member_edit()}</DialogTitle>
          <DialogDescription className="wrap-anywhere tabular-nums">{subjectId}</DialogDescription>
        </DialogHeader>
        {conflict && <p className="text-destructive text-sm wrap-anywhere">{conflict}</p>}
        {boundUserId && (
          <p className="text-sm font-medium wrap-anywhere tabular-nums">
            {m.enterprise_identity_bound_account({ id: boundUserId })}
          </p>
        )}
        {(canUnlink || mapping.excluded?.includes(subjectId)) && (
          <div className="space-y-2 rounded-md border p-3">
            <label className="flex items-center gap-2 text-sm font-medium">
              <Switch
                checked={excluded}
                onCheckedChange={(value) => form.setFieldValue('excluded', value)}
              />
              {m.enterprise_identity_unlink()}
            </label>
            <p className="text-muted-foreground text-xs leading-relaxed">
              {m.enterprise_identity_excluded_hint()}
            </p>
          </div>
        )}
        {!target.canReactivate && !isRelease && !requested && !excluded && (
          <div className="grid min-w-0 gap-2 text-sm">
            <span className="font-medium">{m.enterprise_identity_user()}</span>
            {(!boundUserId || !!account) && (
              <form.Field name="account">
                {(field) => (
                  <LocalPicker
                    kind="account"
                    value={field.state.value}
                    onChange={field.handleChange}
                    error={duplicate}
                    clearable
                  />
                )}
              </form.Field>
            )}
            <p className="text-muted-foreground text-xs leading-relaxed">
              {m.enterprise_identity_binding_note()}
            </p>
            <p className="text-muted-foreground text-xs leading-relaxed">
              {m.enterprise_identity_link_hint()}
            </p>
          </div>
        )}
        <div className="grid min-w-0 gap-2 text-sm">
          <span className="font-medium">{m.enterprise_identity_primary()}</span>
          {member?.primaryId ? (
            <p className="wrap-anywhere tabular-nums">
              {m.enterprise_identity_platform_primary({ id: member.primaryId })}
            </p>
          ) : (
            <Combobox
              className="w-full min-w-0"
              aria-label={m.enterprise_identity_primary()}
              value={primary}
              onValueChange={(value) => form.setFieldValue('primary', value)}
              options={[{ value: '', label: m.enterprise_identity_no_override() }, ...options]}
              fallbackLabel={primary}
              placeholder={m.enterprise_identity_no_override()}
            />
          )}
          <p className="text-muted-foreground text-xs leading-relaxed">
            {m.enterprise_identity_primary_hint()}
          </p>
        </div>
        {!excluded && (target.canReactivate || isRelease || requested) && (
          <div className="space-y-2 rounded-md border p-3">
            <label className="flex items-center gap-2 text-sm font-medium">
              <Switch
                checked={reactivate}
                onCheckedChange={(value) => form.setFieldValue('reactivate', value)}
              />
              {isRelease ? m.enterprise_identity_release() : m.enterprise_identity_reactivate()}
            </label>
            <p className="text-muted-foreground text-xs leading-relaxed">
              {isRelease
                ? m.enterprise_identity_release_hint()
                : m.enterprise_identity_reactivate_hint()}
            </p>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {m.common_cancel()}
          </Button>
          <Button
            type="button"
            disabled={Boolean(duplicate)}
            onClick={() => void form.handleSubmit()}
          >
            {m.enterprise_identity_save_draft()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
