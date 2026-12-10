import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { type ListTableDisplay } from '@/hooks/use-list-table'
import { TABLE_DENSITIES } from '@/lib/table-display'
import { m } from '@/paraglide/messages.js'
import { Switch } from '@base-ui/react/switch'
import { Tabs } from '@base-ui/react/tabs'
import { Bookmark, RotateCcw, SlidersHorizontal } from 'lucide-react'
import { useId, type ReactNode } from 'react'

const tabClass =
  'text-muted-foreground hover:text-foreground data-active:border-foreground data-active:text-foreground focus-visible:outline-ring -mb-px inline-flex min-h-9 cursor-pointer items-center gap-1.5 border-b-2 border-transparent text-sm font-medium focus-visible:outline-2 focus-visible:-outline-offset-2'
const tabPanelFocus = 'focus-visible:outline-ring outline-hidden focus-visible:-outline-offset-2'

export function ListTableDisplayPlaceholder() {
  return (
    <Button
      type="button"
      variant="outline"
      size="icon-lg"
      aria-label={m.list_display_settings()}
      title={m.list_display_settings()}
    >
      <SlidersHorizontal aria-hidden />
    </Button>
  )
}

export function ListTableDisplayControl({
  display,
  savedViews,
}: {
  readonly display: ListTableDisplay
  readonly savedViews?: ReactNode
}) {
  const label = m.list_display_settings()

  return (
    <Popover>
      <PopoverTrigger
        render={<Button type="button" variant="outline" size="icon-lg" />}
        aria-label={label}
        title={label}
      >
        <SlidersHorizontal aria-hidden />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={8}
        initialFocus={false}
        aria-label={label}
        className="max-h-(--available-height) w-[min(19rem,calc(100dvw-1.5rem))] gap-0 overflow-hidden p-0"
      >
        <h2 className="shrink-0 px-3.5 pt-3 pb-1 text-sm font-semibold">{label}</h2>
        {savedViews ? (
          <Tabs.Root defaultValue="display" className="flex min-h-0 flex-col">
            <Tabs.List
              aria-label={label}
              className="border-border flex shrink-0 gap-4 border-b px-3.5"
            >
              <Tabs.Tab value="display" className={tabClass}>
                <SlidersHorizontal aria-hidden className="size-3.5" />
                {m.list_display_options()}
              </Tabs.Tab>
              <Tabs.Tab value="saved" className={tabClass}>
                <Bookmark aria-hidden className="size-3.5" />
                {m.list_display_saved_views()}
              </Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="display" className={`flex min-h-0 flex-col ${tabPanelFocus}`}>
              <DisplayOptions display={display} />
            </Tabs.Panel>
            <Tabs.Panel
              value="saved"
              keepMounted
              className={`min-h-0 overflow-y-auto overscroll-contain p-3.5 ${tabPanelFocus}`}
            >
              {savedViews}
            </Tabs.Panel>
          </Tabs.Root>
        ) : (
          <DisplayOptions display={display} />
        )}
      </PopoverContent>
    </Popover>
  )
}

function DisplayOptions({ display }: { readonly display: ListTableDisplay }) {
  const id = useId()
  const pinLabel = `${id}-pin-label`
  const pinDescription = `${id}-pin-description`
  const columnsLabel = `${id}-columns`
  const densityLabels = {
    compact: m.list_display_compact(),
    standard: m.list_display_standard(),
    comfortable: m.list_display_comfortable(),
  }

  return (
    <>
      <div className="min-h-0 space-y-3 overflow-y-auto overscroll-contain p-3.5">
        <fieldset className="min-w-0">
          <legend className="mb-2 text-sm font-medium">{m.list_display_density()}</legend>
          <div className="bg-muted grid grid-cols-3 gap-0.5 rounded-lg p-1">
            {TABLE_DENSITIES.map((density) => (
              <label key={density} className="group cursor-pointer">
                <input
                  type="radio"
                  name={id}
                  className="peer sr-only"
                  checked={display.density === density}
                  onChange={() => display.setDensity(density)}
                />
                <span className="text-muted-foreground group-hover:text-foreground peer-checked:bg-popover peer-checked:text-foreground peer-checked:ring-border peer-focus-visible:outline-ring flex min-h-8 items-center justify-center rounded-md px-1 py-1 text-center text-xs font-medium transition-colors peer-checked:shadow-xs peer-checked:ring-1 peer-focus-visible:outline-2">
                  {densityLabels[density]}
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <label className="hover:bg-muted/60 -mx-1.5 flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-md px-1.5 py-1">
          <span className="min-w-0">
            <span id={pinLabel} className="block font-medium">
              {m.list_display_pin_actions()}
            </span>
            <span id={pinDescription} className="text-muted-foreground block text-xs">
              {m.list_display_pin_actions_description()}
            </span>
          </span>
          <Switch.Root
            aria-labelledby={pinLabel}
            aria-describedby={pinDescription}
            checked={display.pinActions}
            onCheckedChange={display.setPinActions}
            className="bg-input focus-visible:ring-ring focus-visible:ring-offset-popover data-checked:bg-primary inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
          >
            <Switch.Thumb className="bg-background data-checked:bg-primary-foreground size-4 rounded-full shadow-xs transition-transform data-checked:translate-x-4 rtl:data-checked:-translate-x-4" />
          </Switch.Root>
        </label>

        {display.columns.length > 0 ? (
          <div
            role="group"
            aria-labelledby={columnsLabel}
            className="border-border border-t pt-2.5"
          >
            <div className="mb-1 flex items-baseline justify-between gap-2">
              <span id={columnsLabel} className="font-medium">
                {m.list_display_columns()}
              </span>
              <span className="text-muted-foreground text-xs tabular-nums">
                {m.list_display_columns_count({
                  visible: display.columns.filter((column) => column.visible).length,
                  total: display.columns.length,
                })}
              </span>
            </div>
            <div className="-mx-1.5">
              {display.columns.map(({ id: columnId, label, visible }) => (
                <label
                  key={columnId}
                  className="hover:bg-muted/60 flex min-h-8 cursor-pointer items-center justify-between gap-3 rounded-md px-1.5 py-1"
                >
                  <span className="min-w-0">{label}</span>
                  <Checkbox
                    className="me-0.5"
                    aria-label={label}
                    checked={visible}
                    onCheckedChange={(checked) => display.setColumnVisible(columnId, checked)}
                  />
                </label>
              ))}
            </div>
          </div>
        ) : null}
      </div>
      <div className="border-border flex shrink-0 justify-end border-t px-2.5 py-1.5">
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground aria-disabled:hover:text-muted-foreground aria-disabled:opacity-50 aria-disabled:hover:bg-transparent"
          onClick={display.reset}
          disabled={!display.canReset}
          focusableWhenDisabled
        >
          <RotateCcw aria-hidden />
          {m.list_display_reset()}
        </Button>
      </div>
    </>
  )
}
