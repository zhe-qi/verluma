import { AuthorizedClients } from '@/app/modules/oauth.gen'
import { CodeValue } from '@/components/code-value'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useLayout } from '@/context/layout-provider'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { LogOut, RefreshCw } from 'lucide-react'
import { Suspense, useState } from 'react'
import { toast } from 'sonner'

export function ActiveSessionsSettings() {
  const { settingsModalStyle } = useLayout()
  const queryClient = useQueryClient()
  const user = useAuthStore((state) => state.auth.user)
  const [confirmRevokeOther, setConfirmRevokeOther] = useState(false)

  const listQuery = useQuery({
    ...orpc.auth.listSessions.queryOptions(),
    enabled: Boolean(user),
  })
  const items = listQuery.data?.items ?? EMPTY_ARRAY
  const otherCount = items.filter((item) => !item.isCurrent).length

  const revokeOneMutation = useMutation({
    mutationFn: (id: string) => orpcClient.auth.revokeSession({ id }),
    onSuccess: () => {
      toast.success(m.settings_active_sessions_revoked_one())
      void queryClient.invalidateQueries({ queryKey: orpc.auth.listSessions.key() })
    },
    onError: (err) => applyServerError(err),
  })

  const revokeOtherMutation = useMutation({
    mutationFn: () => orpcClient.auth.revokeOtherSessions(),
    onSuccess: (data) => {
      toast.success(m.settings_active_sessions_revoked_other({ count: data.revokedCount }))
      setConfirmRevokeOther(false)
      void queryClient.invalidateQueries({ queryKey: orpc.auth.listSessions.key() })
    },
    onError: (err) => applyServerError(err),
  })

  if (listQuery.isLoading) {
    return (
      <p role="status" className="text-muted-foreground text-xs">
        {m.settings_active_sessions_loading()}
      </p>
    )
  }

  if (listQuery.isError) {
    return (
      <div className="flex items-center gap-2">
        <p role="status" className="text-muted-foreground text-xs">
          {m.settings_active_sessions_load_failed()}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={() => void listQuery.refetch()}>
          {m.settings_retry()}
        </Button>
      </div>
    )
  }

  return (
    <div className="space-y-3">
      {items.length > 0 ? (
        <ul className="divide-border divide-y">
          {items.map((session) => (
            <li key={session.id} className="flex items-start justify-between gap-3 py-2.5">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-sm wrap-anywhere">
                    {session.userAgent ?? m.sessions_unknown_device()}
                  </span>
                  {session.isCurrent ? (
                    <Badge variant="secondary">{m.sessions_current()}</Badge>
                  ) : null}
                  {session.deviceBound ? (
                    <Badge variant="outline">{m.users_sessions_device_bound()}</Badge>
                  ) : null}
                </div>
                <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
                  <span>
                    {m.sessions_col_ip()}
                    {session.ipAddress ? <CodeValue>{session.ipAddress}</CodeValue> : '—'}
                  </span>
                  <span>
                    {m.users_sessions_login_at({ time: formatDateTime(session.createdAt) })}
                  </span>
                </div>
              </div>
              {!session.isCurrent ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={revokeOneMutation.isPending || revokeOtherMutation.isPending}
                  onClick={() => revokeOneMutation.mutate(session.id)}
                >
                  {m.settings_active_sessions_sign_out()}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground text-xs">{m.settings_active_sessions_empty()}</p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={listQuery.isFetching}
          onClick={() => void listQuery.refetch()}
        >
          <RefreshCw className={listQuery.isFetching ? 'motion-safe:animate-spin' : undefined} />
          {m.sessions_refresh()}
        </Button>
        {otherCount > 0 ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={revokeOneMutation.isPending || revokeOtherMutation.isPending}
            onClick={() => setConfirmRevokeOther(true)}
          >
            <LogOut />
            {m.settings_active_sessions_revoke_other()}
          </Button>
        ) : null}
      </div>

      <Suspense fallback={null}>
        <AuthorizedClients />
      </Suspense>
      <AlertDialog
        open={confirmRevokeOther}
        onOpenChange={(open) => {
          if (!open && !revokeOtherMutation.isPending) {
            setConfirmRevokeOther(false)
          }
        }}
      >
        <AlertDialogContent
          initialFocus={false}
          data-settings-style={settingsModalStyle}
          className="lg-subdialog"
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{m.settings_active_sessions_revoke_other_title()}</AlertDialogTitle>
            <AlertDialogDescription>
              {m.settings_active_sessions_revoke_other_desc({ count: otherCount })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revokeOtherMutation.isPending}>
              {m.settings_cancel()}
            </AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={revokeOneMutation.isPending || revokeOtherMutation.isPending}
              onClick={() => revokeOtherMutation.mutate()}
            >
              {m.settings_active_sessions_revoke_other()}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
