import { getAiCommands } from '@/app/modules/ai.gen'
import { preloadRouteChunk } from '@/app/routing/route-chunks'
import { canUseOptionalAction } from '@/components/can'
import { Badge } from '@/components/ui/badge'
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
import { m } from '@/paraglide/messages.js'
import { useAiAssistantStore, type AiLaunch } from '@/stores/ai-assistant-store'
import { useAuthStore } from '@/stores/auth-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { useLocation, useNavigate } from '@tanstack/react-router'
import { defaultFilter } from 'cmdk'
import { Sparkles, ArrowDown, ArrowUp, CornerDownLeft, Laptop, Moon, Sun } from 'lucide-react'
import { useRef, useState } from 'react'

import { flattenNavLeaves, normalizeNavPath } from './layout/navigation'
import { useNavigation } from './layout/use-navigation'

const ASK_AI = 'ai:ask'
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
  const user = useAuthStore((state) => state.auth.user)
  const pathname = useLocation({ select: (location) => normalizeNavPath(location.pathname) })
  const canUseAi = canUseOptionalAction(user, 'ai:use')
  const [search, setSearch] = useState('')
  const question = search.trim()
  const commands = getAiCommands(user, pathname)
  const currentPageQuery = commands.find(
    (command) => command.pathname === pathname && command.mode === 'submit',
  )
  const featuredCommands = commands.filter(
    (command) => command === currentPageQuery || command.id === 'dashboard',
  )
  const moreCommands = commands.filter((command) => !featuredCommands.includes(command))
  const [selectedValue, setSelectedValue] = useState('')
  const pointerSelection = useRef(false)

  const launchAfterClose = useRef<(() => void) | null>(null)
  function runAiCommand(launch?: AiLaunch) {
    launchAfterClose.current = () => useAiAssistantStore.getState().show(launch)
    setOpen(false)
  }

  const runCommand = (command: () => unknown) => {
    setOpen(false)
    command()
  }

  function renderAiCommand({ id, label, mode, text }: (typeof commands)[number]) {
    return (
      <CommandItem
        key={id}
        value={`ai:${id}`}
        keywords={[label(), mode === 'submit' ? m.ai_read() : m.ai_write()]}
        onSelect={() => runAiCommand({ mode, text: text?.() ?? label() })}
      >
        <Sparkles />
        <span>{label()}</span>
        <Badge variant="secondary" className="ms-auto">
          {mode === 'submit' ? m.ai_read() : m.ai_write()}
        </Badge>
      </CommandItem>
    )
  }

  return (
    <CommandDialog
      modal
      open={open}
      onOpenChange={setOpen}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) {
          pointerSelection.current = false
          setSearch('')
          setSelectedValue('')
          launchAfterClose.current?.()
          launchAfterClose.current = null
        }
      }}
      title={m.command_title()}
      description={m.command_description()}
    >
      <Command
        ref={focusCommandRoot}
        tabIndex={-1}
        onKeyDownCapture={(event) => {
          pointerSelection.current = false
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
        filter={(value, term, keywords) =>
          value === ASK_AI ? 2 : defaultFilter(value, term, keywords)
        }
        value={selectedValue}
        onValueChange={setSelectedValue}
      >
        <CommandInput
          placeholder={m.command_input_placeholder()}
          value={search}
          onValueChange={(value) => {
            pointerSelection.current = false
            setSearch(value)
            if (canUseAi) {
              setSelectedValue(value.trim() ? ASK_AI : EMPTY_SELECTION)
            }
          }}
        />
        <CommandList
          onPointerMove={() => {
            pointerSelection.current = true
          }}
          onMouseLeave={() => {
            // 搜索结果收缩时，即使鼠标静止也会触发离开事件。保留键盘高亮。
            if (pointerSelection.current) {
              pointerSelection.current = false
              setSelectedValue(canUseAi && question ? ASK_AI : EMPTY_SELECTION)
            }
          }}
        >
          <CommandEmpty>{m.command_empty()}</CommandEmpty>
          {/* cmdk 在搜索时会对同一容器内的分组重新排序。 */}
          {canUseAi && (
            <div>
              <CommandGroup heading={m.ai_title()}>
                {question && (
                  <CommandItem
                    value={ASK_AI}
                    onSelect={() => runAiCommand({ mode: 'submit', text: question.slice(0, 8000) })}
                  >
                    <span className="truncate font-medium">{m.ai_ask({ search: question })}</span>
                  </CommandItem>
                )}
                {pathname !== '/ai-agent' && (
                  <CommandItem
                    value="ai:open"
                    keywords={[m.ai_open()]}
                    onSelect={() => runAiCommand()}
                  >
                    <Sparkles />
                    <span>{m.ai_open()}</span>
                  </CommandItem>
                )}
                {featuredCommands.map(renderAiCommand)}
              </CommandGroup>
            </div>
          )}
          <div>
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
                        <span
                          aria-hidden
                          className="text-muted-foreground ms-auto shrink-0 text-xs"
                        >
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
          </div>
          {moreCommands.length > 0 && (
            <div>
              <CommandGroup heading={m.ai_more_commands()}>
                {moreCommands.map(renderAiCommand)}
              </CommandGroup>
            </div>
          )}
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
