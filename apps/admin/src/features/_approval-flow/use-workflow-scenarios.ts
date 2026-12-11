import { useState } from 'react'

import { MAX_SCENARIOS, readSavedScenarios, type SavedScenario } from './workflow-run'

type StorageStatus = 'ready' | 'readFailed' | 'writeFailed'

export function useWorkflowScenarios(userId: string, enabled: boolean) {
  const key = `verluma:approval-flow:scenarios:${userId}`
  const [saved, setSaved] = useState<SavedScenario[] | undefined>(() => {
    if (!enabled) {
      return []
    }
    try {
      const raw = localStorage.getItem(key)
      return raw === null ? [] : readSavedScenarios(JSON.parse(raw))
    } catch {
      return undefined
    }
  })
  const [status, setStatus] = useState<StorageStatus>(saved ? 'ready' : 'readFailed')
  const scenarios = saved ?? []

  function persist(next: SavedScenario[]) {
    try {
      localStorage.setItem(key, JSON.stringify(next))
      setSaved(next)
      setStatus('ready')
      return true
    } catch {
      setStatus('writeFailed')
      return false
    }
  }

  return {
    scenarios,
    status,
    save: (scenario: SavedScenario) =>
      scenarios.length < MAX_SCENARIOS && persist([...scenarios, scenario]),
    remove: (id: string) => persist(scenarios.filter((scenario) => scenario.id !== id)),
  }
}
