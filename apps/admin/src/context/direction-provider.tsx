import { getStoredValue } from '@/lib/storage'
import { DirectionProvider as BaseDirectionProvider } from '@base-ui/react/direction-provider'
import { useEffect, useState } from 'react'

export function DirectionProvider({ children }: { children: React.ReactNode }) {
  const [dir] = useState<'ltr' | 'rtl'>(() => (getStoredValue('dir') === 'rtl' ? 'rtl' : 'ltr'))

  useEffect(() => {
    document.documentElement.dir = dir
  }, [dir])

  return <BaseDirectionProvider direction={dir}>{children}</BaseDirectionProvider>
}
