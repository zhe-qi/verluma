import { m } from '@/paraglide/messages.js'

import { type PresignUploadOutput } from '@verluma/contract'

export async function uploadPresignedFile(
  file: File,
  signed: Pick<PresignUploadOutput, 'uploadUrl' | 'method' | 'headers'>,
  failureMessage: (status: number) => string,
  cancellation?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(300_000)
  const signal = cancellation ? AbortSignal.any([cancellation, timeout]) : timeout
  const response = await fetch(signed.uploadUrl, {
    method: signed.method,
    headers: signed.headers,
    body: file,
    signal,
  })
  signal.throwIfAborted()
  if (!response.ok) {
    throw new Error(
      response.status === 507 ? m.resources_storage_full() : failureMessage(response.status),
    )
  }
}
