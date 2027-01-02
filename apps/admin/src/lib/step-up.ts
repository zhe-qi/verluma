import { createObjectStore } from '@/stores/object-store'
import { ORPCError } from '@orpc/client'

import { StepUpChallengeSchema, type StepUpChallenge } from '@verluma/contract/errors'

export type StepUpRequest = StepUpChallenge & { finish: (proof?: string) => void }
export const useStepUp = createObjectStore<{ pending: StepUpRequest | null }>(() => ({
  pending: null,
}))
const proofs = new Map<string, { proof: string; until: number }>()

export function clearStepUp() {
  proofs.clear()
  useStepUp.getState().pending?.finish()
}

export function cachedProof(path: string) {
  const entry = proofs.get(path)
  if (entry && entry.until > Date.now()) {
    return entry.proof
  }
  proofs.delete(path)
  return undefined
}

export async function promptStepUp(error: unknown, path: string, signal?: AbortSignal) {
  if (
    !(error instanceof ORPCError) ||
    error.code !== 'STEP_UP_REQUIRED' ||
    signal?.aborted ||
    useStepUp.getState().pending
  ) {
    throw error
  }
  const parsed = StepUpChallengeSchema.safeParse(error.data?.stepUp)
  if (!parsed.success || path === 'auth.verifyStepUp') {
    throw error
  }
  proofs.delete(path)
  const data = parsed.data
  return new Promise<string>((resolve, reject) => {
    const cancel = () => finish()
    function finish(proof?: string) {
      if (useStepUp.getState().pending?.finish !== finish) {
        return
      }
      signal?.removeEventListener('abort', cancel)
      useStepUp.setState({ pending: null })
      if (!proof || signal?.aborted) {
        reject(signal?.reason ?? new StepUpCancelled())
        return
      }
      if (data.reusable) {
        proofs.set(path, { proof, until: Date.now() + 300000 })
      }
      resolve(proof)
    }
    signal?.addEventListener('abort', cancel, { once: true })
    useStepUp.setState({ pending: { ...data, finish } })
  })
}

export class StepUpCancelled extends Error {}
