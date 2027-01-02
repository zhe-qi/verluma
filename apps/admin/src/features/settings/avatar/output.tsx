import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import {
  Select,
  SelectContent,
  SelectTrigger,
  SelectValue,
  SelectItem,
} from '@/components/ui/select'
import { Slider } from '@/components/ui/slider'
import { m } from '@/paraglide/messages.js'
import { useEffect, useState } from 'react'

import { PROFILE_AVATAR_MAX_BYTES } from '@verluma/contract'

import type { Job, Transform } from './transform'

function download(blob: Blob) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = blob.type === 'image/png' ? 'avatar.png' : 'avatar.webp'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}

async function render(job: Job, signal: AbortSignal) {
  const src = await createImageBitmap(job.src)
  if (signal.aborted) {
    src.close()
    signal.throwIfAborted()
  }
  const worker = new Worker(new URL('./avatar.worker.ts', import.meta.url), { type: 'module' })
  try {
    return await new Promise<Blob>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      worker.onmessage = ({ data }: MessageEvent<Blob | null>) =>
        data ? resolve(data) : reject(Error('头像编码失败'))
      worker.onerror = reject
      worker.postMessage({ ...job, src }, [src])
    })
  } finally {
    worker.terminate()
  }
}

interface Props {
  src: ImageBitmap
  state: Transform
  close: () => void
  save: (file: Blob) => Promise<void>
  busy: boolean
}
export function AvatarOutput({ src, state, close, save, busy }: Props) {
  const [size, resize] = useState('512')
  const [lossless, setLossless] = useState(true)
  const [quality, setQuality] = useState(90)
  const [result, setResult] = useState<{ key: string; url: string; file: Blob } | null>(null)
  const [failed, fail] = useState(false)
  const [png, setPng] = useState(false)
  const key = size + '-' + (lossless ? 'lossless' : quality)
  useEffect(() => {
    const controller = new AbortController()
    let url: string | undefined
    fail(false)
    const timer = setTimeout(() => {
      void render(
        { src, state, size: Number(size), quality: lossless ? null : quality, png: false },
        controller.signal,
      )
        .then((file) => {
          if (controller.signal.aborted) {
            return
          }
          url = URL.createObjectURL(file)
          setResult({ key, url, file })
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            fail(true)
          }
        })
    }, 140)
    return () => {
      clearTimeout(timer)
      controller.abort()
      if (url) {
        URL.revokeObjectURL(url)
      }
      setResult(null)
    }
  }, [key, src, state, quality, size, lossless])
  const ready = result?.key === key ? result : null
  const tooLarge = !!ready && ready.file.size > PROFILE_AVATAR_MAX_BYTES
  async function savePng() {
    setPng(true)
    try {
      download(
        await render(
          { src, state, size: Number(size), quality: null, png: true },
          AbortSignal.timeout(30000),
        ),
      )
    } catch {
      fail(true)
    } finally {
      setPng(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !busy) {
          close()
        }
      }}
    >
      <DialogContent className="avatar-output max-h-[92dvh] overflow-auto sm:max-w-md">
        <DialogTitle>{m.avatar_output()}</DialogTitle>
        <DialogDescription>{m.avatar_desc()}</DialogDescription>
        <div className="flex items-center gap-4">
          <div className="bg-muted size-24 overflow-hidden rounded-full">
            {ready && <img src={ready.url} alt={m.avatar_preview()} />}
          </div>
          <div>
            <div className="text-muted-foreground">{m.avatar_file()} · WebP</div>
            <output aria-live="polite" className="text-lg font-medium tabular-nums">
              {ready
                ? (ready.file.size / 1024).toFixed(1) + ' KiB'
                : failed
                  ? m.avatar_failed()
                  : m.avatar_encoding()}
            </output>
          </div>
        </div>
        <fieldset disabled={busy} className="grid gap-4">
          <div className="flex items-center justify-between">
            {m.avatar_size()}
            <Select value={size} onValueChange={(v) => v && resize(v)}>
              <SelectTrigger aria-label={m.avatar_size()}>
                <SelectValue>
                  {size} × {size}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {['256', '512', '1024'].map((n) => (
                  <SelectItem key={n} value={n}>
                    {n} × {n}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-center justify-between">
            {m.avatar_quality()}
            <div className="bg-muted flex gap-1 rounded-lg p-1">
              {[true, false].map((v) => (
                <Button
                  key={String(v)}
                  variant={v === lossless ? 'outline' : 'ghost'}
                  aria-pressed={v === lossless}
                  onClick={() => setLossless(v)}
                >
                  {v ? m.avatar_lossless() : m.avatar_custom()}
                </Button>
              ))}
            </div>
          </div>
          {!lossless && (
            <div className="flex items-center gap-4">
              <Slider
                aria-label={m.avatar_quality()}
                min={1}
                max={100}
                value={quality}
                onValueChange={(v) => setQuality(Number(v))}
                className="flex-1 py-2"
              />
              <output className="w-8 tabular-nums">{quality}</output>
            </div>
          )}
        </fieldset>
        {tooLarge && (
          <p role="alert" className="text-destructive">
            {m.avatar_large()}
          </p>
        )}
        <DialogFooter>
          <Button variant="ghost" disabled={busy || png} onClick={() => void savePng()}>
            {m.avatar_png()}
          </Button>
          <Button
            variant="outline"
            disabled={!ready || busy}
            onClick={() => ready && download(ready.file)}
          >
            {m.avatar_download()} WebP
          </Button>
          <Button
            disabled={!ready || tooLarge || busy}
            onClick={() => ready && void save(ready.file)}
          >
            {m.settings_save()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
