import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from '@/components/ui/command'
import { useSearch, type PageCommandGroup } from '@/context/search-provider'
import { useTheme } from '@/context/theme-provider'
import { preloadRouteChunk } from '@/lib/route-chunks'
import { m } from '@/paraglide/messages.js'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { useNavigate } from '@tanstack/react-router'
import { ArrowDown, ArrowUp, CornerDownLeft, Laptop, Moon, Sun } from 'lucide-react'
import { useState } from 'react'

import { flattenNavLeaves, normalizeNavPath } from './layout/navigation'
import { useNavigation } from './layout/use-navigation'

const EMPTY_SELECTION = '__verluma_empty_selection__'
const NAVIGATION_KEYS = new Set(['ArrowUp', 'ArrowDown', 'Home', 'End'])
const VIM_NAVIGATION_KEYS = new Set(['j', 'k', 'n', 'p'])

function focusCommandRoot(element: HTMLDivElement | null) {
  element?.focus({ preventScroll: true })
}

export function CommandMenu({ pageCommands }: { readonly pageCommands: PageCommandGroup | null }) {
  const navigate = useNavigate()
  const { setTheme } = useTheme()
  const { open, setOpen } = useSearch()
  const openSettings = useSettingsModalStore((state) => state.openSettings)
  const { visibleGroups } = useNavigation()
  const [selectedValue, setSelectedValue] = useState(EMPTY_SELECTION)

  const runCommand = (command: () => unknown) => {
    setOpen(false)
    command()
  }

  return (
    <CommandDialog
      modal
      open={open}
      onOpenChange={setOpen}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) {
          setSelectedValue(EMPTY_SELECTION)
        }
      }}
      title={m.command_title()}
      description={m.command_description()}
    >
      <Command
        ref={focusCommandRoot}
        tabIndex={-1}
        onKeyDownCapture={(event) => {
          // 从面板开始输入时，将本次字符交给搜索框；方向键继续由命令列表处理。
          if (
            event.target === event.currentTarget &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey &&
            (event.key.length === 1 || event.key === 'Process' || event.nativeEvent.keyCode === 229)
          ) {
            event.currentTarget.querySelector('input')?.focus()
          }
        }}
        onKeyDown={(event) => {
          if (
            event.nativeEvent.isComposing ||
            event.nativeEvent.keyCode === 229 ||
            (!NAVIGATION_KEYS.has(event.key) &&
              !(event.ctrlKey && VIM_NAVIGATION_KEYS.has(event.key)))
          ) {
            return
          }

          const command = event.currentTarget
          // 等 cmdk 提交最新的 aria-selected，再滚动到本次高亮的条目。
          requestAnimationFrame(() => {
            command
              .querySelector('[role="option"][aria-selected="true"]')
              ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
          })
        }}
        value={selectedValue}
        onValueChange={setSelectedValue}
      >
        <CommandInput placeholder={m.command_input_placeholder()} />
        <CommandList onMouseLeave={() => setSelectedValue(EMPTY_SELECTION)}>
          <CommandEmpty>{m.command_empty()}</CommandEmpty>
          {pageCommands ? (
            <CommandGroup heading={pageCommands.label}>
              {pageCommands.commands.map(({ id, label, icon: Icon, shortcut, keywords, run }) => (
                <CommandItem
                  key={id}
                  value={id}
                  keywords={[label, ...(keywords ?? [])]}
                  onSelect={() => runCommand(run)}
                >
                  <Icon />
                  <span>{label}</span>
                  {shortcut ? (
                    <kbd
                      aria-hidden="true"
                      data-slot="command-shortcut"
                      className="bg-muted text-muted-foreground ms-auto rounded border px-1.5 font-mono text-xs"
                    >
                      {shortcut}
                    </kbd>
                  ) : null}
                </CommandItem>
              ))}
            </CommandGroup>
          ) : null}
          {visibleGroups.map((group) => {
            const leaves = flattenNavLeaves([group])
            return (
              <CommandGroup key={group.id} heading={group.title}>
                {leaves.map(({ parents, leaf }) => {
                  const Icon = leaf.icon ?? parents.at(-1)?.icon
                  const parentTitle = parents.map((parent) => parent.title).join(' / ')
                  return (
                    <CommandItem
                      key={String(leaf.url)}
                      value={`${group.title} ${parentTitle} ${leaf.title} ${String(leaf.url)}`}
                      onPointerEnter={() => preloadRouteChunk(leaf.url)}
                      onSelect={() => {
                        runCommand(() => {
                          if (normalizeNavPath(String(leaf.url)) === '/settings') {
                            openSettings()
                            return
                          }
                          void navigate({ to: leaf.url })
                        })
                      }}
                    >
                      {Icon && <Icon />}
                      <span className="truncate font-medium">{leaf.title}</span>
                      {parentTitle && (
                        <span className="text-muted-foreground hidden truncate text-xs sm:inline">
                          {parentTitle}
                        </span>
                      )}
                      <span aria-hidden className="text-muted-foreground ms-auto shrink-0 text-xs">
                        {m.command_page()}
                      </span>
                    </CommandItem>
                  )
                })}
              </CommandGroup>
            )
          })}
          <CommandSeparator />
          <CommandGroup heading={m.command_group_appearance()}>
            <CommandItem
              value={`${m.theme_light()} light`}
              onSelect={() => runCommand(() => setTheme('light'))}
            >
              <Sun />
              <span>{m.theme_light()}</span>
            </CommandItem>
            <CommandItem
              value={`${m.theme_dark()} dark`}
              onSelect={() => runCommand(() => setTheme('dark'))}
            >
              <Moon />
              <span>{m.theme_dark()}</span>
            </CommandItem>
            <CommandItem
              value={`${m.theme_system()} system`}
              onSelect={() => runCommand(() => setTheme('system'))}
            >
              <Laptop />
              <span>{m.theme_system()}</span>
            </CommandItem>
          </CommandGroup>
        </CommandList>
        <footer className="text-muted-foreground flex shrink-0 items-center justify-end gap-5 border-t border-(--lg-divider) px-5 py-2.5 text-xs">
          <span className="inline-flex items-center gap-1">
            <ArrowUp aria-hidden className="size-3.5" />
            <ArrowDown aria-hidden className="size-3.5" />
            {m.command_choose()}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <CornerDownLeft aria-hidden className="size-3.5" />
            {m.command_run()}
          </span>
        </footer>
      </Command>
    </CommandDialog>
  )
}
