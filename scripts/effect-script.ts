import process from 'node:process'

import { Effect } from 'effect'

export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error)

export const trySync = <A>(run: () => A) => Effect.try({ try: run, catch: (error) => error })

export const tryAsync = <A>(run: (signal: AbortSignal) => PromiseLike<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => error })

export const runScript = async (
  program: Effect.Effect<number | void, unknown>,
  onError?: (error: unknown) => number | void,
) => {
  const code = await Effect.runPromise(
    Effect.match(program, {
      onFailure: (error) => {
        if (onError) {
          return onError(error) ?? 1
        }
        console.error(errorMessage(error))
        return 1
      },
      onSuccess: (result) => result,
    }),
  )
  if (code !== undefined) {
    process.exitCode = code
  }
}
