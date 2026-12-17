import { useEffect, useState } from 'react'

export function useRowHighlight() {
  const [target, setTarget] = useState<{ id: string }>()
  useEffect(() => {
    if (!target) {
      return
    }
    const timer = window.setTimeout(() => setTarget(undefined), 2200)
    return () => window.clearTimeout(timer)
  }, [target])

  return {
    flashRow: (id: string) => setTarget({ id }),
    highlight: (id: string) =>
      target?.id === id
        ? 'bg-muted [&>td:first-child]:shadow-[inset_3px_0_var(--primary)] [&>td:last-child]:bg-muted'
        : undefined,
  }
}
