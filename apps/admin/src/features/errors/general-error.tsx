import { Button } from '@/components/ui/button'
import { extractServerError, getResponseErrorStatus, RpcNetworkError } from '@/lib/error-handler'
import { m } from '@/paraglide/messages.js'
import { useQueryErrorResetBoundary } from '@tanstack/react-query'
import { Link, useRouter, type ErrorComponentProps } from '@tanstack/react-router'

import { ForbiddenError } from './forbidden'
import { NotFoundError } from './not-found-error'
import { UnauthorisedError } from './unauthorized-error'

interface ErrorPageProps {
  readonly title: string
  readonly status?: number
  readonly description?: string
  readonly traceId?: string
  readonly onRetry?: () => void
}

export function RouteError({ error }: ErrorComponentProps) {
  const router = useRouter()
  const queryErrors = useQueryErrorResetBoundary()

  function retry() {
    queryErrors.reset()
    void router.invalidate()
  }

  const status = getResponseErrorStatus(error)
  switch (status) {
    case 401:
      return <UnauthorisedError />
    case 403:
      return <ForbiddenError />
    case 404:
      return <NotFoundError />
    case 500:
      return <GeneralError traceId={extractServerError(error).traceId} onRetry={retry} />
    case 502:
      return <ErrorPage title={m.error_gateway()} onRetry={retry} />
    case 503:
      return <ErrorPage title={m.error_unavailable()} onRetry={retry} />
    case 504:
      return <ErrorPage title={m.error_timeout()} onRetry={retry} />
  }

  if (error instanceof RpcNetworkError) {
    return (
      <ErrorPage
        title={m.error_page_network()}
        description={m.error_page_network_description()}
        onRetry={retry}
      />
    )
  }
  if (status !== undefined) {
    return status < 500 ? (
      <ErrorPage title={m.error_page_request_rejected()} />
    ) : (
      <ErrorPage title={m.error_request()} onRetry={retry} />
    )
  }
  return <ErrorPage title={m.error_page_unexpected()} onRetry={retry} />
}

export function GeneralError({
  traceId,
  onRetry,
}: Pick<ErrorPageProps, 'traceId' | 'onRetry'> = {}) {
  return (
    <ErrorPage
      status={500}
      title={m.error_page_server_error()}
      description={m.error_page_server_error_description()}
      traceId={traceId}
      onRetry={onRetry}
    />
  )
}

function ErrorPage({ title, status, description, traceId, onRetry }: ErrorPageProps) {
  const { history } = useRouter()

  return (
    <div className="flex min-h-svh w-full flex-col items-center justify-center gap-2 px-4 text-center">
      {status ? (
        <>
          <h1 className="text-[7rem] leading-tight font-bold tabular-nums">{status}</h1>
          <span className="font-medium">{title}</span>
        </>
      ) : (
        <h1 className="font-medium">{title}</h1>
      )}
      {description && <p className="text-muted-foreground text-sm">{description}</p>}
      {traceId && <p className="text-muted-foreground text-sm">{m.error_trace({ traceId })}</p>}
      <div className="mt-6 flex flex-wrap justify-center gap-4">
        {onRetry && <Button onClick={onRetry}>{m.error_page_retry()}</Button>}
        <Button variant="outline" onClick={() => history.go(-1)}>
          {m.error_page_back()}
        </Button>
        <Button nativeButton={false} render={<Link to="/" preload={false} />}>
          {m.error_page_home()}
        </Button>
      </div>
    </div>
  )
}
