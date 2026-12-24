import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { toast } from 'sonner'

import { consentList, oauthRequest } from './api'
import { scopeLabel } from './scope'

export default function AuthorizedClients() {
  const userId = useAuthStore((state) => state.auth.user?.id)
  const [selected, setSelected] = useState<string>()
  const list = useQuery({
    queryKey: ['oauth-consents', userId],
    enabled: Boolean(userId),
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) =>
      consentList.parse(await oauthRequest('get-consents', undefined, signal)),
  })
  const current = list.data?.find((item) => item.id === selected)
  const revoke = useMutation({
    mutationFn: (id: string) => oauthRequest('delete-consent', { id }),
    onSuccess: () => {
      setSelected(undefined)
      toast.success(m.oauth_revoked())
      void list.refetch()
    },
    onError: (error) =>
      toast.error(error.message === 'reauth' ? m.oauth_manage_expired() : m.oauth_revoke_failed()),
  })
  if (list.isError) {
    return (
      <p role="alert" className="text-destructive text-sm">
        {list.error.message === 'reauth' ? m.oauth_manage_expired() : m.oauth_clients_failed()}
      </p>
    )
  }
  if (!list.data?.length) {
    return null
  }
  return (
    <section className="mt-5 space-y-3 border-t pt-4">
      <h3 className="text-sm font-medium">{m.oauth_clients()}</h3>
      {list.data.map((client) => (
        <div className="flex items-center justify-between gap-3" key={client.id}>
          <div className="min-w-0 text-sm wrap-anywhere">
            <p>{client.clientId}</p>
            <p className="text-muted-foreground text-xs">
              {client.scopes.map(scopeLabel).join(' · ')}
            </p>
          </div>
          <Button size="sm" variant="outline" onClick={() => setSelected(client.id)}>
            {m.oauth_revoke()}
          </Button>
        </div>
      ))}
      <AlertDialog
        open={Boolean(current)}
        onOpenChange={(open) => {
          if (!open) {
            setSelected(undefined)
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{m.oauth_revoke()}</AlertDialogTitle>
            <AlertDialogDescription>
              {m.oauth_confirm_revoke({ client: current?.clientId ?? '' })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revoke.isPending}>{m.common_cancel()}</AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={revoke.isPending || !current}
              onClick={() => {
                if (current) {
                  revoke.mutate(current.id)
                }
              }}
            >
              {m.oauth_revoke()}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
