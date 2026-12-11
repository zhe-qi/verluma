import { useEffect, useReducer, useState } from 'react'

import { exampleWorkflow, readWorkflow, type Workflow } from './workflow'

const HISTORY_LIMIT = 50

interface History {
  past: Workflow[]
  workflow: Workflow
  future: Workflow[]
}

type Action =
  | { type: 'edit'; update: (workflow: Workflow) => Workflow }
  | { type: 'undo' }
  | { type: 'redo' }

function updateHistory(state: History, action: Action): History {
  const { past, workflow, future } = state
  switch (action.type) {
    case 'edit': {
      const next = action.update(workflow)
      return next === workflow
        ? state
        : { past: [...past.slice(1 - HISTORY_LIMIT), workflow], workflow: next, future: [] }
    }
    case 'undo': {
      const previous = past.at(-1)
      return previous
        ? { past: past.slice(0, -1), workflow: previous, future: [workflow, ...future] }
        : state
    }
    case 'redo': {
      const next = future.at(0)
      return next ? { past: [...past, workflow], workflow: next, future: future.slice(1) } : state
    }
  }
}

const unreadableDraft = { workflow: exampleWorkflow, status: 'loadFailed' } as const

function loadDraft(key: string) {
  try {
    const raw = localStorage.getItem(key)
    if (raw === null) {
      return { workflow: exampleWorkflow, status: 'example' } as const
    }
    const draft = readWorkflow(JSON.parse(raw))
    return draft ? ({ workflow: draft, status: 'saved' } as const) : unreadableDraft
  } catch {
    return unreadableDraft
  }
}

type DraftStatus = ReturnType<typeof loadDraft>['status'] | 'saveFailed'

export function useWorkflowDraft(userId: string, serverDraft?: Workflow) {
  const key = `verluma:approval-flow:${userId}`
  const [initial] = useState(() =>
    serverDraft ? { workflow: serverDraft, status: 'example' as const } : loadDraft(key),
  )
  const [{ past, workflow, future }, dispatch] = useReducer(updateHistory, {
    past: [],
    workflow: initial.workflow,
    future: [],
  })
  const [status, setStatus] = useState<DraftStatus>(initial.status)
  const hasEdits = past.length > 0 || future.length > 0

  useEffect(() => {
    if (hasEdits && !serverDraft) {
      try {
        localStorage.setItem(key, JSON.stringify(workflow))
        setStatus('saved')
      } catch {
        setStatus('saveFailed')
      }
    }
  }, [hasEdits, key, serverDraft, workflow])

  return {
    workflow,
    status,
    canUndo: past.length > 0,
    canRedo: future.length > 0,
    edit: (update: (workflow: Workflow) => Workflow) => dispatch({ type: 'edit', update }),
    undo: () => dispatch({ type: 'undo' }),
    redo: () => dispatch({ type: 'redo' }),
  }
}
