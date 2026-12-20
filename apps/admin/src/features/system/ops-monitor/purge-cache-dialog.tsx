import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Combobox } from '@/components/ui/combobox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { applyServerError } from '@/lib/error-handler'
import { orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { toast } from 'sonner'

import {
  OPS_PURGEABLE_PREFIXES,
  PurgeCacheByPrefixInputSchema,
  type OpsPurgeablePrefix,
} from '@verluma/contract'

import { PURGE_PREFIX_DESCRIPTIONS, PURGE_PREFIX_LABELS } from './ops-meta'

interface PurgeCacheDialogProps {
  readonly cacheOnly?: boolean
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onPurged: () => void
}

function getPurgePrefixOptions(cacheOnly = false): readonly {
  value: OpsPurgeablePrefix
  label: string
  description: string
}[] {
  return OPS_PURGEABLE_PREFIXES.filter((p) => !cacheOnly || p === 'cache:').map((prefix) => ({
    value: prefix,
    label: m.ops_purge_option({ label: PURGE_PREFIX_LABELS[prefix](), prefix }),
    description: PURGE_PREFIX_DESCRIPTIONS[prefix](),
  }))
}

/**
 * 按受控前缀清理缓存弹窗：仅允许白名单前缀，可选精确单键与单次上限，并要求二次确认。
 */
export function PurgeCacheDialog({
  cacheOnly,
  open,
  onOpenChange,
  onPurged,
}: PurgeCacheDialogProps) {
  const [prefix, setPrefix] = useState<OpsPurgeablePrefix>('cache:')
  const [exactKey, setExactKey] = useState('')
  const [maxKeys, setMaxKeys] = useState('500')
  const [confirmed, setConfirmed] = useState(false)

  const purgeMutation = useMutation({
    mutationFn: (input: Parameters<typeof orpcClient.ops.purgeCacheByPrefix>[0]) =>
      orpcClient.ops.purgeCacheByPrefix(input),
    onSuccess: (result) => {
      toast.success(
        result.truncated
          ? m.ops_purge_toast_truncated({ count: result.deletedCount })
          : m.ops_purge_toast_done({ count: result.deletedCount }),
      )
      resetForm()
      onOpenChange(false)
      onPurged()
    },
    onError: (error) => applyServerError(error),
  })

  const trimmedExactKey = exactKey.trim()
  const maxKeysNumber = Number(maxKeys)
  const parsed = PurgeCacheByPrefixInputSchema.safeParse({
    prefix,
    exactKey: trimmedExactKey.length > 0 ? trimmedExactKey : undefined,
    maxKeys: maxKeysNumber,
  })
  const maxKeysError =
    Number.isInteger(maxKeysNumber) && maxKeysNumber >= 1 && maxKeysNumber <= 5000
      ? null
      : m.ops_purge_max_error()
  const exactKeyError =
    trimmedExactKey.length > 0 && !trimmedExactKey.startsWith(prefix)
      ? m.ops_purge_exact_error()
      : null
  const issue = parsed.success ? undefined : parsed.error.issues[0]
  const issueMessage =
    maxKeysError ??
    exactKeyError ??
    (parsed.success
      ? null
      : ((issue?.code === 'invalid_format' && issue.path[0] === 'exactKey'
          ? m.validation_purge_exact_key_format()
          : issue?.message) ?? m.ops_purge_invalid()))
  const canSubmit = confirmed && parsed.success && maxKeysError === null && exactKeyError === null

  function resetForm() {
    setPrefix('cache:')
    setExactKey('')
    setMaxKeys('500')
    setConfirmed(false)
  }

  function handleOpenChange(nextOpen: boolean) {
    if (purgeMutation.isPending) {
      return
    }
    if (!nextOpen) {
      resetForm()
    }
    onOpenChange(nextOpen)
  }

  function handleSubmit() {
    if (!parsed.success || maxKeysError !== null || exactKeyError !== null) {
      return
    }
    purgeMutation.mutate(parsed.data)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent initialFocus={false} className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{m.ops_purge_title()}</DialogTitle>
          <DialogDescription>{m.ops_purge_desc()}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label>{m.ops_purge_prefix_label()}</Label>
            <Combobox
              value={prefix}
              onValueChange={(value) => setPrefix(value as OpsPurgeablePrefix)}
              options={getPurgePrefixOptions(cacheOnly)}
              aria-label={m.ops_purge_prefix_aria()}
              className="w-full"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="ops-purge-exact-key">{m.ops_purge_exact_label()}</Label>
            <Input
              id="ops-purge-exact-key"
              value={exactKey}
              onChange={(event) => setExactKey(event.target.value)}
              placeholder={m.ops_purge_exact_placeholder({ prefix })}
              className="font-mono text-xs"
            />
            <p className="text-muted-foreground text-xs">{m.ops_purge_exact_hint({ prefix })}</p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="ops-purge-max-keys">{m.ops_purge_max_label()}</Label>
            <Input
              id="ops-purge-max-keys"
              type="number"
              min={1}
              max={5000}
              value={maxKeys}
              onChange={(event) => setMaxKeys(event.target.value)}
              className="tabular-nums"
            />
            <p className="text-muted-foreground text-xs">{m.ops_purge_max_hint()}</p>
          </div>

          {issueMessage ? <p className="text-destructive text-xs">{issueMessage}</p> : null}

          <label className="border-border/60 bg-muted/30 flex cursor-pointer items-start gap-2 rounded-lg border p-3 text-xs">
            <Checkbox
              className="mt-0.5"
              checked={confirmed}
              onCheckedChange={(checked) => setConfirmed(checked === true)}
            />
            <span>{m.ops_purge_confirm_checkbox()}</span>
          </label>
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            disabled={purgeMutation.isPending}
            onClick={() => handleOpenChange(false)}
          >
            {m.common_cancel()}
          </Button>
          <Button
            variant="destructive"
            disabled={!canSubmit || purgeMutation.isPending}
            onClick={handleSubmit}
          >
            {purgeMutation.isPending ? m.ops_purge_pending() : m.ops_purge_submit()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
