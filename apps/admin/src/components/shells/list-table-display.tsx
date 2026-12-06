import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { type ListTableDisplay } from '@/hooks/use-list-table'
import { TABLE_DENSITIES } from '@/lib/table-display'
import { m } from '@/paraglide/messages.js'
import { SlidersHorizontal } from 'lucide-react'
import { useId } from 'react'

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

export function ListTableDisplayControl({ display }: { readonly display: ListTableDisplay }) {
  const densityGroup = useId()
  const densityLabels = {
    compact: m.list_display_compact(),
    standard: m.list_display_standard(),
    comfortable: m.list_display_comfortable(),
  }

  return (
    <Popover>
      <PopoverTrigger
        render={<Button type="button" variant="outline" size="icon-lg" />}
        aria-label={m.list_display_settings()}
        title={m.list_display_settings()}
      >
        <SlidersHorizontal aria-hidden />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        initialFocus={false}
        aria-label={m.list_display_settings()}
        className="max-h-(--available-height) w-[min(17rem,calc(100vw-2rem))] overflow-y-auto"
      >
        <fieldset className="min-w-0">
          <legend className="mb-2 font-medium">{m.list_display_density()}</legend>
          <div className="bg-muted grid grid-cols-3 rounded-md p-0.5">
            {TABLE_DENSITIES.map((density) => (
              <label key={density} className="cursor-pointer">
                <input
                  type="radio"
                  name={densityGroup}
                  className="peer sr-only"
                  checked={display.density === density}
                  onChange={() => display.setDensity(density)}
                />
                <span className="text-muted-foreground peer-checked:bg-background peer-checked:text-foreground peer-focus-visible:ring-ring flex min-h-8 items-center justify-center rounded-sm px-1 text-center text-xs font-medium peer-checked:shadow-xs peer-focus-visible:ring-2">
                  {densityLabels[density]}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="border-border border-t pt-2">
          <label className="hover:bg-muted flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-1.5">
            <input
              type="checkbox"
              className="accent-primary focus-visible:ring-ring size-4 shrink-0 focus-visible:ring-2"
              checked={display.pinActions}
              onChange={(event) => display.setPinActions(event.currentTarget.checked)}
            />
            {m.list_display_pin_actions()}
          </label>
        </div>
        {display.columns.length > 0 ? (
          <fieldset className="border-border min-w-0 border-t">
            <legend className="float-start mb-1 w-full pt-2 font-medium">
              {m.list_display_columns()}
            </legend>
            {display.columns.map(({ id, label, visible }) => (
              <label
                key={id}
                className="hover:bg-muted flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-1.5"
              >
                <input
                  type="checkbox"
                  className="accent-primary focus-visible:ring-ring size-4 shrink-0 focus-visible:ring-2"
                  checked={visible}
                  onChange={(event) => display.setColumnVisible(id, event.currentTarget.checked)}
                />
                {label}
              </label>
            ))}
          </fieldset>
        ) : null}
        <div className="border-border flex justify-end border-t pt-2">
          <Button variant="ghost" size="sm" onClick={display.reset} disabled={!display.canReset}>
            {m.list_display_reset()}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
