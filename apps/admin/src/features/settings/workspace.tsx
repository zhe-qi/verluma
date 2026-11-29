import { Main } from '@/components/layout/main'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { Link } from '@tanstack/react-router'
import { Search, X } from 'lucide-react'
import { useRef, useState, type ReactNode } from 'react'

import {
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  SETTINGS_SECTION_IDS,
  parseSettingsSection,
  type SettingsSectionId,
} from './sections'

const GROUPS = Object.entries(SETTINGS_GROUPS).map(([group, title]) => ({
  title,
  sections: SETTINGS_SECTION_IDS.filter((id) => SETTINGS_SECTIONS[id].group === group),
}))

interface SettingItem {
  readonly title: string
  readonly description?: string
  readonly keywords?: string
  readonly control?: ReactNode
  readonly detail?: ReactNode
}

interface SettingsWorkspaceProps {
  readonly section: SettingsSectionId
  readonly items: Record<SettingsSectionId, readonly SettingItem[]>
  readonly onSectionChange: (section: SettingsSectionId) => void
  readonly resetControl: ReactNode
}

export function SettingsWorkspace({
  section,
  items,
  onSectionChange,
  resetControl,
}: SettingsWorkspaceProps) {
  const [query, setQuery] = useState('')
  const searchInput = useRef<HTMLInputElement>(null)
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const searching = terms.length > 0
  const visibleSections = searching
    ? SETTINGS_SECTION_IDS.flatMap((id) => {
        const matches = items[id].filter((item) => {
          const text = [SETTINGS_SECTIONS[id].title, item.title, item.keywords]
            .join(' ')
            .toLowerCase()
          return terms.every((term) => text.includes(term))
        })
        return matches.length ? [{ id, items: matches }] : []
      })
    : [{ id: section, items: items[section] }]
  const preferences = SETTINGS_SECTIONS[section].group === 'preferences'

  function clearSearch() {
    setQuery('')
    searchInput.current?.focus()
  }

  return (
    <Main fluid className="min-w-0 flex-1">
      <div className="@container/settings mx-auto w-full max-w-6xl">
        <header className="border-border flex flex-wrap items-center justify-between gap-x-8 gap-y-4 border-b pb-5">
          <h1 className="text-2xl font-semibold tracking-tight">{m.settings_title()}</h1>
          <div className="relative w-full @xl/settings:w-80">
            <Search
              aria-hidden="true"
              className="text-muted-foreground pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2"
            />
            <Input
              ref={searchInput}
              aria-label={m.settings_search()}
              placeholder={m.settings_search_placeholder()}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && query) {
                  event.stopPropagation()
                  clearSearch()
                }
              }}
              className="bg-card h-10 ps-9 pe-10"
            />
            {query ? (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={m.settings_clear_search()}
                className="absolute end-1 top-1/2 size-8 -translate-y-1/2"
                onClick={clearSearch}
              >
                <X />
              </Button>
            ) : null}
          </div>
        </header>

        <div className="grid min-w-0 items-start gap-5 pt-5 @3xl/settings:grid-cols-[11.5rem_minmax(0,1fr)] @3xl/settings:gap-8">
          <nav
            aria-label={m.settings_categories()}
            className="hidden space-y-5 @3xl/settings:sticky @3xl/settings:top-4 @3xl/settings:block"
          >
            {GROUPS.map((group) => (
              <div key={group.title} className="space-y-1">
                <p className="text-muted-foreground px-3 pb-1 text-xs font-medium">{group.title}</p>
                {group.sections.map((id) => {
                  const Icon = SETTINGS_SECTIONS[id].icon
                  const active = section === id
                  return (
                    <Link
                      key={id}
                      to="/settings"
                      search={{ section: id }}
                      activeOptions={{ exact: true }}
                      aria-current={active ? 'page' : undefined}
                      onClick={() => setQuery('')}
                      className={cn(
                        'focus-visible:ring-ring flex min-h-9 items-center gap-2.5 rounded-lg px-3 py-2 text-sm outline-none transition-colors focus-visible:ring-2',
                        active
                          ? 'bg-sidebar-active text-sidebar-active-foreground hover:bg-sidebar-active font-semibold'
                          : 'text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground',
                      )}
                    >
                      <Icon aria-hidden="true" className="size-4 shrink-0" />
                      {SETTINGS_SECTIONS[id].title}
                    </Link>
                  )
                })}
              </div>
            ))}
          </nav>

          <select
            aria-label={m.settings_categories()}
            className="border-input bg-card text-foreground focus-visible:ring-ring h-10 w-full min-w-0 rounded-lg border px-2.5 text-base outline-none focus-visible:ring-2 @3xl/settings:hidden"
            value={searching ? '' : section}
            onChange={(event) => {
              setQuery('')
              onSectionChange(parseSettingsSection(event.target.value))
            }}
          >
            {searching ? (
              <option value="" disabled>
                {m.settings_search_results()}
              </option>
            ) : null}
            {GROUPS.map((group) => (
              <optgroup key={group.title} label={group.title}>
                {group.sections.map((id) => (
                  <option key={id} value={id}>
                    {SETTINGS_SECTIONS[id].title}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>

          <div className="min-w-0 space-y-5">
            {searching ? (
              <div className="space-y-1">
                <h2 className="text-xl font-semibold tracking-tight">
                  {m.settings_search_results()}
                </h2>
                <p role="status" className="text-muted-foreground text-sm">
                  {visibleSections.length
                    ? m.settings_search_count({
                        count: visibleSections.reduce(
                          (count, result) => count + result.items.length,
                          0,
                        ),
                      })
                    : m.settings_search_empty()}
                </p>
              </div>
            ) : null}

            {visibleSections.map(({ id, items: sectionItems }) => {
              const { title, description } = SETTINGS_SECTIONS[id]
              const Icon = SETTINGS_SECTIONS[id].icon
              const Heading = searching ? 'h3' : 'h2'
              return (
                <section key={id} aria-labelledby={`settings-${id}`} className="space-y-3">
                  <div className="flex items-start gap-3">
                    <span className="bg-muted text-muted-foreground grid size-9 shrink-0 place-items-center rounded-lg">
                      <Icon aria-hidden="true" className="size-4" />
                    </span>
                    <div className="min-w-0">
                      <Heading
                        id={`settings-${id}`}
                        className={cn(
                          'font-semibold tracking-tight',
                          searching ? 'pt-1.5 text-base' : 'text-xl',
                        )}
                      >
                        {title}
                      </Heading>
                      {searching ? null : (
                        <p className="text-muted-foreground mt-0.5 text-sm">{description}</p>
                      )}
                    </div>
                  </div>

                  <Card className="divide-border @container/settings-panel gap-0 divide-y py-0">
                    {sectionItems.map(
                      ({ title: itemTitle, description: itemDescription, control, detail }) => (
                        <div key={itemTitle} className="px-4 py-4 @sm/settings:px-5">
                          <div className="flex flex-col gap-2 @xl/settings-panel:flex-row @xl/settings-panel:items-center @xl/settings-panel:justify-between @xl/settings-panel:gap-5">
                            <div className="min-w-0 space-y-1">
                              <p className="text-sm font-medium">{itemTitle}</p>
                              {itemDescription ? (
                                <p className="text-muted-foreground text-xs leading-relaxed wrap-anywhere">
                                  {itemDescription}
                                </p>
                              ) : null}
                            </div>
                            {control ? (
                              <div className="flex items-center @xl/settings-panel:shrink-0">
                                {control}
                              </div>
                            ) : null}
                          </div>
                          {detail ? <div className="mt-3 min-w-0">{detail}</div> : null}
                        </div>
                      ),
                    )}
                  </Card>
                </section>
              )
            })}

            {!searching && preferences ? (
              <footer className="border-border flex flex-wrap items-center justify-between gap-3 border-t pt-4">
                <p className="text-muted-foreground text-xs">{m.settings_local_preferences()}</p>
                {resetControl}
              </footer>
            ) : null}
          </div>
        </div>
      </div>
    </Main>
  )
}
