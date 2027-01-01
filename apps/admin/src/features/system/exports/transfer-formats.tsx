import { evaluateUserPermission } from '@/components/can'
import { Button } from '@/components/ui/button'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'

import type { ExportFileFormat } from '@verluma/contract'

export function useTransferFormats(kind: 'exports' | 'imports') {
  const user = useAuthStore((state) => state.auth.user)
  const enabled = evaluateUserPermission(
    user,
    kind === 'imports' ? ['import:create', 'user:write'] : ['export:create', 'export:read'],
    'all',
  )
  const query = useQuery({
    ...orpc[kind].formats.queryOptions(),
    enabled,
    staleTime: 0,
    retry: false,
    refetchInterval: 30_000,
  })
  const formats = enabled && query.isSuccess ? query.data.formats : []
  const reason =
    !enabled || formats.length
      ? undefined
      : query.isPending
        ? m.common_loading()
        : query.isError
          ? m.transfer_formats_failed()
          : m.transfer_formats_unavailable()
  return { formats, reason, refresh: query.refetch, refreshing: query.isFetching }
}

export function useExportFormat() {
  const availability = useTransferFormats('exports')
  const [selection, setSelection] = useState<ExportFileFormat>()
  const { formats } = availability
  const format = selection
    ? formats.find((value) => value === selection)
    : formats.includes('xlsx')
      ? 'xlsx'
      : formats.at(0)
  return {
    ...availability,
    format,
    setSelection,
    reason:
      availability.reason ??
      (selection && !format && formats.length ? m.transfer_format_changed() : undefined),
  }
}

export function FormatNotice({
  availability,
  blocked = false,
}: {
  availability: ReturnType<typeof useTransferFormats>
  blocked?: boolean
}) {
  const reason = availability.reason ?? (blocked ? m.transfer_format_paused() : undefined)
  if (!reason) {
    return null
  }
  return (
    <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-sm" role="status">
      <span>{reason}</span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={availability.refreshing}
        onClick={() => void availability.refresh()}
      >
        {m.common_retry()}
      </Button>
    </div>
  )
}
