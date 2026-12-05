import { useTheme, type ResolvedTheme } from '@/context/theme-provider'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useEffectEvent, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'

import { type IssueWatermarkOutput, type ReportWatermarkTamperInput } from '@verluma/contract'

import { MIN_WATERMARK_COVERAGE, watermarkCoverage } from './security-watermark-utils'

const TILE_WIDTH = 216
const TILE_HEIGHT = 148
const WATERMARK_Z_INDEX = '60'
const RECOVERY_CHECKS = 2
const REPORT_INTERVAL_MS = 60_000
const PRINT_QUERY = 'print'
const SHADOW_CSS = `
  :host {
    display: block;
    position: fixed;
    inset: 0;
    z-index: ${WATERMARK_Z_INDEX};
    pointer-events: none;
    mix-blend-mode: var(--watermark-blend-mode, multiply);
  }
  :host([data-watermark-scope="container"]) { position: absolute; }
  .visible-tile, .blind-tile {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  .visible-tile {
    background-color: var(--foreground);
    mask-repeat: repeat;
    mask-size: ${TILE_WIDTH}px ${TILE_HEIGHT}px;
    opacity: 0.15;
  }
  .visible-tile[data-theme="dark"] { opacity: 0.18; }
  .blind-tile { background-repeat: repeat; }
  @media print {
    :host([data-watermark-scope]) { position: fixed; inset: 0; mix-blend-mode: multiply; }
    .visible-tile, .blind-tile {
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .visible-tile[data-theme] {
      background-color: var(--watermark-print-ink);
      opacity: 0.25;
    }
    .blind-tile { background-image: var(--blind-print-image, none) !important; mix-blend-mode: multiply !important; }
  }
`

type Scope = 'viewport' | 'container'
type Tamper = Pick<ReportWatermarkTamperInput, 'reason' | 'detail'>

type WatermarkLayer = ReturnType<typeof createLayer>

function createLayer(scope: Scope) {
  const host = document.createElement('div')
  host.dataset.slot = 'security-watermark'
  host.dataset.watermarkScope = scope
  host.setAttribute('aria-hidden', 'true')

  const shadow = host.attachShadow({ mode: 'closed' })
  const style = document.createElement('style')
  style.textContent = SHADOW_CSS
  const blind = document.createElement('div')
  blind.className = 'blind-tile'
  const visible = document.createElement('div')
  visible.className = 'visible-tile'
  shadow.append(style, blind, visible)
  return { host, shadow, style, blind, visible, pixelRatio: 0 }
}

function paintLayer(
  layer: WatermarkLayer,
  traceCode: string,
  time: string,
  theme: ResolvedTheme,
  blindTile: IssueWatermarkOutput['blindTile'],
) {
  const pixelRatio = window.devicePixelRatio || 1
  const canvas = document.createElement('canvas')
  canvas.width = Math.ceil(TILE_WIDTH * pixelRatio)
  canvas.height = Math.ceil(TILE_HEIGHT * pixelRatio)
  const context = canvas.getContext('2d')
  if (!context) {
    return
  }

  context.scale(canvas.width / TILE_WIDTH, canvas.height / TILE_HEIGHT)
  context.translate(TILE_WIDTH / 2, TILE_HEIGHT / 2)
  context.rotate(-Math.PI / 7)
  context.font = '600 13px system-ui'
  context.textAlign = 'center'
  context.textBaseline = 'middle'
  context.fillText(traceCode, 0, -9)
  context.fillText(time, 0, 9)

  layer.visible.style.maskImage = `url("${canvas.toDataURL()}")`
  layer.visible.dataset.theme = theme
  layer.pixelRatio = pixelRatio

  const image = theme === 'dark' ? blindTile?.darkPngDataUrl : blindTile?.lightPngDataUrl
  layer.blind.style.backgroundImage = image ? `url("${image}")` : 'none'
  layer.blind.style.backgroundSize = blindTile ? `${blindTile.tilePx}px ${blindTile.tilePx}px` : ''
  layer.blind.style.mixBlendMode = theme === 'dark' ? 'screen' : 'multiply'
  layer.blind.style.setProperty(
    '--blind-print-image',
    blindTile ? `url("${blindTile.lightPngDataUrl}")` : 'none',
  )
}

