import { prefetchDashboardPage } from '@/lib/route-prefetch'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/dashboard')({
  loader: ({ context }) => {
    void prefetchDashboardPage(context.queryClient)
  },
})
