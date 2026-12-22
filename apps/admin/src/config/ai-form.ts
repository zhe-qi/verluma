export interface AiFormPage {
  readonly required: readonly string[]
  readonly blocked: boolean
  /** 只在本页按引用核对草稿，内容不会送给模型。 */
  readonly getDraft?: () => unknown
  /** 异步准备阶段不改表单，通过视图和草稿核验后才执行返回的预填函数。 */
  readonly prepare: (
    fields: Record<string, string>,
    signal: AbortSignal,
  ) => Promise<(() => boolean) | undefined>
}

export interface SavedForm {
  readonly id: string
  readonly updatedAt: string
  readonly values: Record<string, string>
}

export interface AiCreateForm {
  readonly required: readonly string[]
  readonly input: readonly string[]
}
