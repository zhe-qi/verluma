import { Can } from '@/components/can'
import { Button } from '@/components/ui/button'
import { m } from '@/paraglide/messages.js'
import { Download } from 'lucide-react'

import { useTransferFormats } from './transfer-formats'

export function UserExportButton({ onClick }: { onClick: () => void }) {
  const { reason } = useTransferFormats('exports')
  return (
    <Can permission="export:create">
      <Button
        variant="outline"
        size="lg"
        disabled={Boolean(reason)}
        title={reason}
        aria-description={reason}
        onClick={onClick}
      >
        <Download className="size-4" />
        {m.transfer_export_button()}
      </Button>
    </Can>
  )
}
