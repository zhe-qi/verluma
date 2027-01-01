import { requireContextLibraryAccess } from '@/features/context-engine/access'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/context-engine')({
  staticData: { activeOnly: true },
  beforeLoad: requireContextLibraryAccess,
})
