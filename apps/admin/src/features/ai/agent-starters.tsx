import { Button } from '@/components/ui/button'
import { Item, ItemContent, ItemMedia, ItemTitle } from '@/components/ui/item'
import { formatDateTime } from '@/lib/format-date'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import {
  Activity,
  ArrowUpRight,
  BookOpen,
  ChartNoAxesCombined,
  ClipboardList,
  Megaphone,
  MessageSquare,
  Network,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  UserRoundCheck,
  Users,
} from 'lucide-react'
import { useState } from 'react'

import { getAiCommands } from './commands'
import { ConversationHistory, useConversationList } from './conversation-history'
import type { useAssistantRuntime } from './use-assistant-runtime'

type Runtime = ReturnType<typeof useAssistantRuntime>

const blue = 'bg-blue-500/10 text-blue-600 dark:text-blue-400'
const green = 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
const amber = 'bg-amber-500/10 text-amber-600 dark:text-amber-400'
const purple = 'bg-violet-500/10 text-violet-600 dark:text-violet-400'

const tasks = [
  {
    requires: ['users', 'roles'],
    icon: ShieldCheck,
    color: blue,
    title: m.ai_agent_access,
    description: m.ai_agent_access_description,
    template: m.ai_agent_access_prompt,
  },
  {
    requires: ['ops'],
    icon: Activity,
    color: green,
    title: m.ai_agent_ops,
    description: m.ai_agent_ops_description,
  },
  {
    requires: ['audit'],
    icon: ClipboardList,
    color: amber,
    title: m.ai_agent_audit,
    description: m.ai_agent_audit_description,
  },
  {
    requires: ['notice'],
    icon: Megaphone,
    color: purple,
    title: m.ai_agent_notice,
    description: m.ai_agent_notice_description,
    template: m.ai_agent_notice_prompt,
  },
  {
    requires: ['dashboard'],
    icon: ChartNoAxesCombined,
    color: purple,
    title: m.ai_agent_dashboard,
    description: m.ai_agent_dashboard_description,
  },
  {
    requires: ['users'],
    icon: Users,
    color: blue,
    title: m.ai_agent_users,
    description: m.ai_agent_users_description,
  },
  {
    requires: ['departments'],
    icon: Network,
    color: green,
    title: m.ai_agent_departments,
    description: m.ai_agent_departments_description,
  },
  {
    requires: ['roles'],
    icon: UserRoundCheck,
    color: amber,
    title: m.ai_agent_roles,
    description: m.ai_agent_roles_description,
  },
  {
    requires: ['dicts'],
    icon: BookOpen,
    color: blue,
    title: m.ai_agent_dicts,
    description: m.ai_agent_dicts_description,
  },
  {
    requires: ['params'],
    icon: SlidersHorizontal,
    color: green,
    title: m.ai_agent_params,
    description: m.ai_agent_params_description,
  },
]

export function AgentStarters({ runtime }: { readonly runtime?: Runtime }) {
  const user = useAuthStore((state) => state.auth.user)
  const commands = runtime?.commands ?? getAiCommands(user, '/ai-agent')
  const input = runtime?.composer.input
  const [offset, setOffset] = useState(0)
  const allowed = new Set(commands.map(({ id }) => id))
  const available = tasks.filter(({ requires }) => requires.every((id) => allowed.has(id)))
  const start = available.length > 4 ? offset % available.length : 0
  const visible = [...available.slice(start), ...available.slice(0, start)].slice(0, 4)
  const history = useConversationList(Boolean(runtime))
  const recent = history.data?.pages[0]?.items.slice(0, 3) ?? []

  return (
    <div className="mx-auto mb-auto w-full max-w-[54rem] shrink-0 space-y-6 pt-4 pb-10 sm:px-4 sm:pb-[6dvh]">
      <section>
        <div className="mb-2 flex h-7 items-center justify-between">
          <h2 className="text-sm font-medium">{m.ai_agent_tasks()}</h2>
          {available.length > 4 && (
            <Button
              size="sm"
              variant="ghost"
              className="text-muted-foreground text-xs"
              onClick={() => setOffset((start + 4) % available.length)}
            >
              <RefreshCw className="size-3.5" />
              {m.ai_agent_rotate()}
            </Button>
          )}
        </div>
        <div className="grid gap-2.5 sm:grid-cols-2">
          {visible.map(({ icon: Icon, title, description, template, color }) => (
            <Item
              key={title()}
              variant="outline"
              className={cn(
                'hover:bg-muted/50 flex-nowrap gap-3 rounded-xl p-3 text-left disabled:opacity-50 sm:p-4',
                visible.length === 1 && 'sm:col-span-2',
              )}
              render={
                <button
                  type="button"
                  disabled={!input || input.disabled || Boolean(input.draft)}
                  onClick={() => {
                    if (template) {
                      input?.onDraftChange(template())
                      input?.inputRef.current?.focus()
                    } else {
                      runtime?.transcript.send(description())
                    }
                  }}
                />
              }
            >
              <ItemMedia className={cn('size-9 rounded-lg', color)}>
                <Icon className="size-5" aria-hidden />
              </ItemMedia>
              <ItemContent className="min-w-0">
                <ItemTitle>{title()}</ItemTitle>
                <span className="text-muted-foreground text-xs leading-5">{description()}</span>
              </ItemContent>
              <ArrowUpRight
                aria-hidden
                className="text-muted-foreground/60 group-hover/item:text-foreground size-4 shrink-0"
              />
            </Item>
          ))}
        </div>
      </section>
      {runtime && recent.length > 0 && (
        <section>
          <div className="mb-1 flex items-center justify-between">
            <h2 className="text-sm font-medium">{m.ai_agent_recent()}</h2>
            <ConversationHistory {...runtime.conversations} compact />
          </div>
          {recent.map(({ id, title, lastMessageAt }) => (
            <Button
              key={id}
              variant="ghost"
              className="h-10 w-full justify-start gap-3 px-2 font-normal"
              onClick={() => runtime.conversations.onSelect(id)}
            >
              <MessageSquare className="text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-left">{title}</span>
              <time dateTime={lastMessageAt} className="text-muted-foreground text-xs tabular-nums">
                {formatDateTime(lastMessageAt).slice(0, 16)}
              </time>
            </Button>
          ))}
        </section>
      )}
    </div>
  )
}
