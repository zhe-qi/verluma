import { installed as aiInstalled } from '@/app/modules/ai.gen'
import { Switch } from '@/components/ui/switch'
import { useLayout } from '@/context/layout-provider'
import { m } from '@/paraglide/messages.js'

import { FrostedPreviewCard, FrostedSegmented } from './frosted-controls'

const TABLE_DENSITY_OPTIONS = [
  { value: 'compact', label: m.list_display_compact() },
  { value: 'standard', label: m.list_display_standard() },
  { value: 'comfortable', label: m.list_display_comfortable() },
] as const

function TableScrollPreview({ mode }: { readonly mode: 'page' | 'card' }) {
  return (
    <div
      aria-hidden="true"
      className="bg-muted/70 border-border/60 relative flex h-20 w-full flex-col gap-1.5 overflow-hidden rounded-lg border p-2"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="bg-foreground/15 h-2 w-14 rounded-full" />
        <span className="bg-primary/50 h-2 w-8 rounded-full" />
      </div>
      {mode === 'card' ? (
        <div className="bg-card/85 border-border/70 flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border">
          <div className="border-border/60 bg-muted/60 flex h-3.5 items-center gap-2 border-b px-2">
            <span className="bg-foreground/30 h-1 w-8 rounded-full" />
            <span className="bg-foreground/20 h-1 w-10 rounded-full" />
          </div>
          <div className="flex flex-1 flex-col justify-evenly px-2 py-1">
            <span className="bg-foreground/12 h-1.5 w-full rounded-full" />
            <span className="bg-foreground/12 h-1.5 w-4/5 rounded-full" />
          </div>
          <div className="border-border/60 flex h-3 items-center justify-end gap-1 border-t px-2">
            <span className="bg-primary/45 h-1 w-5 rounded-full" />
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-1.5">
          <div className="bg-card/80 border-border/60 h-3 rounded-sm border" />
          <div className="bg-card/80 border-border/60 h-3 rounded-sm border" />
          <div className="bg-card/60 border-border/40 h-3 rounded-sm border" />
        </div>
      )}
    </div>
  )
}

export function useTableSettings() {
  const {
    tableScrollMode,
    setTableScrollMode,
    tableDensity,
    setTableDensity,
    pinTableActions,
    setPinTableActions,
    tableActionSeparator,
    setTableActionSeparator,
    tableActionButtonType,
    setTableActionButtonType,
    showTableAi,
    setShowTableAi,
  } = useLayout()
  return [
    {
      title: m.settings_table_density(),
      description: m.settings_table_density_description(),
      control: (
        <FrostedSegmented
          ariaLabel={m.settings_table_density()}
          options={TABLE_DENSITY_OPTIONS}
          value={tableDensity}
          onChange={setTableDensity}
        />
      ),
    },
    {
      title: m.settings_table_pin_actions(),
      description: m.settings_table_pin_actions_description(),
      control: (
        <Switch
          aria-label={m.settings_table_pin_actions()}
          checked={pinTableActions}
          onCheckedChange={setPinTableActions}
        />
      ),
    },
    {
      title: m.settings_table_action_separator(),
      description: m.settings_table_action_separator_description(),
      control: (
        <FrostedSegmented
          ariaLabel={m.settings_table_action_separator()}
          options={[
            { value: 'shadow', label: m.settings_table_action_separator_shadow() },
            { value: 'border', label: m.settings_table_action_separator_border() },
          ]}
          value={tableActionSeparator}
          onChange={setTableActionSeparator}
        />
      ),
    },
    {
      title: m.settings_table_action_button_type(),
      description: m.settings_table_action_button_type_description(),
      control: (
        <FrostedSegmented
          ariaLabel={m.settings_table_action_button_type()}
          options={[
            { value: 'icon', label: m.settings_table_action_button_icon() },
            { value: 'text', label: m.settings_table_action_button_text() },
          ]}
          value={tableActionButtonType}
          onChange={setTableActionButtonType}
        />
      ),
    },
    {
      title: m.settings_scroll_mode(),
      description: m.settings_scroll_description(),
      keywords: m.settings_scroll_keywords(),
      detail: (
        <div
          role="group"
          aria-label={m.settings_table_scroll_mode()}
          className="grid gap-3 sm:grid-cols-2"
        >
          <FrostedPreviewCard
            active={tableScrollMode === 'page'}
            title={m.settings_page_scroll()}
            description={m.settings_table_scroll_page_desc()}
            preview={<TableScrollPreview mode="page" />}
            onClick={() => setTableScrollMode('page')}
          />
          <FrostedPreviewCard
            active={tableScrollMode === 'card'}
            title={m.settings_card_scroll()}
            description={m.settings_table_scroll_card_desc()}
            preview={<TableScrollPreview mode="card" />}
            onClick={() => setTableScrollMode('card')}
          />
        </div>
      ),
    },
    ...(aiInstalled
      ? [
          {
            title: m.settings_table_ai(),
            description: m.settings_table_ai_description(),
            control: (
              <Switch
                aria-label={m.settings_table_ai()}
                checked={showTableAi}
                onCheckedChange={setShowTableAi}
              />
            ),
          },
        ]
      : []),
  ]
}
