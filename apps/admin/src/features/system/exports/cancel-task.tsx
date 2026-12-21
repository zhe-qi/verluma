import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { applyServerError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { toast } from 'sonner'

export function CancelTask({
  kind,
  id,
  close,
  disabled,
}: {
  kind: 'imports' | 'exports'
  id: string
  close: () => void
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const client = useQueryClient()
  const cancel = useMutation({
    mutationFn: async () => {
      await orpcClient[kind].cancel({ id })
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: orpc[kind].key() })
      if (kind === 'imports') {
        void client.invalidateQueries({ queryKey: orpc.users.list.key() })
      }
      toast.success(m.transfer_cancelled())
      close()
    },
    onError: (error) => {
      applyServerError(error)
      setOpen(false)
      void client.invalidateQueries({ queryKey: orpc[kind].key() })
    },
  })
  return (
    <>
      <Button
        disabled={disabled || cancel.isPending}
        variant="outline"
        onClick={() => setOpen(true)}
      >
        {m.transfer_cancel_task()}
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={m.transfer_cancel_task()}
        desc={
          kind === 'imports' ? m.transfer_cancel_import_hint() : m.transfer_cancel_export_hint()
        }
        confirmText={m.transfer_cancel_task()}
        destructive
        isLoading={cancel.isPending}
        handleConfirm={() => cancel.mutate()}
      />
    </>
  )
}
