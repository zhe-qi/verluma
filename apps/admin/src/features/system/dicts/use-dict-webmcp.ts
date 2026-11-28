import { evaluateUserPermission } from '@/components/can'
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
              throw new Error('当前账号无法使用此字典工具')
            }
            const parsed = schema.safeParse(input)
            if (!parsed.success) {
              throw new Error('工具参数不符合字典契约')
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
        '按编码或名称筛选当前数据字典列表，并回到第一页。省略关键词可清空筛选。',
        filterSchema,
        'dict:read',
        (input) => applyFilter(input),
        '已更新数据字典筛选条件。',
      )
      if (canDraft) {
        register(
          'prepare_dict',
          '打开新建字典表单并预填草稿。请让用户检查表单并点击保存。',
          draftSchema,
          'dict:write',
          (input) => openDraft(input),
          '已打开字典草稿，等待用户保存。',
        )
      }
    } catch (error) {
      controller.abort()
      // 浏览器可能因页面权限策略禁用模型上下文。
      if (!(error instanceof DOMException && error.name === 'SecurityError')) {
        // oxlint-disable-next-line eslint/no-console -- 实验性接口注册异常只写开发者控制台。
        console.warn('WebMCP 字典工具注册失败', error)
      }
    }

    return () => controller.abort()
  }, [canRead, canDraft])
}
