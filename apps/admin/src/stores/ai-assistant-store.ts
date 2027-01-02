import type { AiReasoningEffort } from '@/app/modules/ai.gen'
import { createObjectStore } from '@/stores/object-store'
import { replaceEqualDeep } from '@tanstack/react-query'

import type { WorkbenchProjection } from '@verluma/contract'

interface PageSnapshot {
  readonly activeFilters?: Readonly<Record<string, string>>
  readonly activationId?: string
  readonly blocked?: boolean
  readonly listState?: 'loading' | 'ready' | 'error'
  readonly selectedIds?: string[]
  readonly selectedCount?: number
}

export interface AiLaunch {
  readonly mode: 'submit' | 'prefill'
  readonly text: string
}

export interface AiTableTarget {
  readonly element: HTMLElement
  readonly trigger: HTMLButtonElement
}

interface AiAssistantState {
  /** 显示回复。首页收起回复时仍保留输入区。 */
  readonly open: boolean
  readonly homeVisitId: string | undefined
  readonly homeTarget: HTMLElement | null
  readonly focusRequested: boolean
  readonly workbenchPreview: WorkbenchProjection | null
  readonly tableTarget: AiTableTarget | null
  readonly pinned: boolean
  readonly width: number
  readonly floatingHeight: number | undefined
  readonly floatingPosition: { readonly right: number; readonly top: number }
  readonly threadKey: number
  /** 首次打开后保留对话组件，收起抽屉时继续保留草稿和流。 */
  readonly hasOpened: boolean
  readonly activeConversationId: string | null
  readonly selectedModelId: string | null
  readonly selectedReasoningEffort?: AiReasoningEffort
  readonly pendingLaunch: AiLaunch | null
  readonly pageSnapshots: Readonly<Partial<Record<string, PageSnapshot>>>
  readonly observedApprovals: Readonly<Record<string, readonly string[]>>
  readonly show: (launch?: AiLaunch) => void
  readonly showInTable: (target: AiTableTarget) => void
  readonly setOpen: (open: boolean) => void
  readonly setPinned: (pinned: boolean) => void
  readonly setWidth: (width: number) => void
  readonly setFloatingPosition: (position: AiAssistantState['floatingPosition']) => void
  readonly resizeFloating: (
    size: Partial<Pick<AiAssistantState, 'width' | 'floatingHeight'>> &
      Pick<AiAssistantState, 'floatingPosition'>,
  ) => void
  readonly selectConversation: (id: string | null) => void
  readonly acceptSession: (threadKey: number, id: string) => void
  readonly selectModel: (id: string | null) => void
  readonly selectReasoningEffort: (effort: AiReasoningEffort) => void
  readonly consumeLaunch: () => void
  readonly updatePageSnapshot: (pathname: string, snapshot: PageSnapshot) => void
  readonly forgetPageSnapshots: (pathnames: readonly string[]) => void
  readonly observeApprovals: (
    id: string,
    pending: readonly string[],
    settled: ReadonlySet<string>,
  ) => void
  readonly reset: () => void
}

const initialState = {
  open: false,
  homeTarget: null,
  homeVisitId: undefined,
  focusRequested: false,
  workbenchPreview: null,
  tableTarget: null,
  pinned: true,
  width: 420,
  floatingHeight: undefined,
  floatingPosition: { right: 16, top: 56 },
  hasOpened: false,
  activeConversationId: null,
  selectedModelId: null,
  selectedReasoningEffort: undefined,
  pendingLaunch: null,
  pageSnapshots: {},
  observedApprovals: {},
}

export const useAiAssistantStore = createObjectStore<AiAssistantState>((set) => ({
  ...initialState,
  threadKey: 0,
  show: (launch) =>
    set({
      open: true,
      hasOpened: true,
      tableTarget: null,
      pendingLaunch: launch ?? null,
      focusRequested: !launch,
    }),
  showInTable: (tableTarget) =>
    set({ open: true, hasOpened: true, tableTarget, pendingLaunch: null }),
  setOpen: (open) =>
    set(
      open
        ? { open, hasOpened: true }
        : { open, tableTarget: null, pendingLaunch: null, focusRequested: false },
    ),
  setPinned: (pinned) => set({ pinned }),
  setWidth: (width) => set({ width }),
  setFloatingPosition: (floatingPosition) => set({ floatingPosition }),
  resizeFloating: (size) => set(size),
  selectConversation: (id) =>
    set((state) => ({
      hasOpened: true,
      workbenchPreview: null,
      activeConversationId: id,
      threadKey: state.threadKey + 1,
      pendingLaunch: null,
    })),
  acceptSession: (threadKey, id) =>
    set((state) =>
      state.threadKey === threadKey && state.activeConversationId === null
        ? { activeConversationId: id }
        : state,
    ),
  selectModel: (id) => set({ selectedModelId: id }),
  selectReasoningEffort: (effort) => set({ selectedReasoningEffort: effort }),
  consumeLaunch: () => set({ pendingLaunch: null }),
  updatePageSnapshot: (pathname, snapshot) =>
    set((state) => {
      const previous = state.pageSnapshots[pathname]
      const merged = { ...previous, ...snapshot }
      // 筛选对象在渲染时反复组装，等值时复用。选择来自独立的状态变更，
      // 即使截断后的样本相同，也可能更换了后面的行，必须废弃旧引用。
      const next = snapshot.selectedIds ? merged : replaceEqualDeep(previous, merged)
      if (next === previous) {
        return state
      }
      return { pageSnapshots: { ...state.pageSnapshots, [pathname]: next } }
    }),
  forgetPageSnapshots: (pathnames) =>
    set((state) => {
      const pageSnapshots = { ...state.pageSnapshots }
      for (const pathname of pathnames) {
        delete pageSnapshots[pathname]
      }
      return { pageSnapshots }
    }),
  observeApprovals: (id, pending, settled) =>
    set((state) => {
      const previous = state.observedApprovals[id] ?? []
      const next = [...new Set([...previous, ...pending])].filter(
        (executionId) => !settled.has(executionId),
      )
      return next.length !== previous.length ||
        next.some((executionId, index) => executionId !== previous[index])
        ? { observedApprovals: { ...state.observedApprovals, [id]: next } }
        : state
    }),
  reset: () => set((state) => ({ ...initialState, threadKey: state.threadKey + 1 })),
}))
