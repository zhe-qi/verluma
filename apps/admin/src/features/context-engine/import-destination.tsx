import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { ORPCError } from '@orpc/client'
import { useRef, useState } from 'react'

import { ContextCreateDocumentInputSchema } from '@verluma/contract'

import { CollectionPicker } from './collection-picker'

export interface Destination {
  documentId: string
  title?: string
  collectionId?: string
  collectionName?: string
}

export function useImportDestination(target: Destination) {
  const [collectionId, setCollectionId] = useState(target.collectionId ?? '')
  const [label, setLabel] = useState(target.collectionName)
  const [collectionName, setCollectionName] = useState('')
  const [creating, setCreating] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const [created, setCreated] = useState(false)
  const [unknown, setUnknown] = useState(false)
  const pending = useRef<Promise<string> | null>(null)
  const input = ContextCreateDocumentInputSchema.safeParse(
    creating ? { collectionName } : { collectionId },
  )
  const ready = !!target.documentId || (confirmed && input.success && !unknown)

  function resolveDocument() {
    if (target.documentId) {
      return Promise.resolve(target.documentId)
    }
    if (!ready || !input.success) {
      return
    }
    // 建档没有请求键。后续上传或提交失败时继续沿用首次建档的回执。
    pending.current ??= orpcClient.contextEngine.createDocument(input.data).then(
      (receipt) => {
        setCreated(true)
        return receipt.documentId
      },
      (error: unknown) => {
        if (
          error instanceof ORPCError &&
          [
            'UNPROCESSABLE_ENTITY',
            'OPTIMISTIC_LOCK_CONFLICT',
            'BAD_REQUEST',
            'FORBIDDEN',
            'UNAUTHORIZED',
          ].includes(error.code)
        ) {
          pending.current = null
        } else {
          setUnknown(true)
        }
        throw error
      },
    )
    return pending.current
  }

  function fields(busy: boolean) {
    const locked = busy || created || unknown
    return (
      <div className="grid min-w-0 gap-2">
        <Label>
          <Switch
            checked={creating}
            disabled={locked}
            onCheckedChange={(value) => {
              setCreating(value)
              setConfirmed(false)
            }}
          />
          {m.context_engine_new_collection()}
        </Label>
        {creating ? (
          <Label className="grid gap-2">
            {m.context_engine_collection_name()}
            <Input
              required
              maxLength={200}
              disabled={locked}
              value={collectionName}
              onChange={(event) => {
                setCollectionName(event.target.value)
                setConfirmed(false)
              }}
            />
          </Label>
        ) : (
          <CollectionPicker
            label={label}
            disabled={locked}
            value={collectionId}
            onChange={(id, name) => {
              setLabel(name)
              setCollectionId(id)
              setConfirmed(false)
            }}
          />
        )}
        <p className="text-muted-foreground text-xs">
          {creating ? m.context_engine_audience() : m.context_engine_scope_note()}
        </p>
        <Label>
          <Checkbox
            checked={confirmed}
            disabled={locked || !input.success}
            onCheckedChange={setConfirmed}
          />
          {m.context_engine_confirm_scope()}
        </Label>
        {unknown && (
          <p role="alert" className="text-destructive text-sm">
            {m.context_engine_create_unknown()}
          </p>
        )}
        {created && !busy && (
          <p role="status" className="text-sm">
            {m.context_engine_created_retry()}
          </p>
        )}
      </div>
    )
  }
  return { ready, resolveDocument, fields, refresh: created || unknown }
}

export function SelectedDocument({ target }: { target: Destination & { revisionId?: string } }) {
  return (
    <p className="text-muted-foreground text-sm wrap-anywhere">
      {m.context_engine_current_document()} · {target.title || target.documentId}
      {target.revisionId && (
        <span className="block">
          {m.context_engine_revision()} · {target.revisionId}
        </span>
      )}
    </p>
  )
}
