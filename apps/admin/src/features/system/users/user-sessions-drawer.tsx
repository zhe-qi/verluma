import { Can } from '@/components/can'
import { CodeValue } from '@/components/code-value'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import { displayUserName } from '@/lib/preset-labels'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { LogOut, MonitorSmartphone, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

import { type AdminUser, type OnlineSession } from '@verluma/contract'

interface UserSessionsDrawerProps {
  readonly user: AdminUser | null
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onOpenChangeComplete?: (open: boolean) => void
}

/**
 * 用户在线会话抽屉：展示指定用户当前活跃的 Redis 会话设备，
 * 支持单会话强制踢出与全部下线。
 */
export function UserSessionsDrawer({
  user,
  open,
  onOpenChange,
  onOpenChangeComplete,
}: UserSessionsDrawerProps) {
  return (
    <DetailDrawerShell
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
      title={
        user ? m.users_sessions_title({ name: displayUserName(user) }) : m.users_online_sessions()
      }
      description={
        user
          ? m.users_sessions_subtitle({ username: user.username || m.users_no_username() })
          : undefined
      }
      contentClassName="sm:max-w-xl"
    >
      {user ? <UserSessionsContent key={user.id} user={user} /> : null}
    </DetailDrawerShell>
  )
}

function UserSessionsContent({ user }: { readonly user: AdminUser }) {
  const queryClient = useQueryClient()
  const currentUser = useAuthStore((state) => state.auth.user)
  const isSelf = currentUser?.id === user.id
  const [revokingSession, setRevokingSession] = useState<OnlineSession | null>(null)
  const [confirmRevokeAll, setConfirmRevokeAll] = useState(false)

  const listQuery = useQuery(orpc.users.listSessions.queryOptions({ input: { id: user.id } }))
  const items = listQuery.data?.items ?? EMPTY_ARRAY

  const revokeOneMutation = useMutation({
    mutationFn: (sessionId: string) => orpcClient.users.revokeSession({ id: user.id, sessionId }),
    onSuccess: () => {
      toast.success(m.sessions_toast_revoked())
      setRevokingSession(null)
      void queryClient.invalidateQueries({ queryKey: orpc.users.listSessions.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.auth.listSessions.key() })
    },
    onError: (err) => applyServerError(err),
  })

  const revokeAllMutation = useMutation({
    mutationFn: () => orpcClient.users.revokeAllSessions({ id: user.id }),
    onSuccess: (data) => {
      toast.success(m.users_sessions_toast_revoked_all({ count: data.revokedCount }))
      setConfirmRevokeAll(false)
      void queryClient.invalidateQueries({ queryKey: orpc.users.listSessions.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.auth.listSessions.key() })
    },
    onError: (err) => applyServerError(err),
  })

  const isMutating = revokeOneMutation.isPending || revokeAllMutation.isPending

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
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

        <Can
          permission="user:write"
          guard={() => (!isSelf ? true : m.users_sessions_self_revoke_all_guard())}
        >
          {({ allowed, reason }) => {
            const button = (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={!allowed || items.length === 0 || isMutating}
                onClick={() => setConfirmRevokeAll(true)}
              >
                <LogOut />
                {m.users_sessions_revoke_all()}
              </Button>
            )
            if (allowed) {
              return button
            }
            return (
              <Tooltip>
                <TooltipTrigger render={<span className="inline-flex cursor-not-allowed" />}>
                  {button}
                </TooltipTrigger>
                <TooltipContent>{reason ?? m.auth_action_denied()}</TooltipContent>
              </Tooltip>
            )
          }}
        </Can>
      </div>

      {listQuery.isLoading ? (
        <p role="status" className="text-muted-foreground py-8 text-center text-sm">
          {m.settings_active_sessions_loading()}
        </p>
      ) : listQuery.isError ? (
        <div className="border-border flex flex-col items-center gap-3 rounded-lg border border-dashed py-8 text-center">
          <p className="text-muted-foreground text-sm">{m.users_sessions_load_failed()}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void listQuery.refetch()}
          >
            {m.users_retry()}
          </Button>
        </div>
      ) : items.length === 0 ? (
        <div className="border-border flex flex-col items-center gap-2 rounded-lg border border-dashed py-10 text-center">
          <MonitorSmartphone className="text-muted-foreground/60 size-6" />
          <p className="text-muted-foreground text-sm">{m.users_sessions_empty()}</p>
        </div>
      ) : (
        <ul className="divide-border divide-y rounded-lg border">
          {items.map((session) => (
            <li key={session.id} className="flex items-start justify-between gap-3 p-3.5">
              <div className="min-w-0 space-y-1.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-sm font-medium break-all">
                    {session.userAgent ?? m.sessions_unknown_device()}
                  </span>
                  {session.isCurrent ? (
                    <Badge variant="secondary">{m.sessions_current()}</Badge>
                  ) : null}
                  {session.deviceBound ? (
                    <Badge variant="outline">{m.users_sessions_device_bound()}</Badge>
                  ) : null}
                </div>
                <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                  <span>
                    {m.sessions_col_ip()}
                    {session.ipAddress ? <CodeValue>{session.ipAddress}</CodeValue> : '—'}
                  </span>
                  <span>
                    {m.users_sessions_login_at({ time: formatDateTime(session.createdAt) })}
                  </span>
                  <span>
                    {m.sessions_col_expires_at({ time: formatDateTime(session.expiresAt) })}
                  </span>
                </div>
              </div>
              <Can
                permission="user:write"
                guard={() => !session.isCurrent || m.sessions_current_guard()}
              >
                {({ allowed, reason }) => {
                  const button = (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!allowed || isMutating}
                      onClick={() => setRevokingSession(session)}
                    >
                      <LogOut />
                      {m.sessions_revoke()}
                    </Button>
                  )
                  if (allowed) {
                    return button
                  }
                  return (
                    <Tooltip>
                      <TooltipTrigger render={<span className="inline-flex cursor-not-allowed" />}>
                        {button}
                      </TooltipTrigger>
                      <TooltipContent>{reason ?? m.auth_action_denied()}</TooltipContent>
                    </Tooltip>
                  )
                }}
              </Can>
            </li>
          ))}
        </ul>
      )}

      <ConfirmDialog
        open={Boolean(revokingSession)}
        onOpenChange={(open) => {
          if (!open && !revokeOneMutation.isPending) {
            setRevokingSession(null)
          }
        }}
        destructive
        title={m.sessions_confirm_title()}
        desc={m.sessions_confirm_desc({ name: displayUserName(user) })}
        confirmText={m.sessions_confirm_action()}
        isLoading={revokeOneMutation.isPending}
        handleConfirm={() => {
          if (revokingSession) {
            revokeOneMutation.mutate(revokingSession.id)
          }
        }}
      />

      <ConfirmDialog
        open={confirmRevokeAll}
        onOpenChange={(open) => {
          if (!open && !revokeAllMutation.isPending) {
            setConfirmRevokeAll(false)
          }
        }}
        destructive
        title={m.users_sessions_revoke_all_title()}
        desc={m.users_sessions_revoke_all_desc({ name: displayUserName(user) })}
        confirmText={m.users_sessions_revoke_all()}
        isLoading={revokeAllMutation.isPending}
        handleConfirm={() => revokeAllMutation.mutate()}
      />
    </div>
  )
}
