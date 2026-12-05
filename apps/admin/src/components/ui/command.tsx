import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useLayout } from '@/context/layout-provider'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog'
import { Command as CommandPrimitive } from 'cmdk'
import { SearchIcon } from 'lucide-react'
import * as React from 'react'

function Command({ className, ...props }: React.ComponentProps<typeof CommandPrimitive>) {
  return (
    <CommandPrimitive
      data-slot="command"
      className={cn(
        'flex min-h-0 flex-col overflow-hidden text-popover-foreground outline-none',
        className,
      )}
      {...props}
    />
  )
}

function CommandDialog({
  title = m.ui_command_palette(),
  description = m.ui_command_palette_description(),
  children,
  className,
  ...props
}: Omit<React.ComponentProps<typeof Dialog>, 'children'> & {
  title?: string
  description?: string
  className?: string
  children: React.ReactNode
}) {
  const { settingsModalStyle } = useLayout()
  return (
    <Dialog {...props}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop
          data-settings-style={settingsModalStyle}
          className="lg-backdrop data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 fixed inset-0 z-50 duration-150"
        />
        <DialogPrimitive.Popup
          data-settings-style={settingsModalStyle}
          data-slot="command-dialog"
          initialFocus={false}
          className={cn(
            'lg-window text-popover-foreground fixed inset-x-0 top-[8dvh] z-50 mx-auto flex max-h-[min(38rem,84dvh)] w-[min(42rem,calc(100%-1.5rem))] flex-col overflow-hidden rounded-2xl outline-none duration-150 sm:top-[14dvh] sm:max-h-[min(38rem,78dvh)] data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0',
            className,
          )}
        >
          <DialogHeader className="sr-only">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          {children}
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </Dialog>
  )
}

function CommandInput({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Input>) {
  return (
    <div
      data-slot="command-input-wrapper"
      className="flex shrink-0 items-center gap-3 border-b border-(--lg-divider) px-4 py-4 sm:gap-4 sm:px-6 sm:py-5"
    >
      <SearchIcon aria-hidden className="text-muted-foreground size-5 shrink-0" />
      <CommandPrimitive.Input
        data-slot="command-input"
        className={cn(
          'min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground sm:text-lg',
          className,
        )}
        {...props}
      />
      <DialogPrimitive.Close
        aria-label={m.common_close()}
        className="border-border text-muted-foreground hover:text-foreground focus-visible:ring-ring rounded-md border px-1.5 py-0.5 font-mono text-xs focus-visible:ring-2"
      >
        Esc
      </DialogPrimitive.Close>
    </div>
  )
}

function CommandList({ className, ...props }: React.ComponentProps<typeof CommandPrimitive.List>) {
  return (
    <CommandPrimitive.List
      data-slot="command-list"
      className={cn(
        'min-h-0 scroll-py-2 overflow-x-hidden overflow-y-auto overscroll-contain px-3 pt-2 pb-3 outline-none sm:px-4',
        className,
      )}
      {...props}
    />
  )
}

function CommandEmpty({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Empty>) {
  return (
    <CommandPrimitive.Empty
      data-slot="command-empty"
      className={cn('px-4 py-10 text-center text-base text-muted-foreground', className)}
      {...props}
    />
  )
}

function CommandGroup({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Group>) {
  return (
    <CommandPrimitive.Group
      data-slot="command-group"
      className={cn(
        'overflow-hidden px-1 py-1.5 text-foreground **:[[cmdk-group-heading]]:px-3 **:[[cmdk-group-heading]]:pb-1.5 **:[[cmdk-group-heading]]:text-xs **:[[cmdk-group-heading]]:font-medium **:[[cmdk-group-heading]]:text-muted-foreground',
        className,
      )}
      {...props}
    />
  )
}

function CommandSeparator({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Separator>) {
  return (
    <CommandPrimitive.Separator
      data-slot="command-separator"
      className={cn('mx-1 my-1.5 h-px bg-border', className)}
      {...props}
    />
  )
}

function CommandItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Item>) {
  return (
    <CommandPrimitive.Item
      data-slot="command-item"
      className={cn(
        "group/command-item relative flex min-h-10 cursor-pointer items-center gap-3 rounded-md px-3 py-2 text-sm outline-hidden select-none data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50 data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg]:text-muted-foreground [&_svg:not([class*='size-'])]:size-4 data-[selected=true]:*:[svg]:text-accent-foreground",
        className,
      )}
      {...props}
    >
      {children}
    </CommandPrimitive.Item>
  )
}

export {
  Command,
  CommandDialog,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandSeparator,
}
