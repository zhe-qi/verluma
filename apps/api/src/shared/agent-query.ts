import { Effect } from 'effect'
import { z } from 'zod'

import type { AppError } from '#shared/errors'
import type { CoreRouterServices } from '#shared/module-manifest'
import type { CurrentActor } from '#shared/request-context'
import type { Permission } from '@verluma/contract'

type Publish = <S extends z.ZodObject>(
  name: string,
  description: string,
  input: S,
  execute: (
    input: z.output<S>,
  ) => Effect.Effect<unknown, AppError, CoreRouterServices | CurrentActor>,
) => void

// 两端在序列化、留存或审计前先做同一份出站投影。当前外部授权域只开放字典只读。
export function defineAgentQuery<
  S extends z.ZodRawShape,
  O extends z.ZodRawShape,
  R extends CoreRouterServices | CurrentActor,
>(
  config: {
    name: string
    description: string
    shape: S
    output: O
    execute: (input: z.output<z.ZodObject<S>>) => Effect.Effect<unknown, AppError, R>
  } & ({ required: Permission; external?: false } | { required: 'dict:read'; external: true }),
) {
  const output = z.object(config.output)
  const execute = (input: z.output<z.ZodObject<S>>) =>
    Effect.map(config.execute(input), (value) => output.parse(value))
  return {
    ...config,
    modelFields: Object.keys(config.output),
    execute,
    publishIfAllowed(publish: Publish, granted: ReadonlySet<string>) {
      if (config.external === true && granted.has(config.required)) {
        publish(config.name, config.description, z.strictObject(config.shape), execute)
      }
    },
  }
}
