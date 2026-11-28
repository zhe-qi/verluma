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
      title="快捷搜索"
      description="搜索页面或执行操作指令"
    >
      <Command value={selectedValue} onValueChange={setSelectedValue}>
        <CommandInput placeholder="搜索页面或输入指令..." />
        <CommandList onMouseLeave={() => setSelectedValue(EMPTY_SELECTION)}>
          <CommandEmpty>未找到匹配的页面或命令。</CommandEmpty>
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
          <CommandGroup heading="外观主题">
            <CommandItem
              value="浅色模式 light"
              onSelect={() => runCommand(() => setTheme('light'))}
            >
              <Sun />
              <span>浅色模式</span>
            </CommandItem>
            <CommandItem value="深色模式 dark" onSelect={() => runCommand(() => setTheme('dark'))}>
              <Moon />
              <span>深色模式</span>
            </CommandItem>
            <CommandItem
              value="跟随系统 system"
              onSelect={() => runCommand(() => setTheme('system'))}
            >
              <Laptop />
              <span>跟随系统</span>
            </CommandItem>
          </CommandGroup>
        </CommandList>
      </Command>
    </CommandDialog>
  )
}
