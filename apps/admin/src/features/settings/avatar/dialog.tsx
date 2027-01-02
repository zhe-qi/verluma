import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogTitle,
  DialogDescription,
  DialogContent,
  DialogFooter,
} from '@/components/ui/dialog'
import { useLayout } from '@/context/layout-provider'
import { useRefreshAuthProfile } from '@/lib/auth-profile'
import { applyServerError } from '@/lib/error-handler'
import { orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useAuthStore, type AdminAuthProfile } from '@/stores/auth-store'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

import { Editor } from './editor'

export default function AvatarDialog({
  profile,
  close,
}: {
  profile: AdminAuthProfile
  close: () => void
}) {
  const { settingsModalStyle } = useLayout()
  const [busy, wait] = useState(false)
  const [restoring, restore] = useState(false)
  const [photo, setPhoto] = useState<{ src: ImageBitmap; id: number }>()
  const [error, setError] = useState(false)
  const file = useRef<HTMLInputElement>(null)
  const version = useRef(0)
  const { refreshProfile, needsRetry } = useRefreshAuthProfile(() => {
    toast.success(m.settings_profile_updated())
    close()
  })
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
    void load(fetch(profile.avatarUrl || '/images/avatar.jpg').then((r) => r.blob()))
    return () => {
      version.current++
    }
  }, [profile.avatarUrl])
  useEffect(() => () => photo?.src.close(), [photo])
  async function save(blob: Blob | null) {
    wait(true)
    try {
      const avatarWebp = blob ? new File([blob], 'avatar.webp', { type: 'image/webp' }) : null
      if (useAuthStore.getState().auth.user?.id !== profile.id) {
        return
      }
      await orpcClient.auth.updateProfile({ avatarWebp })
      await refreshProfile()
    } catch (e) {
      applyServerError(e)
    } finally {
      wait(false)
    }
  }
  const pick = () => file.current?.click()
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !busy) {
          close()
        }
      }}
    >
      <DialogContent
        data-settings-style={settingsModalStyle}
        className="lg-subdialog max-h-[94dvh] overflow-y-auto sm:max-w-[780px]"
        onPaste={(e) => {
          const img = e.clipboardData.files.item(0)
          if (img && !busy && !restoring && !needsRetry) {
            e.preventDefault()
            void load(img)
          }
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault()
          const img = e.dataTransfer.files.item(0)
          if (img && !busy && !restoring && !needsRetry) {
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
        {needsRetry ? (
          <Button onClick={() => void refreshProfile()}>{m.settings_retry()}</Button>
        ) : photo ? (
          <Editor
            key={photo.id}
            src={photo.src}
            pick={pick}
            save={save}
            busy={busy}
            restore={profile.avatarUrl ? () => restore(true) : undefined}
          />
        ) : (
          <Button onClick={pick}>{m.avatar_pick()}</Button>
        )}
        {restoring && (
          <Dialog
            open
            onOpenChange={(v) => {
              if (!busy) {
                restore(v)
              }
            }}
          >
            <DialogContent>
              <DialogTitle>{m.avatar_restore()}</DialogTitle>
              <DialogDescription>{m.avatar_restore_hint()}</DialogDescription>
              <DialogFooter>
                <Button variant="outline" disabled={busy} onClick={() => restore(false)}>
                  {m.common_cancel()}
                </Button>
                <Button disabled={busy} onClick={() => void save(null)}>
                  {m.settings_save()}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        )}
      </DialogContent>
    </Dialog>
  )
}
