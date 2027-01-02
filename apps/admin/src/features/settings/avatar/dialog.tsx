import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogTitle,
  DialogDescription,
  DialogContent,
  DialogFooter,
} from '@/components/ui/dialog'
import { useLayout } from '@/context/layout-provider'
import { m } from '@/paraglide/messages.js'
import type { AdminAuthProfile } from '@/stores/auth-store'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'

import { Editor } from './editor'
import { saveAvatar } from './save'

export default function AvatarDialog({
  profile,
  close,
}: {
  profile: AdminAuthProfile
  close: () => void
}) {
  const { settingsModalStyle } = useLayout()
  const client = useQueryClient()
  const [restoring, restore] = useState(false)
  const [photo, setPhoto] = useState<{ src: ImageBitmap; id: number }>()
  const [error, setError] = useState(false)
  const file = useRef<HTMLInputElement>(null)
  const version = useRef(0)
  async function load(blob: Promise<Blob> | Blob) {
    const id = ++version.current
    try {
      const input = await blob
      if (!/^image\/(png|jpeg|webp|avif)$/.test(input.type) || input.size > 32 * 1024 * 1024) {
        throw Error('图片格式或大小不符合要求')
      }
      const src = await createImageBitmap(input)
      if (id !== version.current) {
        src.close()
        return
      }
      if (src.width * src.height > 48000000) {
        src.close()
        throw Error('图片像素过多')
      }
      setPhoto({ src, id })
      setError(false)
    } catch {
      if (id === version.current) {
        setError(true)
      }
    }
  }
  useEffect(() => {
    void load(fetch(profile.image || '/images/avatar.jpg').then((r) => r.blob()))
    return () => {
      version.current++
    }
  }, [profile.image])
  useEffect(() => () => photo?.src.close(), [photo])
  function save(blob: Blob | null) {
    close()
    void saveAvatar(client, profile.id, blob)
  }
  const pick = () => file.current?.click()
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v) {
          close()
        }
      }}
    >
      <DialogContent
        data-settings-style={settingsModalStyle}
        className="lg-subdialog max-h-[94dvh] overflow-y-auto sm:max-w-[780px]"
        onPaste={(e) => {
          const img = e.clipboardData.files.item(0)
          if (img && !restoring) {
            e.preventDefault()
            void load(img)
          }
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault()
          const img = e.dataTransfer.files.item(0)
          if (img && !restoring) {
            void load(img)
          }
        }}
      >
        <DialogTitle>{m.avatar_edit()}</DialogTitle>
        <DialogDescription className="sr-only">{m.avatar_local()}</DialogDescription>
        <input
          ref={file}
          hidden
          type="file"
          accept="image/jpeg,image/png,image/webp,image/avif"
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) {
              void load(f)
            }
            e.target.value = ''
          }}
        />
        {error && (
          <p role="alert" className="text-destructive">
            {m.avatar_invalid()}
          </p>
        )}
        {photo ? (
          <Editor
            key={photo.id}
            src={photo.src}
            pick={pick}
            save={save}
            restore={profile.image ? () => restore(true) : undefined}
          />
        ) : (
          <Button onClick={pick}>{m.avatar_pick()}</Button>
        )}
        {restoring && (
          <Dialog open onOpenChange={restore}>
            <DialogContent>
              <DialogTitle>{m.avatar_restore()}</DialogTitle>
              <DialogDescription>{m.avatar_restore_hint()}</DialogDescription>
              <DialogFooter>
                <Button variant="outline" onClick={() => restore(false)}>
                  {m.common_cancel()}
                </Button>
                <Button onClick={() => save(null)}>{m.settings_save()}</Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        )}
      </DialogContent>
    </Dialog>
  )
}
