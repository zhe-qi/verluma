import { Can } from '@/components/can'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { applyServerError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

export function RecoveryReview({
  connectorId,
  disabled,
}: {
  connectorId: string
  disabled: boolean
}) {
  const [subject, setSubject] = useState('')
  const [request, setRequest] = useState('')
  const [confirm, setConfirm] = useState(false)
  const client = useQueryClient()
  const approve = useMutation({
    mutationKey: orpc.enterpriseIdentity.key(),
    mutationFn: () =>
      orpcClient.enterpriseIdentity.approveRecovery({
        id: connectorId,
        subjectId: subject.trim(),
        requestId: request.trim(),
      }),
    onSuccess: async () => {
      setSubject('')
      setRequest('')
      setConfirm(false)
      toast.success(m.enterprise_identity_recovery_done())
      await client.invalidateQueries({ queryKey: orpc.users.key() })
    },
    onError: (error) => applyServerError(error),
  })
  return (
    <Can permission="user:write">
      <Card className="px-4">
        <details>
          <summary className="cursor-pointer text-sm font-medium">
            {m.enterprise_identity_recovery()}
          </summary>
          <p className="text-muted-foreground mt-3 text-sm">
            {m.enterprise_identity_recovery_review_hint()}
          </p>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <div className="grid flex-1 basis-48 gap-2">
              <Label htmlFor="recovery-subject">{m.enterprise_identity_recovery_subject()}</Label>
              <Input
                id="recovery-subject"
                value={subject}
                maxLength={256}
                disabled={disabled}
                onChange={(event) => setSubject(event.target.value)}
              />
            </div>
            <div className="grid flex-1 basis-72 gap-2">
              <Label htmlFor="recovery-request">{m.enterprise_identity_recovery_id()}</Label>
              <Input
                id="recovery-request"
                value={request}
                disabled={disabled}
                onChange={(event) => setRequest(event.target.value)}
              />
            </div>
            <Button
              variant="outline"
              disabled={disabled || !subject.trim() || !z.uuid().safeParse(request.trim()).success}
              onClick={() => setConfirm(true)}
            >
              {m.enterprise_identity_recovery_review()}
            </Button>
          </div>
        </details>
      </Card>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        destructive
        title={m.enterprise_identity_recovery_review()}
        desc={
          <>
            {m.enterprise_identity_recovery_review_hint()}
            <br />
            {subject.trim()} · {request.trim()}
          </>
        }
        confirmText={m.enterprise_identity_recovery_review()}
        isLoading={approve.isPending}
        handleConfirm={() => approve.mutate()}
      />
    </Can>
  )
}
