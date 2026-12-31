import { Can } from '@/components/can'
import { Button } from '@/components/ui/button'
import { m } from '@/paraglide/messages.js'
import { Download } from 'lucide-react'

export function UserExportButton({ onClick }: { onClick: () => void }) {
  return (
    <Can permission="export:create">
      <Button variant="outline" size="lg" onClick={onClick}>
        <Download className="size-4" />
        {m.transfer_export_button()}
      </Button>
    </Can>
  )
}
