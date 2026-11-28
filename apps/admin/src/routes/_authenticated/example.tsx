import { ExampleCrudPage } from '@/features/_example'
import { prefetchDictsPage } from '@/lib/route-prefetch'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/example')({
  loader: ({ context }) => {
    void prefetchDictsPage(context.queryClient)
  },
  component: ExampleCrudPage,
})