function inspectLayer(
  layer: WatermarkLayer,
  parent: HTMLElement,
  scope: Scope,
  printing: boolean,
): Tamper | undefined {
  const { host, shadow, style, blind, visible } = layer
  if (!host.isConnected || host.parentNode !== parent) {
    return { reason: 'removed' }
  }
  if (
    shadow.childElementCount !== 3 ||
    style.parentNode !== shadow ||
    blind.parentNode !== shadow ||
    visible.parentNode !== shadow ||
    style.textContent !== SHADOW_CSS ||
    !visible.style.maskImage
  ) {
    return { reason: 'shadow_broken' }
  }

  const computed = getComputedStyle(host)
  if (
    computed.display !== 'block' ||
    computed.visibility !== 'visible' ||
    computed.opacity !== '1' ||
    computed.contentVisibility === 'hidden'
  ) {
    return { reason: 'hidden' }
  }
  if (
    computed.clipPath !== 'none' ||
    computed.clip !== 'auto' ||
    computed.transform !== 'none' ||
    computed.translate !== 'none' ||
    computed.rotate !== 'none' ||
    computed.scale !== 'none' ||
    computed.filter !== 'none' ||
    computed.maskImage !== 'none' ||
    computed.zIndex !== WATERMARK_Z_INDEX ||
    computed.pointerEvents !== 'none' ||
    computed.position !== (scope === 'viewport' || printing ? 'fixed' : 'absolute')
  ) {
    return { reason: 'style_tampered' }
  }

  // 浏览器的纸张尺寸与屏幕视口独立，打印时仅巡检样式和宿主。
  if (!printing) {
    const target =
      scope === 'viewport'
        ? {
            top: 0,
            left: 0,
            right: document.documentElement.clientWidth,
            bottom: document.documentElement.clientHeight,
          }
        : parent.getBoundingClientRect()
    const coverage = watermarkCoverage(host.getBoundingClientRect(), target)
    if (coverage < MIN_WATERMARK_COVERAGE) {
      return { reason: 'coverage_lost', detail: { coveragePercent: Math.round(coverage * 100) } }
    }
  }
}

interface SecurityWatermarkProps {
  readonly children: ReactNode
  readonly pagePath: string
  readonly scope?: Scope
  readonly auditIntervalMs?: number
  readonly tamperThreshold?: number
  readonly circuitBreaker?: boolean
}

type WatermarkLayersProps = Omit<Required<SecurityWatermarkProps>, 'children'> & {
  readonly issue: IssueWatermarkOutput
  readonly containerRef: RefObject<HTMLDivElement | null>
}

