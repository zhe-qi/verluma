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
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onPurged: () => void
}

const PURGE_PREFIX_OPTIONS = OPS_PURGEABLE_PREFIXES.map((prefix) => ({
  value: prefix,
  label: `${PURGE_PREFIX_LABELS[prefix]}（${prefix}）`,
  description: PURGE_PREFIX_DESCRIPTIONS[prefix],
}))

/**
 * 按受控前缀清理缓存弹窗：仅允许白名单前缀，可选精确单键与单次上限，并要求二次确认。
 */
export function PurgeCacheDialog({ open, onOpenChange, onPurged }: PurgeCacheDialogProps) {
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
          ? `已清理 ${result.deletedCount} 个缓存键（已达单次上限，存在截断）`
          : `已清理 ${result.deletedCount} 个缓存键`,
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
      : '单次最大清理上限需为 1~5000 的整数'
  const exactKeyError =
    trimmedExactKey.length > 0 && !trimmedExactKey.startsWith(prefix)
      ? '精确键名必须以所选前缀开头'
      : null
  const issueMessage =
    maxKeysError ??
    exactKeyError ??
    (parsed.success ? null : (parsed.error.issues[0]?.message ?? '清理参数不合法'))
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
          <DialogTitle>按前缀受控清理缓存</DialogTitle>
          <DialogDescription>
            仅允许清理受控白名单前缀，严禁清理全局权限版本号 authz:ver；操作可重复执行，请谨慎确认。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label>清理前缀</Label>
            <Combobox
              value={prefix}
              onValueChange={(value) => setPrefix(value as OpsPurgeablePrefix)}
              options={PURGE_PREFIX_OPTIONS}
              aria-label="选择清理前缀"
              className="w-full"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="ops-purge-exact-key">精确键名（可选）</Label>
            <Input
              id="ops-purge-exact-key"
              value={exactKey}
              onChange={(event) => setExactKey(event.target.value)}
              placeholder={`留空则按前缀清理，例如 ${prefix}some-key`}
              className="font-mono text-xs"
            />
            <p className="text-muted-foreground text-xs">
              填写后仅清理该单个键，必须以所选前缀「{prefix}」开头。
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="ops-purge-max-keys">单次最大清理上限</Label>
            <Input
              id="ops-purge-max-keys"
              type="number"
              min={1}
              max={5000}
              value={maxKeys}
              onChange={(event) => setMaxKeys(event.target.value)}
              className="tabular-nums"
            />
            <p className="text-muted-foreground text-xs">
              范围 1~5000，默认 500；超出上限时会标记截断。
            </p>
          </div>

          {issueMessage ? <p className="text-destructive text-xs">{issueMessage}</p> : null}

          <label className="border-border/60 bg-muted/30 flex cursor-pointer items-start gap-2 rounded-lg border p-3 text-xs">
            <Checkbox
              className="mt-0.5"
              checked={confirmed}
              onCheckedChange={(checked) => setConfirmed(checked === true)}
            />
            <span>我已确认仅清理受控白名单前缀，理解清理后相关缓存需要重新回源或重新求值。</span>
          </label>
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            disabled={purgeMutation.isPending}
            onClick={() => handleOpenChange(false)}
          >
            取消
          </Button>
          <Button
            variant="destructive"
            disabled={!canSubmit || purgeMutation.isPending}
            onClick={handleSubmit}
          >
            {purgeMutation.isPending ? '清理中…' : '确认清理'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
