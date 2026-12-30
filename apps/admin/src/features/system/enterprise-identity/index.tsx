import { installed as departmentsInstalled } from '@/app/modules/departments.gen'
import { Can } from '@/components/can'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DashboardShell } from '@/components/shells/dashboard-shell'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Combobox } from '@/components/ui/combobox'
import { Label } from '@/components/ui/label'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { isLocalSuperAdmin, useAuthStore } from '@/stores/auth-store'
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useBlocker } from '@tanstack/react-router'
import { Link2, Loader2, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

import type { EnterpriseStatus } from '@verluma/contract'

import { MappingEditor } from './mapping-editor'
import { RecoveryReview } from './recovery-review'
import { RunStatus } from './sync-report'

type Application = EnterpriseStatus['applications'][number]
const platforms: Record<Application['platform'], string> = {
  dingtalk: m.enterprise_identity_dingtalk(),
  feishu: m.enterprise_identity_feishu(),
  wecom: m.enterprise_identity_wecom(),
}

function label(app: Application) {
  return platforms[app.platform] + ' · ' + app.enterpriseId + ' / ' + app.appId
}

function applicationKey(app: Application) {
  return JSON.stringify([app.platform, app.enterpriseId, app.appId])
}

function EnterpriseWorkspace() {
  const client = useQueryClient()
  const status = useQuery(orpc.enterpriseIdentity.status.queryOptions({ input: {} }))
  const [appKey, selectApp] = useState('')
  const [connectorId, selectConnector] = useState('')
  const [dirty, setDirty] = useState(false)
  const [pending, setPending] = useState<string | Application | null>(null)
  const blocker = useBlocker({
    shouldBlockFn: ({ current, next }) => current.pathname !== next.pathname,
    withResolver: true,
    disabled: !dirty,
    enableBeforeUnload: dirty,
  })
  const busy = useIsMutating({ mutationKey: orpc.enterpriseIdentity.key() }) > 0
  const connect = useMutation({
    mutationKey: orpc.enterpriseIdentity.key(),
    mutationFn: (application: Application) => orpcClient.enterpriseIdentity.connect(application),
    onSuccess: async ({ id }) => {
      selectApp('')
      setDirty(false)
      selectConnector(id)
      toast.success(m.enterprise_identity_connected())
      await client.invalidateQueries({ queryKey: orpc.enterpriseIdentity.status.key() })
    },
    onError: (error) => applyServerError(error),
  })
  const data = status.data
  const connectors = data?.connectors ?? []
  const connected = new Set(connectors.map(applicationKey))
  const available = data?.applications.filter((app) => !connected.has(applicationKey(app))) ?? []
  const application = available.find((app) => applicationKey(app) === appKey)
  const selected = connectorId ? connectors.find((c) => c.id === connectorId) : connectors[0]
  function switchTo(target: string | Application) {
    if (typeof target === 'string') {
      selectConnector(target)
      setDirty(false)
    } else {
      connect.mutate(target)
    }
  }
  function requestSwitch(target: string | Application) {
    if (dirty) {
      setPending(target)
    } else {
      switchTo(target)
    }
  }
  return (
    <DashboardShell>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-72">
          <h1 className="text-lg font-semibold">{m.enterprise_identity_title()}</h1>
          <p className="text-muted-foreground mt-1 text-sm leading-relaxed">
            {m.enterprise_identity_description()}
          </p>
        </div>
        <Button
          variant="outline"
          disabled={busy || status.isFetching}
          onClick={() => void status.refetch()}
        >
          {status.isFetching ? <Loader2 className="motion-safe:animate-spin" /> : <RefreshCw />}
          {status.isError ? m.common_retry() : m.enterprise_identity_reload()}
        </Button>
      </div>
      {status.isError && (
        <p role="alert" className="text-destructive text-sm">
          {m.list_load_failed()}
        </p>
      )}
      {status.isPending && <p role="status">{m.common_loading()}</p>}
      {data && !data.configured && (
        <Card className="px-4">{m.enterprise_identity_not_configured()}</Card>
      )}
      {data?.configured && !available.length && !connectors.length && (
        <Card className="px-4">{m.enterprise_identity_no_apps()}</Card>
      )}
      {data?.configured && available.length > 0 && (
        <Card className="flex-row flex-wrap items-end gap-3 px-4">
          <div className="grid min-w-0 flex-1 basis-60 gap-2">
            <Label htmlFor="enterprise-app">{m.enterprise_identity_application()}</Label>
            <Combobox
              id="enterprise-app"
              className="w-full min-w-0"
              disabled={busy}
              placeholder={m.enterprise_identity_select_app()}
              value={application ? appKey : ''}
              onValueChange={selectApp}
              options={available.map((app) => ({ value: applicationKey(app), label: label(app) }))}
            />
          </div>
          <Button
            disabled={!application || busy}
            onClick={() => application && requestSwitch(application)}
          >
            <Link2 />
            {m.enterprise_identity_connect()}
          </Button>
        </Card>
      )}
      {connectors.length > 0 && (
        <Card className="grid min-w-0 items-end gap-4 px-4 @2xl/content:grid-cols-[minmax(0,1fr)_auto_auto]">
          <div className="grid min-w-0 gap-2">
            <Label htmlFor="enterprise-connector">{m.enterprise_identity_connector()}</Label>
            <Combobox
              id="enterprise-connector"
              className="w-full min-w-0"
              value={selected?.id ?? ''}
              disabled={busy}
              onValueChange={(id) => id !== selected?.id && requestSwitch(id)}
              options={connectors.map((c) => ({ value: c.id, label: label(c) }))}
            />
          </div>
          {selected && (
            <>
              <div className="grid gap-2">
                <span className="text-muted-foreground text-xs">
                  {m.enterprise_identity_latest()}
                </span>
                <RunStatus state={selected.lastState} />
              </div>
              <div className="grid gap-2">
                <span className="text-muted-foreground text-xs">
                  {m.enterprise_identity_last_success()}
                </span>
                <span className="tabular-nums">
                  {selected.lastSuccessAt
                    ? formatDateTime(selected.lastSuccessAt)
                    : m.enterprise_identity_no_success()}
                </span>
              </div>
              {selected.reason && (
                <p className="text-destructive col-span-full wrap-anywhere">{selected.reason}</p>
              )}
            </>
          )}
        </Card>
      )}
      {data?.configured && selected && (
        <RecoveryReview
          key={`recovery-${selected.id}`}
          connectorId={selected.id}
          disabled={busy || status.isError}
        />
      )}
      {data?.configured && selected && (
        <MappingEditor
          key={selected.id}
          connector={selected}
          onDirtyChange={(changed) => {
            // 首个连接器可能随状态刷新而换位，编辑时固定当前 ID。
            selectConnector(selected.id)
            setDirty(changed)
          }}
          disabled={busy || status.isError}
          rotationTarget={
            data.applications.some((app) => applicationKey(app) === applicationKey(selected))
              ? label(selected)
              : undefined
          }
        />
      )}
      <ConfirmDialog
        open={pending !== null || blocker.status === 'blocked'}
        title={m.form_discard_title()}
        desc={m.enterprise_identity_discard_mapping()}
        cancelBtnText={m.form_keep_editing()}
        confirmText={m.form_discard_changes()}
        destructive
        onOpenChange={(open) => {
          if (!open) {
            setPending(null)
            blocker.reset?.()
          }
        }}
        handleConfirm={() => {
          setPending(null)
          if (blocker.status === 'blocked') {
            blocker.proceed()
          } else if (pending) {
            switchTo(pending)
          }
        }}
      />
    </DashboardShell>
  )
}

export function EnterpriseIdentityPage() {
  const user = useAuthStore((state) => state.auth.user)
  return (
    <Can permission="user:write" guard={() => departmentsInstalled && isLocalSuperAdmin(user)}>
      <EnterpriseWorkspace key={user?.id} />
    </Can>
  )
}
