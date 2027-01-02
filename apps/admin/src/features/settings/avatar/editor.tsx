import './editor.css'

import { Avatar } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import { Slider } from '@/components/ui/slider'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import {
  Columns2,
  Crop,
  FlipHorizontal2,
  FlipVertical2,
  ImagePlus,
  Redo2,
  RotateCcw,
  RotateCw,
  SlidersHorizontal,
  Undo2,
  ZoomIn,
  ZoomOut,
  type LucideIcon,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { gestures } from './gestures'
import { AvatarOutput } from './output'
import { createPreview, drawCanvas } from './preview'
import { bounds, clamp, initial, type Transform } from './transform'

function Tool({
  label,
  icon: Icon,
  disabled,
  action,
}: {
  label: string
  icon: LucideIcon
  disabled: boolean
  action: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            aria-label={label}
            disabled={disabled}
            onClick={action}
          />
        }
      >
        <Icon />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

interface Props {
  src: ImageBitmap
  pick: () => void
  restore?: () => void
  save: (file: Blob) => Promise<void>
  busy: boolean
}

export function Editor({ src, pick, restore, save, busy }: Props) {
  const [s, set] = useState(initial)
  const [adjust, showAdjust] = useState(false)
  const [compare, hold] = useState(false)
  const [output, showOutput] = useState(false)
  const stage = useRef<HTMLDivElement>(null)
  const previews = useRef<HTMLDivElement>(null)
  const fallback = useRef<HTMLCanvasElement>(null)
  const accelerated = useRef<HTMLCanvasElement>(null)
  const [gpu, setGpu] = useState<Awaited<ReturnType<typeof createPreview>>>()
  const history = useRef({
    past: [] as Transform[],
    future: [] as Transform[],
    group: '',
    state: initial,
  })
  const h = history.current
  function end() {
    h.group = ''
  }
  function change(next: Transform, group = '') {
    const value = bounds(src, next)
    if (!group || group !== h.group) {
      h.past.push(h.state)
      if (h.past.length > 60) {
        h.past.shift()
      }
      h.future = []
    }
    h.group = group
    h.state = value
    set(value)
  }
  function travel(from: Transform[], to: Transform[]) {
    const next = from.pop()
    if (!next) {
      return
    }
    end()
    to.push(h.state)
    h.state = next
    set(next)
  }
  function turn(d: number) {
    change({ ...s, r: (s.r + d + 4) % 4, x: -d * s.y, y: d * s.x })
  }
  function flip(vertical: boolean) {
    change({
      ...s,
      r: (4 - s.r + (vertical ? 2 : 0)) % 4,
      f: -s.f,
      x: vertical ? s.x : -s.x,
      y: vertical ? -s.y : s.y,
    })
  }
  useEffect(() => {
    const view = accelerated.current
    if (!view) {
      return
    }
    let closed = false
    let device: Awaited<ReturnType<typeof createPreview>>
    void createPreview(view, () => {
      if (!closed) {
        setGpu(undefined)
      }
    })
      .then((result) => {
        if (closed) {
          result?.dispose()
        } else {
          device = result
          setGpu(result)
        }
      })
      .catch(() => setGpu(undefined))
    return () => {
      closed = true
      device?.dispose()
    }
  }, [])
  useEffect(() => {
    const el = stage.current
    if (el) {
      return gestures(el, () => h.state, change, end)
    }
  }, [src])
  useEffect(() => {
    const canvas = fallback.current,
      other = accelerated.current
    if (!canvas || !other) {
      return
    }
    const state = compare ? { ...s, b: 100, c: 100, s: 100 } : s
    const useGpu = gpu?.draw(src, state) ?? false
    if (!useGpu) {
      drawCanvas(canvas, src, state)
    }
    other.hidden = !useGpu
    canvas.hidden = useGpu
    for (const cv of previews.current?.querySelectorAll('canvas') ?? []) {
      const ctx = cv.getContext('2d')
      ctx?.clearRect(0, 0, cv.width, cv.height)
      ctx?.drawImage(useGpu ? other : canvas, 150, 150, 700, 700, 0, 0, cv.width, cv.height)
    }
  }, [s, compare, src, gpu])
  function slider(k: 'b' | 'c' | 's' | 'z', title: string, min: number, max: number) {
    return (
      <Slider
        aria-label={title}
        value={s[k]}
        min={min}
        max={max}
        onValueChange={(v) => change({ ...s, [k]: Number(v) }, k)}
        onValueCommitted={end}
        className="flex-1 py-2"
      />
    )
  }
  return (
    <div
      className="avatar-editor"
      onKeyDown={(e) => {
        if (!output && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
          e.preventDefault()
          if (e.shiftKey) {
            travel(h.future, h.past)
          } else {
            travel(h.past, h.future)
          }
        }
      }}
    >
      <div className="flex items-center gap-1 pb-3">
        <Button variant="outline" onClick={pick}>
          <ImagePlus />
          {m.avatar_pick()}
        </Button>
        <div className="ml-auto flex">
          <Tool
            label={m.avatar_undo()}
            icon={Undo2}
            disabled={!h.past.length}
            action={() => travel(h.past, h.future)}
          />
          <Tool
            label={m.avatar_redo()}
            icon={Redo2}
            disabled={!h.future.length}
            action={() => travel(h.future, h.past)}
          />
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_14rem] sm:gap-5">
        <div>
          <div
            ref={stage}
            role="group"
            tabIndex={0}
            aria-label={m.avatar_hint()}
            className="avatar-stage relative aspect-[1.1] cursor-grab touch-none overflow-hidden rounded-xl bg-slate-950 select-none active:cursor-grabbing"
            onDoubleClick={() => change({ ...s, z: s.z === 100 ? 160 : 100, x: 0, y: 0 })}
            onKeyDown={(e) => {
              const delta = new Map([
                ['ArrowLeft', [-1, 0]],
                ['ArrowRight', [1, 0]],
                ['ArrowUp', [0, -1]],
                ['ArrowDown', [0, 1]],
              ]).get(e.key)
              if (delta) {
                e.preventDefault()
                change({ ...s, x: s.x + delta[0] * 0.01, y: s.y + delta[1] * 0.01 })
              }
            }}
          >
            <canvas ref={fallback} width={1000} height={1000} />
            <canvas ref={accelerated} width={1000} height={1000} hidden />
            <div className="avatar-mask" />
            <span className="absolute bottom-2 left-3 text-xs text-white">
              {compare ? m.avatar_original() : src.width + ' × ' + src.height}
            </span>
          </div>
          <div className="flex items-center gap-2 pt-2">
            <Tool
              label={m.avatar_out()}
              icon={ZoomOut}
              disabled={s.z <= 100}
              action={() => change({ ...s, z: clamp(s.z - 10, 100, 400) })}
            />
            {slider('z', m.avatar_zoom(), 100, 400)}
            <Tool
              label={m.avatar_in()}
              icon={ZoomIn}
              disabled={s.z >= 400}
              action={() => change({ ...s, z: clamp(s.z + 10, 100, 400) })}
            />
            <output className="w-10 text-right text-xs tabular-nums">{s.z}%</output>
          </div>
        </div>
        <aside className="flex flex-col gap-3">
          <div className="hidden sm:block">
            <p className="text-muted-foreground text-xs">{m.avatar_preview()}</p>
            <div ref={previews} className="flex items-end justify-around py-3">
              {[80, 44, 28].map((n) => (
                <figure key={n} className="text-muted-foreground text-center text-xs">
                  <Avatar style={{ width: n, height: n }} className="mb-2 overflow-hidden">
                    <canvas width={n * 2} height={n * 2} className="size-full" />
                  </Avatar>
                  {n} px
                </figure>
              ))}
            </div>
          </div>
          <div className="bg-muted flex rounded-xl p-1">
            {[Crop, SlidersHorizontal].map((Icon, i) => (
              <Button
                key={i}
                variant="ghost"
                aria-pressed={adjust === !!i}
                className={cn(
                  'flex-1',
                  adjust === !!i && 'bg-background shadow-sm hover:bg-background',
                )}
                onClick={() => showAdjust(!!i)}
              >
                <Icon />
                {i ? m.avatar_adjust() : m.avatar_crop()}
              </Button>
            ))}
          </div>
          {adjust ? (
            <div className="grid gap-1">
              {(
                [
                  ['b', m.avatar_brightness()],
                  ['c', m.avatar_contrast()],
                  ['s', m.avatar_saturation()],
                ] as const
              ).map(([k, title]) => (
                <div key={k}>
                  <div className="flex items-center justify-between text-xs">
                    {title}
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={m.avatar_reset() + title}
                      onClick={() => change({ ...s, [k]: 100 })}
                    >
                      {s[k] - 100}
                    </Button>
                  </div>
                  {slider(k, title, k === 's' ? 0 : 50, k === 's' ? 200 : 150)}
                </div>
              ))}
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    [RotateCcw, m.avatar_left(), () => turn(-1)],
                    [RotateCw, m.avatar_right(), () => turn(1)],
                    [FlipHorizontal2, m.avatar_horizontal(), () => flip(false)],
                    [FlipVertical2, m.avatar_vertical(), () => flip(true)],
                  ] as const
                ).map(([Icon, label, action]) => (
                  <Button key={label} variant="outline" onClick={action}>
                    <Icon />
                    {label}
                  </Button>
                ))}
              </div>
              <p className="text-muted-foreground hidden text-xs leading-5 sm:block">
                {m.avatar_hint()}
              </p>
            </>
          )}
          <div className="mt-auto flex justify-between">
            <Button variant="ghost" size="sm" onClick={() => change(initial)}>
              {m.avatar_reset()}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              className="touch-none"
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId)
                hold(true)
              }}
              onLostPointerCapture={() => hold(false)}
              onKeyDown={(e) => {
                if (e.key === ' ') {
                  hold(true)
                }
              }}
              onKeyUp={() => hold(false)}
              onBlur={() => hold(false)}
            >
              <Columns2 />
              {compare ? m.avatar_original() : m.avatar_compare()}
            </Button>
          </div>
        </aside>
      </div>
      <div className="mt-3 flex items-center gap-2 border-t pt-3">
        {restore && (
          <Button variant="ghost" onClick={restore}>
            {m.avatar_restore()}
          </Button>
        )}
        <Button className="ml-auto" onClick={() => showOutput(true)}>
          {m.avatar_next()}
        </Button>
      </div>
      {output && (
        <AvatarOutput src={src} state={s} close={() => showOutput(false)} save={save} busy={busy} />
      )}
    </div>
  )
}
