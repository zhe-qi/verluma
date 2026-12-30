import { prefetchDashboardPage } from '@/app/routing/route-prefetch'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/dashboard')({
  loader: ({ context }) => context.prefetch(prefetchDashboardPage),
})
