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
import { useSearch } from '@/context/search-provider'
import { useTheme } from '@/context/theme-provider'
import { m } from '@/paraglide/messages.js'
import { useNavigate } from '@tanstack/react-router'
import { Laptop, Moon, Sun } from 'lucide-react'
import { useState } from 'react'

import { sidebarData } from './layout/data/sidebar-data'

const EMPTY_SELECTION = '__verluma_empty_selection__'

export function CommandMenu() {
  const navigate = useNavigate()
  const { setTheme } = useTheme()
  const { open, setOpen } = useSearch()
  const [selectedValue, setSelectedValue] = useState(EMPTY_SELECTION)

  const runCommand = (command: () => unknown) => {
    setOpen(false)
    command()
  }

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      setSelectedValue(EMPTY_SELECTION)
    }
    setOpen(nextOpen)
  }

  return (
    <CommandDialog
      modal
      open={open}
      onOpenChange={handleOpenChange}
      title={m.command_title()}
      description={m.command_description()}
    >
      <Command value={selectedValue} onValueChange={setSelectedValue}>
        <CommandInput placeholder={m.command_input_placeholder()} />
        <CommandList onMouseLeave={() => setSelectedValue(EMPTY_SELECTION)}>
          <CommandEmpty>{m.command_empty()}</CommandEmpty>
          {sidebarData.navGroups.map((group) => (
            <CommandGroup key={group.title} heading={group.title}>
              {group.items.map((navItem) => {
                const Icon = navItem.icon

                if (navItem.url) {
                  return (
                    <CommandItem
                      key={navItem.url}
                      value={`${navItem.title} ${navItem.url}`}
                      onSelect={() => {
                        runCommand(() => navigate({ to: navItem.url }))
                      }}
                    >
                      {Icon && <Icon />}
                      <span>{navItem.title}</span>
                    </CommandItem>
                  )
                }

                return (navItem.items ?? []).map((subItem) => (
                  <CommandItem
                    key={subItem.url}
                    value={`${navItem.title} ${subItem.title} ${subItem.url}`}
                    onSelect={() => {
                      runCommand(() => navigate({ to: subItem.url }))
                    }}
                  >
                    {Icon && <Icon />}
                    <span>
                      {navItem.title} / {subItem.title}
                    </span>
                  </CommandItem>
                ))
              })}
            </CommandGroup>
          ))}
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
      </Command>
    </CommandDialog>
  )
}
