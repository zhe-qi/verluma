import { cn } from '@/lib/utils'

import { getLayoutCapabilities, type LayoutMode } from './layout-capabilities'

export interface LayoutModeOption {
  readonly value: LayoutMode
  readonly label: string
  readonly description: string
}

export interface LayoutModePickerProps {
  readonly value: LayoutMode
  readonly options: readonly LayoutModeOption[]
  readonly onChange: (mode: LayoutMode) => void
  readonly ariaLabel: string
}

function LayoutThumbnail({ mode }: { readonly mode: LayoutMode }) {
  const { shellKind, headerNavKind, hasSidebar, isMixedDoubleSidebar } = getLayoutCapabilities(mode)
  const sidebarFirst = shellKind === 'sidebar-first'
  return (
    <span
      aria-hidden="true"
      className="border-border bg-muted flex aspect-[2/1] w-full flex-col overflow-hidden rounded-md border"
    >
      {shellKind === 'header-first' && (
        <span className="bg-primary flex h-1/5 items-center gap-1 px-1.5">
          <span className="bg-primary-foreground size-1.5 rounded-xs" />
          {headerNavKind !== 'none' && (
            <span className="ms-1 flex items-center gap-1">
              {[0, 1, 2].map((item) => (
                <span
                  key={item}
                  className={cn(
                    'bg-primary-foreground/70 h-1 rounded-full',
                    headerNavKind === 'all' ? 'w-1' : 'w-2.5',
                  )}
                />
              ))}
            </span>
          )}
        </span>
      )}
      <span className="flex min-h-0 flex-1">
        {isMixedDoubleSidebar && (
          <span className="bg-primary flex w-[12%] flex-col items-center gap-1 py-1.5">
            {[0, 1, 2].map((item) => (
              <span key={item} className="bg-primary-foreground/75 size-1 rounded-xs" />
            ))}
          </span>
        )}
        {hasSidebar && (
          <span
            className={cn(
              'flex w-1/4 flex-col gap-1 px-1 py-1.5',
              sidebarFirst && !isMixedDoubleSidebar
                ? 'bg-primary text-primary-foreground'
                : 'bg-primary/15 text-primary',
            )}
          >
            <span className="h-1 w-2/3 rounded-full bg-current opacity-70" />
            <span className="h-0.5 rounded-full bg-current opacity-40" />
            <span className="h-0.5 w-3/4 rounded-full bg-current opacity-40" />
          </span>
        )}
        <span className="flex min-w-0 flex-1 flex-col">
          {sidebarFirst && <span className="border-border bg-card h-1/5 border-b" />}
          <span className="flex min-h-0 flex-1 flex-col gap-1 p-1.5">
            <span className="bg-muted-foreground/40 h-1 w-2/5 rounded-full" />
            <span className="grid min-h-0 flex-1 grid-cols-[2fr_1fr] gap-1">
              <span className="border-border bg-card rounded-xs border" />
              <span className="border-border bg-card rounded-xs border" />
            </span>
          </span>
        </span>
      </span>
    </span>
  )
}

export function LayoutModePicker({ value, options, onChange, ariaLabel }: LayoutModePickerProps) {
  const tabStop = Math.max(
    0,
    options.findIndex((option) => option.value === value),
  )
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className="grid grid-cols-2 gap-3 @md/settings-panel:grid-cols-3 @2xl/settings-panel:grid-cols-4"
    >
      {options.map((option, index) => {
        const active = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={index === tabStop ? 0 : -1}
            title={option.description}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => {
              let next: number
              switch (event.key) {
                case 'ArrowRight':
                case 'ArrowDown':
                  next = (index + 1) % options.length
                  break
                case 'ArrowLeft':
                case 'ArrowUp':
                  next = (index - 1 + options.length) % options.length
                  break
                default:
                  return
              }
              event.preventDefault()
              const radio =
                event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
                  '[role="radio"]',
                )[next]
              radio?.focus()
              radio?.click()
            }}
            data-active={active ? 'true' : undefined}
            className={cn(
              'lg-preview-card focus-visible:ring-ring grid min-w-0 cursor-pointer content-start gap-2 rounded-xl p-2 text-start text-xs outline-none focus-visible:ring-2',
              active ? 'text-foreground font-semibold' : 'text-muted-foreground font-medium',
            )}
          >
            <LayoutThumbnail mode={option.value} />
            <span>{option.label}</span>
          </button>
        )
      })}
    </div>
  )
}