function WatermarkLayers({
  pagePath,
  scope,
  auditIntervalMs,
  tamperThreshold,
  circuitBreaker,
  issue,
  containerRef,
}: WatermarkLayersProps) {
  const { resolvedTheme } = useTheme()
  const [blocked, setBlocked] = useState(false)
  const layerRef = useRef<WatermarkLayer | null>(null)
  const { traceCode, issuedAt, blindTile } = issue

  const repaint = useEffectEvent(() => {
    const layer = layerRef.current
    if (layer) {
      const time = formatDateTime(issuedAt, Intl.DateTimeFormat().resolvedOptions().timeZone)
      paintLayer(layer, traceCode, time, resolvedTheme, blindTile)
    }
  })
  const report = useEffectEvent((tamper: Tamper, consecutiveCount: number) => {
    void orpcClient.watermarks
      .reportTamper({ traceCode, pagePath, consecutiveCount, ...tamper })
      // oxlint-disable-next-line verluma/no-empty-catch -- 持续异常在下一限频窗口重试，巡检与自愈独立运行。
      .catch(() => undefined)
  })

  useEffect(() => {
    repaint()
  }, [traceCode, issuedAt, blindTile, resolvedTheme])

  useEffect(() => {
    const getParent = () => (scope === 'viewport' ? document.body : containerRef.current)
    const printMedia = window.matchMedia(PRINT_QUERY)
    let consecutiveCount = 0
    let healthyChecks = 0
    let lastReportAt = -Infinity
    let pendingTamper: Tamper | undefined
    let repairFrame: number | undefined

    function scheduleRepair(tamper: Tamper) {
      pendingTamper ??= tamper
      // 同一帧合并属性与删除记录，避免反复写宿主占满微任务队列。
      repairFrame ??= window.requestAnimationFrame(() => audit(false))
    }

    const attributes = new MutationObserver(() => scheduleRepair({ reason: 'style_tampered' }))
    const children = new MutationObserver((records) => {
      const host = layerRef.current?.host
      if (host && records.some((record) => Array.from(record.removedNodes).includes(host))) {
        scheduleRepair({ reason: 'removed' })
      }
    })

    function rebuild(parent: HTMLElement) {
      attributes.disconnect()
      children.disconnect()
      layerRef.current?.host.remove()

      const layer = createLayer(scope)
      layerRef.current = layer
      repaint()
      parent.append(layer.host)
      // Base UI 会在弹窗外同步无障碍属性，只监听能改变图层呈现的属性。
      attributes.observe(layer.host, {
        attributes: true,
        attributeFilter: ['style', 'hidden', 'class', 'id', 'data-slot', 'data-watermark-scope'],
      })
      children.observe(parent, { childList: true })
    }

    function audit(periodic: boolean) {
      const mutation = pendingTamper
      pendingTamper = undefined
      if (repairFrame !== undefined) {
        window.cancelAnimationFrame(repairFrame)
        repairFrame = undefined
      }

      const layer = layerRef.current
      const parent = getParent()
      if (!layer || !parent) {
        return
      }
      const tamper = inspectLayer(layer, parent, scope, printMedia.matches) ?? mutation
      if (tamper) {
        healthyChecks = 0
        consecutiveCount = Math.min(consecutiveCount + 1, 1_000)
        rebuild(parent)
        if (consecutiveCount >= tamperThreshold) {
          if (circuitBreaker) {
            setBlocked(true)
          }
          const now = performance.now()
          if (now - lastReportAt >= REPORT_INTERVAL_MS) {
            lastReportAt = now
            report(tamper, consecutiveCount)
          }
        }
        return
      }

      if (layer.pixelRatio !== window.devicePixelRatio) {
        repaint()
      }
      // 重建本身不会清零，须通过两次独立周期巡检。
      if (periodic && consecutiveCount > 0 && ++healthyChecks >= RECOVERY_CHECKS) {
        consecutiveCount = 0
        setBlocked(false)
      }
    }

    const parent = getParent()
    if (!parent) {
      return
    }
    rebuild(parent)
    const onResize = () => audit(false)
    const timer = window.setInterval(() => audit(true), auditIntervalMs)
    window.addEventListener('resize', onResize)

    return () => {
      window.clearInterval(timer)
      window.removeEventListener('resize', onResize)
      attributes.disconnect()
      children.disconnect()
      if (repairFrame !== undefined) {
        window.cancelAnimationFrame(repairFrame)
      }
      layerRef.current?.host.remove()
      layerRef.current = null
    }
  }, [auditIntervalMs, circuitBreaker, containerRef, scope, tamperThreshold])

  if (!blocked || !circuitBreaker) {
    return null
  }
  const breaker = (
    <div data-slot="security-watermark-breaker" data-watermark-scope={scope}>
      <p role="alert">{m.security_watermark_recovering()}</p>
    </div>
  )
  return scope === 'viewport' ? createPortal(breaker, document.body) : breaker
}

export function SecurityWatermark({
  children,
  pagePath,
  scope = 'viewport',
  auditIntervalMs = 1_200,
  tamperThreshold = 2,
  circuitBreaker = false,
}: SecurityWatermarkProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const { data: issue } = useQuery({
    ...orpc.watermarks.issue.queryOptions({ input: { pagePath } }),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  })
  const layers = issue && (
    <WatermarkLayers
      key={`${scope}:${pagePath}`}
      issue={issue}
      pagePath={pagePath}
      scope={scope}
      containerRef={containerRef}
      auditIntervalMs={auditIntervalMs}
      tamperThreshold={tamperThreshold}
      circuitBreaker={circuitBreaker}
    />
  )

  if (scope === 'container') {
    return (
      <div ref={containerRef} className="relative">
        {children}
        {layers}
      </div>
    )
  }
  return (
    <>
      {children}
      {layers}
    </>
  )
}
