import { enterpriseStepUpLabels } from '@/app/modules/enterprise-identity.gen'
import { PasswordInput } from '@/components/password-input'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { authClient, supportsPasskeys } from '@/lib/auth-client'
import { applyServerError } from '@/lib/error-handler'
import { orpcClient } from '@/lib/orpc'
import { useStepUp, type StepUpRequest } from '@/lib/step-up'
import { m } from '@/paraglide/messages.js'
import { KeyRound, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

import type { StepUpInput } from '@verluma/contract'

const labels = new Map([
  ...enterpriseStepUpLabels,
  ['users.create', m.users_create],
  ['users.assignRoles', m.users_assign_roles],
  ['users.remove', m.users_delete_title],
  ['users.batchRemove', m.users_batch_remove],
  ['users.resetPassword', m.users_reset_password],
  ['roles.create', m.roles_create],
  ['roles.update', m.roles_edit_title],
  ['roles.remove', m.roles_delete_title],
  ['roles.assignMembers', m.roles_add_members],
  ['roles.removeMembers', m.roles_remove_member],
])

function encode(buffer: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}

async function getAssertion({ challenge, rpId }: StepUpRequest): Promise<StepUpInput> {
  const decode = (value: string) =>
    Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0))
  const bytes = decode(challenge)
  const result = await authClient.passkey.listUserPasskeys()
  if (!result.data?.length) {
    throw new Error(m.step_up_passkey_failed())
  }
  const allowCredentials = result.data.map(({ credentialID }) => ({
    type: 'public-key' as const,
    id: decode(credentialID),
  }))
  const key = await navigator.credentials.get({
    publicKey: {
      allowCredentials,
      challenge: bytes,
      rpId,
      userVerification: 'required',
      timeout: 60000,
    },
  })
  if (
    !(key instanceof PublicKeyCredential) ||
    !(key.response instanceof AuthenticatorAssertionResponse)
  ) {
    throw new Error(m.step_up_passkey_failed())
  }
  const { clientDataJSON, authenticatorData, signature } = key.response
  return {
    challenge,
    method: 'passkey',
    id: key.id,
    response: {
      clientDataJSON: encode(clientDataJSON),
      authenticatorData: encode(authenticatorData),
      signature: encode(signature),
    },
  }
}

function Verification({ request }: { request: StepUpRequest }) {
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const { challenge, method, finish } = request
  const action = request.operation.replace(/^admin\./, '')
  const operation = labels.get(action)?.() ?? action
  async function submit(passkey: boolean) {
    if (busy) {
      return
    }
    setBusy(true)
    try {
      let input: StepUpInput
      if (passkey) {
        try {
          input = await getAssertion(request)
        } catch {
          toast.error(m.step_up_passkey_failed())
          return
        }
      } else if (method === 'password') {
        input = { challenge, method, password: value }
      } else if (method === 'totp') {
        input = { challenge, method, code: value }
      } else {
        return
      }
      if (useStepUp.getState().pending !== request) {
        return
      }
      const { proof } = await orpcClient.auth.verifyStepUp(input)
      finish(proof)
    } catch (error) {
      setValue('')
      applyServerError(error)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          finish()
        }
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{m.step_up_title()}</DialogTitle>
          <DialogDescription>
            {request.reusable ? m.step_up_reuse({ operation }) : m.step_up_once({ operation })}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            void submit(method === 'passkey')
          }}
        >
          {method === 'password' && (
            <PasswordInput
              required
              aria-label={m.login_current_password()}
              placeholder={m.login_current_password_prompt()}
              autoComplete="current-password"
              value={value}
              onChange={(event) => setValue(event.target.value)}
            />
          )}
          {method === 'totp' && (
            <Input
              required
              aria-label={m.login_totp_label()}
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              placeholder={m.login_totp_placeholder()}
              value={value}
              onChange={(event) => setValue(event.target.value)}
            />
          )}
          {supportsPasskeys() ? (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void submit(true)}
            >
              <KeyRound />
              {m.step_up_passkey()}
            </Button>
          ) : method === 'passkey' ? (
            <p>{m.step_up_passkey_failed()}</p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => finish()}>
              {m.settings_cancel()}
            </Button>
            {method !== 'passkey' && (
              <Button type="submit" disabled={busy}>
                <ShieldCheck />
                {busy ? m.login_verifying() : m.step_up_continue()}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function StepUpDialog() {
  const pending = useStepUp((state) => state.pending)
  return pending ? <Verification key={pending.challenge} request={pending} /> : null
}
