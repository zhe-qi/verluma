import { QrCodeSvg } from '@/components/qr-code-svg'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RecoveryCodes } from '@/features/settings/two-factor-dialogs'
import { authClient } from '@/lib/auth-client'
import { m } from '@/paraglide/messages.js'
import { useState } from 'react'
import { z } from 'zod'

const draftSchema = z.object({ totpURI: z.string(), backupCodes: z.array(z.string()) })
type Step = 'ready' | 'failed' | { requestId: string } | z.infer<typeof draftSchema>

export default function EnterpriseRecovery({ onDone }: { onDone: () => void }) {
  const [open, setOpen] = useState(false)
  const [step, setStep] = useState<Step>('ready')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  async function request(confirm: boolean) {
    setBusy(true)
    try {
      const result = await authClient.$fetch('/enterprise/recovery', {
        method: 'POST',
        body: confirm ? { code } : {},
      })
      setStep(
        confirm
          ? z.object({ requestId: z.uuid() }).parse(result.data)
          : draftSchema.parse(result.data),
      )
    } catch {
      setStep('failed')
    } finally {
      setCode('')
      setBusy(false)
    }
  }
  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        {m.enterprise_identity_recovery()}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (busy) {
            return
          }
          setOpen(next)
          if (!next) {
            if (step === 'failed' || (typeof step === 'object' && 'requestId' in step)) {
              onDone()
            }
            setStep('ready')
            setCode('')
          }
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md" initialFocus={false}>
          <DialogHeader>
            <DialogTitle>{m.enterprise_identity_recovery()}</DialogTitle>
            <DialogDescription>
              {typeof step === 'object' && 'requestId' in step
                ? m.enterprise_identity_recovery_submitted()
                : m.enterprise_identity_recovery_hint()}
            </DialogDescription>
          </DialogHeader>
          {step === 'ready' && (
            <Button type="button" disabled={busy} onClick={() => void request(false)}>
              {m.enterprise_identity_recovery()}
            </Button>
          )}
          {step === 'failed' && (
            <p role="alert" className="text-destructive text-sm">
              {m.enterprise_identity_recovery_failed()}
            </p>
          )}
          {typeof step === 'object' &&
            ('requestId' in step ? (
              <div className="grid gap-2">
                <Label htmlFor="replacement-id">{m.enterprise_identity_recovery_id()}</Label>
                <Input
                  id="replacement-id"
                  readOnly
                  value={step.requestId}
                  onFocus={(event) => event.target.select()}
                />
              </div>
            ) : (
              <div className="grid gap-3">
                <QrCodeSvg value={step.totpURI} className="mx-auto" />
                <RecoveryCodes codes={step.backupCodes} hint={m.settings_recovery_save()} />
                <Label htmlFor="replacement-code">{m.login_totp_label()}</Label>
                <Input
                  id="replacement-code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      if (!busy && /^\d{6}$/.test(code)) {
                        void request(true)
                      }
                    }
                  }}
                />
                <Button
                  type="button"
                  disabled={busy || !/^\d{6}$/.test(code)}
                  onClick={() => void request(true)}
                >
                  {m.enterprise_identity_recovery_send()}
                </Button>
              </div>
            ))}
        </DialogContent>
      </Dialog>
    </>
  )
}
