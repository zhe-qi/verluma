import { orpcClient } from '@/lib/orpc'
import { getStoredValue, setStoredValue } from '@/lib/storage'
import { useAuthStore } from '@/stores/auth-store'
import { useEffect, useRef, useState } from 'react'

import { AdminAiPathnameSchema } from './navigation'

const preference = 'ai_composer_predictions'

export function useComposerPrediction({
  available,
  conversationId,
  pathname,
  visibleMessageId,
}: {
  available: boolean
  conversationId: string | null
  pathname: string
  visibleMessageId: string | undefined
}) {
  const owner = useAuthStore((state) => state.auth.user)
  const [enabled, setEnabled] = useState(() => getStoredValue(preference) !== 'false')
  const requestedMessageId = useRef<string | undefined>(undefined)
  const [turn, setTurn] = useState<{
    id: string
    messageId: string
    owner: typeof owner
    pathname: string
    text?: string
  } | null>(null)

  // 只有本次流正常完成才能创建预测。翻看历史、清空草稿、重开抽屉均不重新请求。
  if (
    turn &&
    (!available ||
      !enabled ||
      turn.owner !== owner ||
      turn.id !== conversationId ||
      turn.pathname !== pathname)
  ) {
    setTurn(null)
  }
  const ready = turn !== null && turn.messageId === visibleMessageId
  useEffect(() => {
    if (!turn || !ready || turn.text || requestedMessageId.current === turn.messageId) {
      return
    }
    // 重新核对历史会暂时隐藏消息。已取消的预测也占用本轮机会，避免恢复可见后重发。
    requestedMessageId.current = turn.messageId
    const controller = new AbortController()
    const timeout = AbortSignal.timeout(2_000)
    const signal = AbortSignal.any([controller.signal, timeout])
    const path = AdminAiPathnameSchema.safeParse(turn.pathname).data
    void orpcClient.ai
      .predictMessage(
        {
          conversationId: turn.id,
          messageId: turn.messageId,
          routeContext: path ? { pathname: path } : undefined,
        },
        { signal },
      )
      .then(
        ({ prediction }) => {
          if (!controller.signal.aborted) {
            setTurn(prediction && !timeout.aborted ? { ...turn, text: prediction } : null)
          }
        },
        () => {
          // 可选建议失败时保留普通占位文案，不打断聊天或自动重试。
          if (!controller.signal.aborted) {
            setTurn(null)
          }
        },
      )
    return () => controller.abort()
  }, [turn, ready])

  return {
    enabled,
    text: ready ? turn.text : null,
    toggle: () => {
      setStoredValue(preference, String(!enabled))
      setEnabled(!enabled)
    },
    finish(id: string, messageId: string) {
      setTurn({ id, messageId, owner, pathname })
    },
    dismiss: () => {
      setTurn(null)
    },
  }
}
