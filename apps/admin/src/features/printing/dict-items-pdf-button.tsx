import { buildApiUrl } from '@/lib/api-base'
import { fetchRpc } from '@/lib/api-fetch'
import { m } from '@/paraglide/messages.js'

import { DICT_ITEMS_PDF_LIMIT, DictItemsPdfInputSchema } from '@verluma/contract'

import { PdfPreviewButton } from './pdf-preview-button'

export function DictItemsPdfButton({ dictTypeId, count }: { dictTypeId: string; count: number }) {
  const tooMany = count > DICT_ITEMS_PDF_LIMIT
  const scope = tooMany
    ? m.printing_dict_limit({ count, limit: DICT_ITEMS_PDF_LIMIT })
    : m.printing_dict_scope({ count })
  return (
    <div className="mb-3 flex items-center justify-between gap-3">
      <p className="text-muted-foreground text-xs tabular-nums">{scope}</p>
      <PdfPreviewButton
        disabled={tooMany}
        title={m.printing_dict_title()}
        description={m.printing_dict_description()}
        filename="dict-items.pdf"
        request={(signal) =>
          fetchRpc(buildApiUrl('/api/admin/printing/dict-items/pdf'), {
            method: 'POST',
            signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(DictItemsPdfInputSchema.parse({ dictTypeId })),
          })
        }
      />
    </div>
  )
}
