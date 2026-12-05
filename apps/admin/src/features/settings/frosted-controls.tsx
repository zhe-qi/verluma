import { cn } from '@/lib/utils'
import { type LucideIcon } from 'lucide-react'
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'

interface FrostedSegmentedOption<T extends string> {
  readonly value: T
  readonly label: string
  readonly icon?: LucideIcon
  readonly swatch?: string
  readonly title?: string
}

interface FrostedSegmentedProps<T extends string> {
  readonly value: T
  readonly options: readonly FrostedSegmentedOption<T>[]
  readonly onChange: (value: T) => void
  readonly ariaLabel: string
  readonly disabled?: boolean
}

/**
 * 磨砂玻璃分段控制器：
 * 用实时测量的悬浮胶囊指示当前激活项，保留原生按钮语义与 `aria-pressed`。
 */
export function FrostedSegmented<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  disabled = false,
}: FrostedSegmentedProps<T>) {
  const containerRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const [thumb, setThumb] = useState<{ left: number; width: number } | null>(null)

  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) {
      return
    }

    const measure = () => {
      const activeButton = itemRefs.current.get(value)
      if (!activeButton) {
        setThumb(null)
        return
      }
      setThumb({
        left: activeButton.offsetLeft,
        width: activeButton.offsetWidth,
      })
    }

    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return () => observer.disconnect()
  }, [value, options])

  return (
    <div
      ref={containerRef}
      role="group"
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      className={cn(
        'lg-segmented relative inline-flex w-full items-center gap-0.5 rounded-xl p-1 @lg/settings-panel:w-auto',
        disabled && 'opacity-50',
      )}
    >
      {thumb ? (
        <span
          aria-hidden="true"
          className="lg-segmented-thumb pointer-events-none absolute top-1 bottom-1 left-0 rounded-[9px]"
          style={{
            width: `${thumb.width}px`,
            transform: `translate3d(${thumb.left}px, 0, 0)`,
          }}
        />
      ) : null}

      {options.map((option) => {
        const Icon = option.icon
        const active = option.value === value
        return (
          <button
            key={option.value}
            ref={(node) => {
              if (node) {
                itemRefs.current.set(option.value, node)
              } else {
                itemRefs.current.delete(option.value)
              }
            }}
            type="button"
            disabled={disabled}
            aria-pressed={active}
            title={
              option.swatch ? `${option.label} · ${option.swatch.toUpperCase()}` : option.title
            }
            onClick={() => onChange(option.value)}
            className={cn(
              'focus-visible:ring-ring relative z-10 inline-flex min-h-7.5 min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-[9px] px-2.5 py-1 text-xs transition-colors outline-none focus-visible:ring-2 disabled:cursor-not-allowed @lg/settings-panel:flex-none',
              active
                ? 'text-foreground font-semibold'
                : 'text-muted-foreground hover:text-foreground font-medium',
            )}
          >
            {Icon ? <Icon aria-hidden="true" className="size-3.5 shrink-0" /> : null}
            {option.swatch ? (
              <span
                aria-hidden="true"
                className="border-border size-3 shrink-0 rounded-full border"
                style={{ backgroundColor: option.swatch }}
              />
            ) : null}
            <span className="truncate">{option.label}</span>
          </button>
        )
      })}
    </div>
  )
}

interface FrostedBackgroundPickerProps<T extends string> extends FrostedSegmentedProps<T> {
  readonly customColor: string
  readonly customColorLabel: string
  readonly onCustomColorChange: (color: string) => void
}

export function FrostedBackgroundPicker<T extends string>({
  onChange,
  options,
  customColor,
  customColorLabel,
  onCustomColorChange,
  ...props
}: FrostedBackgroundPickerProps<T>) {
  const colorInput = useRef<HTMLInputElement>(null)

  return (
    <div className="relative w-full @lg/settings-panel:w-auto">
      <FrostedSegmented
        {...props}
        options={options.map((option) =>
          option.value === 'custom' ? { ...option, swatch: customColor } : option,
        )}
        onChange={(value) => {
          onChange(value)
          if (value === 'custom') {
            colorInput.current?.click()
          }
        }}
      />
      <input
        ref={colorInput}
        type="color"
        tabIndex={-1}
        aria-label={customColorLabel}
        value={customColor}
        onChange={(event) => onCustomColorChange(event.target.value)}
        className="pointer-events-none absolute end-2 bottom-1 size-4 opacity-0"
      />
    </div>
  )
}

interface FrostedSliderProps {
  readonly value: number
  readonly min: number
  readonly max: number
  readonly step?: number
  readonly disabled?: boolean
  readonly ariaLabel: string
  readonly onChange: (value: number) => void
  readonly className?: string
}

/**
 * 磨砂玻璃滑块：结合实时百分比填充与胶囊手柄。
 */
export function FrostedSlider({
  value,
  min,
  max,
  step = 1,
  disabled = false,
  ariaLabel,
  onChange,
  className,
}: FrostedSliderProps) {
  const clamped = Math.min(max, Math.max(min, value))
  const percent = max === min ? 0 : ((clamped - min) / (max - min)) * 100

  return (
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      aria-label={ariaLabel}
      value={clamped}
      onChange={(event) => {
        const nextValue = event.currentTarget.valueAsNumber
        if (Number.isFinite(nextValue)) {
          onChange(nextValue)
        }
      }}
      style={{ '--lg-slider-pct': `${percent}%` } as CSSProperties}
      className={cn(
        'lg-slider focus-visible:ring-ring w-full cursor-pointer focus-visible:ring-2',
        className,
      )}
    />
  )
}

interface FrostedPreviewCardProps {
  readonly active: boolean
  readonly title: string
  readonly description: string
  readonly preview: ReactNode
  readonly onClick: () => void
}

/**
 * 双列可视化预览卡片按钮。
 */
export function FrostedPreviewCard({
  active,
  title,
  description,
  preview,
  onClick,
}: FrostedPreviewCardProps) {
  return (
    <button
      type="button"
      aria-pressed={active}
      data-active={active ? 'true' : undefined}
      onClick={onClick}
      className="lg-preview-card focus-visible:ring-ring flex min-w-0 cursor-pointer flex-col gap-2.5 rounded-xl p-3 text-start outline-none focus-visible:ring-2"
    >
      <div className="w-full overflow-hidden rounded-lg">{preview}</div>
      <div className="min-w-0 space-y-0.5">
        <p
          className={cn(
            'text-xs',
            active ? 'text-foreground font-semibold' : 'text-foreground/85 font-medium',
          )}
        >
          {title}
        </p>
        <p className="text-muted-foreground text-[0.6875rem] leading-relaxed">{description}</p>
      </div>
    </button>
  )
}
