import { evaluateUserPermission } from '@/components/can'
import { m } from '@/paraglide/messages.js'
import { isSigningOut, useAuthStore } from '@/stores/auth-store'
import { useEffectEvent, useLayoutEffect } from 'react'
import { flushSync } from 'react-dom'
import { z } from 'zod'

import { CreateDictTypeInputSchema, ListDictTypesInputSchema } from '@verluma/contract'
import { type Permission } from '@verluma/contract/permissions'

const filterSchema = ListDictTypesInputSchema.pick({ keyword: true }).strict()
const draftSchema = CreateDictTypeInputSchema.pick({
  code: true,
  name: true,
  description: true,
}).strict()

export type DictDraft = z.output<typeof draftSchema>

interface ModelContext {
  registerTool(
    tool: {
      name: string
      description: string
      inputSchema: z.core.JSONSchema.JSONSchema
      execute: (input: unknown, options?: { signal?: AbortSignal }) => unknown
    },
    options: { signal: AbortSignal },
  ): void
}

export function useDictWebMcp({
  onFilter,
  onDraft,
}: {
  readonly onFilter: (keyword: string) => void
  readonly onDraft: (draft: DictDraft) => void
}) {
  const user = useAuthStore((state) => state.auth.user)
  const canRead = !user?.mustChangePassword && evaluateUserPermission(user, 'dict:read')
  const canDraft = canRead && evaluateUserPermission(user, 'dict:write')
  const applyFilter = useEffectEvent((input: z.output<typeof filterSchema>) => {
    onFilter(input.keyword ?? '')
  })
  const openDraft = useEffectEvent(onDraft)

  // Activity 隐藏标签时同步撤销工具，回到页面后重新注册。
  useLayoutEffect(() => {
    const context = (document as Document & { modelContext?: ModelContext }).modelContext
    if (!canRead || typeof context?.registerTool !== 'function') {
      return
    }

    const modelContext = context
    const controller = new AbortController()
    const { signal } = controller

    function register<S extends z.ZodType>(
      name: string,
      description: string,
      schema: S,
      permission: Permission,
      execute: (input: z.output<S>) => void,
      successText: string,
    ) {
      modelContext.registerTool(
        {
          name,
          description,
          inputSchema: z.toJSONSchema(schema, { io: 'input' }),
          execute(input, options) {
            signal.throwIfAborted()
            options?.signal?.throwIfAborted()
            const currentUser = useAuthStore.getState().auth.user
            if (
              isSigningOut() ||
              currentUser?.mustChangePassword ||
              !evaluateUserPermission(currentUser, ['dict:read', permission], 'all')
            ) {
              throw new Error(m.dicts_webmcp_not_allowed())
            }
            const parsed = schema.safeParse(input)
            if (!parsed.success) {
              throw new Error(m.dicts_webmcp_invalid_params())
            }
            // 原生调用完成前提交界面更新，连续调用也能读取已打开的表单状态。
            flushSync(() => execute(parsed.data))
            return { content: [{ type: 'text', text: successText }] }
          },
        },
        { signal },
      )
    }

    try {
      register(
        'filter_dicts',
        m.dicts_webmcp_filter_desc(),
        filterSchema,
        'dict:read',
        (input) => applyFilter(input),
        m.dicts_webmcp_filter_success(),
      )
      if (canDraft) {
        register(
          'prepare_dict',
          m.dicts_webmcp_prepare_desc(),
          draftSchema,
          'dict:write',
          (input) => openDraft(input),
          m.dicts_webmcp_prepare_success(),
        )
      }
    } catch (error) {
      controller.abort()
      // 浏览器可能因页面权限策略禁用模型上下文。
      if (!(error instanceof DOMException && error.name === 'SecurityError')) {
        // oxlint-disable-next-line eslint/no-console -- 实验性接口注册异常只写开发者控制台。
        console.warn(m.dicts_webmcp_register_failed(), error)
      }
    }

    return () => controller.abort()
  }, [canRead, canDraft])
}
