import { normalizeTabKey } from '@/app/routing/route-tabs'
import { evaluateUserPermission } from '@/components/can'
import { applyServerError } from '@/lib/error-handler'
import { orpcClient } from '@/lib/orpc'
import { getStoredValue, removeStoredValue, setStoredValue } from '@/lib/storage'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { isSigningOut, useAuthStore, type AdminAuthProfile } from '@/stores/auth-store'
import type { z } from 'zod'

import {
  AiRunSchema,
  ContinueAiRunInputSchema,
  type AiRun,
  type AiRunViewSchema,
  type ContinueAiRunInput,
} from '@verluma/contract'

import { createPageRegistry } from './page-registry'

type View = z.output<typeof AiRunViewSchema>

export interface DictChatRun {
  readonly view: View
  readonly run: AiRun
  readonly takeOver: () => boolean
}

interface MountedPage {
  readonly actorId: string
  reserve(): View | undefined
  accept(input: DictChatRun): void
}

export function canUseDictRun(user: AdminAuthProfile | null) {
  return !user?.mustChangePassword && evaluateUserPermission(user, ['ai:use', 'dict:read'], 'all')
}

function sameActor(actorId: string) {
  const user = useAuthStore.getState().auth.user
  return !isSigningOut() && user?.id === actorId && canUseDictRun(user)
}

export function continueInput(
  run: AiRun,
  receipt: ContinueAiRunInput['receipt'],
): ContinueAiRunInput {
  const { tabId, viewVersion, runId, version, callId } = run
  return { tabId, viewVersion, runId, version, callId, receipt }
}

const storageKey = 'ai.dict.pending'

export function hasUnresolvedSave(run: AiRun) {
  return run.progress?.saves.some((attempt) => attempt.status === 'unknown') ?? false
}

export function rememberDictRun(actorId: string, run?: AiRun, submitting = false) {
  const pending = submitting || (!!run && hasUnresolvedSave(run))
  if (!run || (run.action.type === 'done' && !pending)) {
    removeStoredValue(storageKey, 'sessionStorage')
    return
  }
  // 仅保存回执定位信息，原始目标、表单和页面指令不落浏览器存储。
  setStoredValue(
    storageKey,
    JSON.stringify([
      actorId,
      continueInput(run, {
        type: 'resume',
        ...(submitting && run.progress?.operationId && { operationId: run.progress.operationId }),
      }),
      pending,
    ]),
    'sessionStorage',
  )
}

export function previousDictRun(actorId: string, reconnect: boolean) {
  const raw = getStoredValue(storageKey, 'sessionStorage')
  if (!raw) {
    return
  }
  const navigation = performance.getEntriesByType('navigation')[0]
  const reload = navigation instanceof PerformanceNavigationTiming && navigation.type === 'reload'
  try {
    const pair: unknown = JSON.parse(raw)
    if (Array.isArray(pair) && pair[0] === actorId && (reconnect || reload || pair[2] === true)) {
      const input = ContinueAiRunInputSchema.safeParse(pair[1]).data
      if (input?.receipt.type === 'resume') {
        return input
      }
    }
  } catch {
    // 损坏的定位信息无法安全续接，丢弃并保留普通表单。
    rememberDictRun(actorId)
    return
  }
  rememberDictRun(actorId)
}

export function releaseDictRun(run: AiRun, actorId: string, type: 'cancelled' | 'blocked') {
  if (
    !sameActor(actorId) ||
    run.action.type === 'done' ||
    Date.parse(run.expiresAt) <= Date.now() ||
    ((run.action.type === 'draft' || run.action.type === 'awaitSave') &&
      !evaluateUserPermission(useAuthStore.getState().auth.user, 'dict:write'))
  ) {
    return
  }
  // 切页不等回执。网络中断时服务端会按期限回收任务，不重放原动作。
  void orpcClient.ai
    .continueRun(continueInput(run, { type }), {
      signal: AbortSignal.timeout(3000),
    })
    .catch((error: unknown) => {
      if (sameActor(actorId)) {
        applyServerError(error)
      }
    })
}

const pages = createPageRegistry<MountedPage>()

export function registerDictRunPage(page: MountedPage) {
  return pages.register('/system/dicts', page)
}

export function captureDictRun(threadKey: number) {
  const page = pages.current('/system/dicts')
  if (!page) {
    return
  }
  let revoked = false
  let used = false
  const available = () => {
    const store = useAiAssistantStore.getState()
    return (
      !revoked &&
      pages.current('/system/dicts') === page &&
      !document.hidden &&
      normalizeTabKey(window.location.pathname) === '/system/dicts' &&
      sameActor(page.actorId) &&
      store.open &&
      store.threadKey === threadKey
    )
  }
  const view = available() ? page.reserve() : undefined
  if (!view) {
    return
  }
  return {
    view,
    revoke() {
      revoked = true
    },
    receive(data: unknown) {
      const run = AiRunSchema.safeParse(data).data
      if (!run || used || run.tabId !== view.tabId || run.viewVersion !== view.viewVersion) {
        return
      }
      used = true
      if (!available()) {
        releaseDictRun(run, page.actorId, 'blocked')
        return
      }
      page.accept({
        view,
        run,
        takeOver() {
          // 详情读取期间也可能发生手动接管。实际交接前才关闭聊天面板，保留会话。
          if (!available()) {
            return false
          }
          useAiAssistantStore.getState().setOpen(false)
          return true
        },
      })
    },
  }
}
