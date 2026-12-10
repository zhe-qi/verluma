import type { z } from 'zod'

import { redactAiRecord } from '#shared/ai-snapshot-projection'
import type { AiExecutionSnapshot, AiWriteProposal } from '@verluma/contract'

type Json = AiExecutionSnapshot['cardArgs']
type Fields = Record<string, Json>
type CreateProposal = Extract<AiWriteProposal, { kind: 'create' }>

/** 原始值须经逐字段投影才能作为 JSON 发送。 */
export class Unmasked<T> {
  readonly #value: T

  private constructor(value: T) {
    this.#value = value
  }

  static from<T>(value: T): Unmasked<T> {
    return new Unmasked(value)
  }

  project<S extends z.ZodType<Json>>(schema: S): z.output<S> | null {
    return schema.safeParse(this.#value).data ?? null
  }
}

export interface AiCreateFieldProjection {
  /** 字段或投影语义变化时须升级版本，旧模型文本无法按新规则重新验证。 */
  readonly version: string
  readonly cardArgs: z.ZodType<Fields>
  readonly modelArgs: z.ZodType<Fields>
  readonly result: z.ZodType<Fields>
  readonly preview: (args: Fields, redactFields: ReadonlySet<string>) => CreateProposal
}

export function projectAiCreateCard(
  projection: AiCreateFieldProjection,
  raw: Unmasked<Json>,
  redactFields: ReadonlySet<string>,
) {
  const projected = raw.project(projection.cardArgs)
  if (!projected) {
    return null
  }
  const args = redactAiRecord(projected, redactFields)
  return { args, proposal: projection.preview(args, redactFields) }
}
