import { NavigationProgress } from '@/components/navigation-progress'
import { Toaster } from '@/components/ui/sonner'
import { RouteError } from '@/features/errors/general-error'
import { NotFoundError } from '@/features/errors/not-found-error'
import { useSiteName } from '@/lib/startup-config'
import { type QueryClient } from '@tanstack/react-query'
import { createRootRouteWithContext, Outlet } from '@tanstack/react-router'
import { TanStackRouterDevtools } from '@tanstack/react-router-devtools'
import { useEffect } from 'react'

export const Route = createRootRouteWithContext<{
  queryClient: QueryClient
}>()({
  component: function RootLayout() {
    const siteName = useSiteName()
    useEffect(() => {
      document.title = siteName
    }, [siteName])

    return (
      <>
        <NavigationProgress />
        <Outlet />
        <Toaster duration={5000} />
        {import.meta.env.MODE === 'development' && (
          <div className="hidden md:block">
            <TanStackRouterDevtools position="bottom-right" />
          </div>
        )}
      </>
    )
  },
  notFoundComponent: NotFoundError,
  errorComponent: RouteError,
})
